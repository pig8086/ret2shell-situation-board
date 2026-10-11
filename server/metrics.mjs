import { toNumber } from "./prometheus.mjs";

/**
 * PromQL 定义与归一化。
 *
 * 这里假设集群装的是最主流的组合：node_exporter（节点与网络）+ kube-state-metrics
 * （Pod 与容器状态）。任一组指标缺失都不会让整屏失败——对应面板显示「无数据」，
 * 并在快照的 errors 里给出原因，方便运维快速定位是哪个 exporter 没装。
 */

/** 采集容器/Pod 指标时可选地限定命名空间（正则），用于只看比赛靶机。 */
function buildSelector(config, ...parts) {
  const namespace = config.k8sNamespace;
  const all = [...parts, namespace ? `namespace=~"${namespace}"` : ""].filter(Boolean).join(",");
  return all ? `{${all}}` : "";
}

/** 节点磁盘统计排除掉伪文件系统，否则 tmpfs/overlay 会把水位拉到 100%。 */
const REAL_FILESYSTEMS = 'fstype!~"tmpfs|overlay|squashfs|ramfs|devtmpfs|autofs"';
/** 网络统计排除虚拟网卡，否则容器流量会被重复计算。 */
const PHYSICAL_NICS = 'device!~"lo|veth.*|docker.*|br-.*|cali.*|flannel.*|cni.*|tunl.*|kube-.*"';

export const QUERIES = {
  nodeCpu: '100 * (1 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])))',
  nodeMem: "100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)",
  nodeDisk: `100 * (1 - max by (instance) (node_filesystem_avail_bytes{${REAL_FILESYSTEMS}} / node_filesystem_size_bytes{${REAL_FILESYSTEMS}}))`,
  nodeLoad: "node_load1",

  podRunning: "sum(kube_pod_status_phase{phase=\"Running\"})",
  podPending: "sum(kube_pod_status_phase{phase=\"Pending\"})",
  podFailed: "sum(kube_pod_status_phase{phase=\"Failed\"})",
  podSucceeded: "sum(kube_pod_status_phase{phase=\"Succeeded\"})",
  podRestarts: "sum(kube_pod_container_status_restarts_total)",
  podRestartsTop: "topk(6, sum by (namespace, pod) (kube_pod_container_status_restarts_total))",

  netRx: `sum(rate(node_network_receive_bytes_total{${PHYSICAL_NICS}}[5m]))`,
  netTx: `sum(rate(node_network_transmit_bytes_total{${PHYSICAL_NICS}}[5m]))`,
  tcpConns: "sum(node_netstat_Tcp_CurrEstab)",

  targetsUp: "count(up == 1)",
  targetsDown: "count(up == 0)",
  alertsFiring: 'sum(ALERTS{alertstate="firing"})',
  targets: "up",

  trendCpu: "100 * (1 - avg(rate(node_cpu_seconds_total{mode=\"idle\"}[5m])))",
  trendMem: "100 * (1 - sum(node_memory_MemAvailable_bytes) / sum(node_memory_MemTotal_bytes))",
  trendNetRx: `sum(rate(node_network_receive_bytes_total{${PHYSICAL_NICS}}[5m]))`,
  trendNetTx: `sum(rate(node_network_transmit_bytes_total{${PHYSICAL_NICS}}[5m]))`,
};

/** 把多组即时查询结果按 instance 标签横向拼成一张节点表。 */
function joinNodes(byInstance) {
  const instances = new Set();
  for (const vector of Object.values(byInstance)) {
    for (const sample of vector) {
      const instance = sample.metric.instance;
      if (instance) instances.add(instance);
    }
  }

  const pick = (vector, instance) => {
    const hit = vector.find((sample) => sample.metric.instance === instance);
    return hit ? hit.value : null;
  };

  return [...instances]
    .map((instance) => ({
      instance,
      cpu: round(pick(byInstance.cpu, instance), 1),
      mem: round(pick(byInstance.mem, instance), 1),
      disk: round(pick(byInstance.disk, instance), 1),
      load1: round(pick(byInstance.load, instance), 2),
    }))
    .sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0));
}

/**
 * 把若干条 matrix 结果合并到统一时间轴上。
 * 每条序列按自己的时间戳对齐到最近的 step 桶，避免不同序列时间戳抖动导致图表断裂。
 *
 * Prometheus 的时间戳是**秒**，而前端（以及队伍得分历史）统一用**毫秒**，
 * 这里一次性换算好，避免每个图表各自处理单位。
 */
function mergeRange(seriesByKey, step) {
  const buckets = new Map();

  for (const [key, results] of Object.entries(seriesByKey)) {
    for (const series of results ?? []) {
      for (const [timestamp, raw] of series.values ?? []) {
        const value = toNumber(raw);
        if (value === null) continue;
        const bucket = Math.floor(timestamp / step) * step;
        if (!buckets.has(bucket)) buckets.set(bucket, { t: bucket * 1000 });
        buckets.get(bucket)[key] = value;
      }
    }
  }

  return [...buckets.values()].sort((a, b) => a.t - b.t);
}

function round(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * 求和，但「一个值都没有」时返回 null 而不是 0。
 *
 * 逐 Pod 的带宽字段缺失时是 null：如果某个 Pod 根本没跑，把 null 当成 0 累加，
 * 合计会变成 0 B/s——那会被读成「集群完全没有流量」，而不是「没有数据」。
 */
function sumOrNull(values) {
  const present = values.filter((value) => value !== null);
  return present.length === 0 ? null : present.reduce((sum, value) => sum + value, 0);
}

/** 把逐 Pod 的 CPU / 内存 / 上下行带宽 / 运行状态按 pod 标签拼成一张表。 */
function joinChallengePods(cpuVector, memVector, runningVector, rxVector, txVector) {
  const byPod = new Map();
  const ensure = (pod) => {
    if (!byPod.has(pod)) byPod.set(pod, { pod, cpu: null, mem: null, rxBps: null, txBps: null, running: null });
    return byPod.get(pod);
  };

  for (const sample of cpuVector) if (sample.metric.pod) ensure(sample.metric.pod).cpu = sample.value;
  for (const sample of memVector) if (sample.metric.pod) ensure(sample.metric.pod).mem = sample.value;
  for (const sample of runningVector) if (sample.metric.pod) ensure(sample.metric.pod).running = sample.value >= 1;
  // container_network_* 是 counter，查询侧已经 rate 过，这里拿到的就是每秒字节数。
  for (const sample of rxVector) if (sample.metric.pod) ensure(sample.metric.pod).rxBps = sample.value;
  for (const sample of txVector) if (sample.metric.pod) ensure(sample.metric.pod).txBps = sample.value;

  const pods = [...byPod.values()]
    .map((item) => ({
      pod: item.pod,
      cpu: round(item.cpu, 3),
      mem: item.mem === null ? null : Math.round(item.mem),
      rxBps: item.rxBps === null ? null : Math.round(item.rxBps),
      txBps: item.txBps === null ? null : Math.round(item.txBps),
      running: item.running,
    }))
    // 吃资源最多的排最前：这才是运维真正需要先看到的一行。
    .sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0));

  // 只把明确处于 Running 的算作运行中。
  // cAdvisor 的序列会比 Pod 本身多存活几分钟，因此列表里可能出现几个
  // 「有资源占用、但已没有相位指标」的正在终止的 Pod——它们不能被算成运行中，
  // 否则这块面板会和「靶机容器」的计数对不上。
  const runningCount = pods.filter((item) => item.running === true).length;

  return {
    count: pods.length,
    running: runningCount,
    cpuTotal: round(
      pods.reduce((sum, item) => sum + (item.cpu ?? 0), 0),
      3
    ),
    memTotal: pods.reduce((sum, item) => sum + (item.mem ?? 0), 0),
    // 带宽合计同样取各 Pod 的和；全网都没有序列时保持 null，与逐行字段的三态语义一致。
    rxBpsTotal: sumOrNull(pods.map((item) => item.rxBps)),
    txBpsTotal: sumOrNull(pods.map((item) => item.txBps)),
    pods,
  };
}

/**
 * 采集一轮完整的集群指标快照。
 * 每个指标独立 try/catch：缺失的 exporter 只影响它自己的面板。
 */
export async function collectClusterMetrics(client, config) {
  const errors = [];
  const step = Math.max(30, Math.round(config.metricsIntervalMs / 1000) * 2);
  const end = Math.floor(Date.now() / 1000);
  const start = end - config.metricsRangeSeconds;

  /** 单项即时查询：失败记录原因并返回空数组。 */
  const instant = async (label, expr) => {
    try {
      return await client.queryVector(expr);
    } catch (error) {
      errors.push({ query: label, message: String(error.message ?? error) });
      return [];
    }
  };

  // 容器类指标都要带上命名空间过滤，否则统计里会混进 kube-system 之类的系统 Pod
  // ——看板要展示的是比赛靶机，不是集群自己的组件。
  const podPhase = (phase) => `sum(kube_pod_status_phase${buildSelector(config, `phase="${phase}"`)})`;
  const podRestartsTotal = () => `sum(kube_pod_container_status_restarts_total${buildSelector(config)})`;
  const podRestartsTopN = () =>
    `topk(6, sum by (namespace, pod) (kube_pod_container_status_restarts_total${buildSelector(config)}))`;

  // 靶机逐 Pod 资源：来自 cAdvisor（kubelet 内置），与 kube-state-metrics 是两套独立指标，
  // 因此单独查询、单独降级。container!="POD" 用来排除每个 Pod 里的 pause 容器。
  const podCpuByPod = () =>
    `sum by (pod) (rate(container_cpu_usage_seconds_total${buildSelector(config, 'container!=""', 'container!="POD"')}[5m]))`;
  const podMemByPod = () =>
    `sum by (pod) (container_memory_working_set_bytes${buildSelector(config, 'container!=""', 'container!="POD"')})`;
  const podRunningByPod = () =>
    `max by (pod) (kube_pod_status_phase${buildSelector(config, 'phase="Running"')})`;
  // 逐 Pod 带宽：container_network_* 是累计字节的 counter，必须 rate 才有意义。
  // 排除 lo：回环流量不代表靶机对外的上下行，混进来会让「上行」虚高。
  const podRxByPod = () =>
    `sum by (pod) (rate(container_network_receive_bytes_total${buildSelector(config, 'interface!="lo"')}[5m]))`;
  const podTxByPod = () =>
    `sum by (pod) (rate(container_network_transmit_bytes_total${buildSelector(config, 'interface!="lo"')}[5m]))`;

  const [
    nodeCpu,
    nodeMem,
    nodeDisk,
    nodeLoad,
    podRunning,
    podPending,
    podFailed,
    podSucceeded,
    podRestarts,
    podRestartsTop,
    netRx,
    netTx,
    tcpConns,
    targetsUp,
    targetsDown,
    alertsFiring,
    targets,
  ] = await Promise.all([
    instant("nodeCpu", QUERIES.nodeCpu),
    instant("nodeMem", QUERIES.nodeMem),
    instant("nodeDisk", QUERIES.nodeDisk),
    instant("nodeLoad", QUERIES.nodeLoad),
    instant("podRunning", podPhase("Running")),
    instant("podPending", podPhase("Pending")),
    instant("podFailed", podPhase("Failed")),
    instant("podSucceeded", podPhase("Succeeded")),
    instant("podRestarts", podRestartsTotal()),
    instant("podRestartsTop", podRestartsTopN()),
    instant("netRx", QUERIES.netRx),
    instant("netTx", QUERIES.netTx),
    instant("tcpConns", QUERIES.tcpConns),
    instant("targetsUp", QUERIES.targetsUp),
    instant("targetsDown", QUERIES.targetsDown),
    instant("alertsFiring", QUERIES.alertsFiring),
    instant("targets", QUERIES.targets),
  ]);

  const sumVector = (vector) => vector.reduce((sum, sample) => sum + sample.value, 0);
  const numberOrNull = (vector) => (vector.length === 0 ? null : sumVector(vector));

  const nodes = joinNodes({ cpu: nodeCpu, mem: nodeMem, disk: nodeDisk, load: nodeLoad });

  const cluster = nodes.length
    ? {
        cpu: round(nodes.reduce((sum, node) => sum + (node.cpu ?? 0), 0) / nodes.length, 1),
        mem: round(nodes.reduce((sum, node) => sum + (node.mem ?? 0), 0) / nodes.length, 1),
        disk: round(nodes.reduce((sum, node) => sum + (node.disk ?? 0), 0) / nodes.length, 1),
        // 负载取各节点平均，而不是求和：求和得到的是无法直观解读的大数字。
        load1: round(
          nodes.reduce((sum, node) => sum + (node.load1 ?? 0), 0) / nodes.length,
          2
        ),
        count: nodes.length,
      }
    : null;

  const pods = {
    running: numberOrNull(podRunning),
    pending: numberOrNull(podPending),
    failed: numberOrNull(podFailed),
    succeeded: numberOrNull(podSucceeded),
    restarts: numberOrNull(podRestarts),
    top: podRestartsTop
      .filter((sample) => sample.value > 0)
      .map((sample) => ({
        namespace: sample.metric.namespace ?? "",
        pod: sample.metric.pod ?? "unknown",
        restarts: Math.round(sample.value),
      }))
      .sort((a, b) => b.restarts - a.restarts),
  };
  pods.total = [pods.running, pods.pending, pods.failed, pods.succeeded]
    .filter((value) => value !== null)
    .reduce((sum, value) => sum + value, 0);

  const network = {
    rx: numberOrNull(netRx),
    tx: numberOrNull(netTx),
    tcpConns: numberOrNull(tcpConns),
  };

  const availability = {
    up: numberOrNull(targetsUp),
    down: numberOrNull(targetsDown),
    firing: numberOrNull(alertsFiring),
    targets: targets
      .map((sample) => ({
        job: sample.metric.job ?? "unknown",
        instance: sample.metric.instance ?? "unknown",
        up: sample.value >= 1,
      }))
      .sort((a, b) => Number(a.up) - Number(b.up)),
  };

  // 靶机逐 Pod 资源。独立 try/catch：没有 cAdvisor 时这块面板单独降级。
  let challengePods = {
    count: 0,
    running: 0,
    cpuTotal: null,
    memTotal: null,
    rxBpsTotal: null,
    txBpsTotal: null,
    pods: [],
  };
  try {
    const [cpuVector, memVector, runningVector, rxVector, txVector] = await Promise.all([
      client.queryVector(podCpuByPod()),
      client.queryVector(podMemByPod()),
      client.queryVector(podRunningByPod()),
      client.queryVector(podRxByPod()),
      client.queryVector(podTxByPod()),
    ]);
    challengePods = joinChallengePods(cpuVector, memVector, runningVector, rxVector, txVector);
  } catch (error) {
    errors.push({ query: "challengePods", message: String(error.message ?? error) });
  }

  // 趋势图：一次区间查询拿满窗口，避免前端自己累积历史。
  let trend = [];
  try {
    const [cpuRange, memRange, rxRange, txRange] = await Promise.all([
      client.queryRange(QUERIES.trendCpu, { start, end, step }),
      client.queryRange(QUERIES.trendMem, { start, end, step }),
      client.queryRange(QUERIES.trendNetRx, { start, end, step }),
      client.queryRange(QUERIES.trendNetTx, { start, end, step }),
    ]);
    trend = mergeRange({ cpu: cpuRange, mem: memRange, rx: rxRange, tx: txRange }, step);
  } catch (error) {
    errors.push({ query: "trend", message: String(error.message ?? error) });
  }

  return {
    generatedAt: Date.now(),
    ok: errors.length === 0,
    errors,
    cluster,
    nodes,
    pods,
    challengePods,
    network,
    availability,
    trend,
  };
}
