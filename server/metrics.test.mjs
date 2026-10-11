import assert from "node:assert/strict";
import test from "node:test";
import { collectClusterMetrics } from "./metrics.mjs";
import { mockMetrics } from "./mock.mjs";

/**
 * 真实 Prometheus 路径的单元测试。
 *
 * 这条路径无法在没有集群的机器上做集成验证，但它是上线后真正跑的那条，
 * 因此用一个假的查询客户端把 PromQL 的**结果解析**与**聚合**钉住：
 * 尤其是「负载取平均而不是求和」和「趋势时间轴必须是毫秒」这两点，
 * 它们在联调时都真实出过错。
 */

/** 一个按 PromQL 片段返回预设向量的假客户端。 */
function fakeClient({ fail = [], podNetwork = true } = {}) {
  const vector = (pairs) => pairs.map(([metric, value]) => ({ metric, value }));

  const RESPONSES = {
    nodeCpu: vector([
      [{ instance: "node-a" }, 68.4],
      [{ instance: "node-b" }, 45.1],
    ]),
    nodeMem: vector([
      [{ instance: "node-a" }, 72.9],
      [{ instance: "node-b" }, 58.0],
    ]),
    nodeDisk: vector([
      [{ instance: "node-a" }, 41.2],
      [{ instance: "node-b" }, 30.5],
    ]),
    nodeLoad: vector([
      [{ instance: "node-a" }, 6.0],
      [{ instance: "node-b" }, 2.0],
    ]),
    phase: vector([[{}, 0], [{}, 0]]),
    podRunning: vector([[{}, 218]]),
    podPending: vector([[{}, 15]]),
    podFailed: vector([[{}, 5]]),
    podSucceeded: vector([[{}, 34]]),
    podRestarts: vector([[{}, 14]]),
    podRestartsTop: vector([
      [{ namespace: "ret2shell", pod: "chal-a" }, 4],
      [{ namespace: "ret2shell", pod: "chal-b" }, 3],
      [{ namespace: "kube-system", pod: "coredns" }, 0],
    ]),
    netRx: vector([[{}, 70_000_000]]),
    netTx: vector([[{}, 41_000_000]]),
    tcpConns: vector([[{}, 4200]]),
    targetsUp: vector([[{}, 5]]),
    targetsDown: vector([[{}, 1]]),
    alertsFiring: vector([[{}, 1]]),
    targets: vector([
      [{ job: "node-exporter", instance: "10.0.1.21:9100" }, 1],
      [{ job: "ret2shell-checker", instance: "10.0.2.6:8081" }, 0],
    ]),

    // 靶机逐 Pod 资源（cAdvisor）
    podCpuByPod: vector([
      [{ pod: "ret2shell-2" }, 0.08],
      [{ pod: "ret2shell-1" }, 0.42],
    ]),
    podMemByPod: vector([
      [{ pod: "ret2shell-2" }, 10_485_760],
      [{ pod: "ret2shell-1" }, 52_428_800],
    ]),
    podRunningByPod: vector([
      [{ pod: "ret2shell-1" }, 1],
      [{ pod: "ret2shell-2" }, 1],
    ]),
    // 逐 Pod 带宽（cAdvisor，rate 之后的字节/秒）。
    // ret2shell-2 故意没有 rx 序列，用来钉住「缺序列必须是 null，而不是 0」。
    podRxByPod: vector([[{ pod: "ret2shell-1" }, 1_048_576.4]]),
    podTxByPod: vector([
      [{ pod: "ret2shell-1" }, 262_144.4],
      [{ pod: "ret2shell-2" }, 8_192.4],
    ]),
  };

  return {
    async queryVector(expr) {
      if (fail.some((fragment) => expr.includes(fragment))) {
        throw new Error(`injected failure for ${expr}`);
      }
      // 逐 Pod 的查询必须排在聚合查询之前判断，因为它们的标签选择器是重叠的。
      if (expr.includes("max by (pod)") && expr.includes("kube_pod_status_phase")) {
        return RESPONSES.podRunningByPod;
      }
      if (expr.includes("sum by (pod)") && expr.includes("container_cpu_usage_seconds_total")) {
        return RESPONSES.podCpuByPod;
      }
      if (expr.includes("sum by (pod)") && expr.includes("container_memory_working_set_bytes")) {
        return RESPONSES.podMemByPod;
      }
      if (expr.includes("sum by (pod)") && expr.includes("container_network_receive_bytes_total")) {
        return podNetwork ? RESPONSES.podRxByPod : [];
      }
      if (expr.includes("sum by (pod)") && expr.includes("container_network_transmit_bytes_total")) {
        return podNetwork ? RESPONSES.podTxByPod : [];
      }

      if (expr.includes("node_cpu_seconds_total")) return RESPONSES.nodeCpu;
      if (expr.includes("node_memory_MemAvailable")) return RESPONSES.nodeMem;
      if (expr.includes("node_filesystem_avail")) return RESPONSES.nodeDisk;
      if (expr.includes("node_load1")) return RESPONSES.nodeLoad;
      if (expr.includes("kube_pod_container_status_restarts_total") && expr.includes("topk")) return RESPONSES.podRestartsTop;
      if (expr.includes("kube_pod_container_status_restarts_total")) return RESPONSES.podRestarts;
      if (expr.includes('phase="Running"')) return RESPONSES.podRunning;
      if (expr.includes('phase="Pending"')) return RESPONSES.podPending;
      if (expr.includes('phase="Failed"')) return RESPONSES.podFailed;
      if (expr.includes('phase="Succeeded"')) return RESPONSES.podSucceeded;
      if (expr.includes("node_network_receive_bytes_total")) return RESPONSES.netRx;
      if (expr.includes("node_network_transmit_bytes_total")) return RESPONSES.netTx;
      if (expr.includes("node_netstat_Tcp_CurrEstab")) return RESPONSES.tcpConns;
      if (expr.includes("count(up == 1)")) return RESPONSES.targetsUp;
      if (expr.includes("count(up == 0)")) return RESPONSES.targetsDown;
      if (expr.includes("ALERTS")) return RESPONSES.alertsFiring;
      if (expr.trim() === "up") return RESPONSES.targets;
      return [];
    },

    /** 区间查询：返回 Prometheus 风格的秒级时间戳。 */
    async queryRange(_expr, { start, end }) {
      return [
        {
          metric: {},
          values: [
            [start, "40.5"],
            [start + (end - start) / 2, "52.25"],
            [end, "61"],
          ],
        },
      ];
    },
  };
}

const testConfig = {
  metricsIntervalMs: 15000,
  metricsRangeSeconds: 1800,
  k8sNamespace: "",
};

test("节点指标按 instance 横向拼装，并按 CPU 倒序", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.nodes.length, 2);
  assert.equal(snapshot.nodes[0].instance, "node-a");
  assert.equal(snapshot.nodes[0].cpu, 68.4);
  assert.equal(snapshot.nodes[0].mem, 72.9);
  assert.equal(snapshot.nodes[0].disk, 41.2);
  assert.equal(snapshot.nodes[0].load1, 6);
  assert.equal(snapshot.nodes[1].instance, "node-b");
});

test("集群水位取各节点平均，负载取平均而不是求和", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);
  const cluster = snapshot.cluster;

  assert.equal(cluster.count, 2);
  // (68.4 + 45.1) / 2
  assert.equal(cluster.cpu, 56.8);
  // (72.9 + 58.0) / 2
  assert.equal(cluster.mem, 65.5);
  // (41.2 + 30.5) / 2
  assert.equal(cluster.disk, 35.9);
  // (6.0 + 2.0) / 2 —— 求和会得到 8，这是曾经真实出现过的错误
  assert.equal(cluster.load1, 4);
});

test("Pod 相位求和、总数与重启榜（过滤零值并倒序）", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);

  assert.equal(snapshot.pods.running, 218);
  assert.equal(snapshot.pods.pending, 15);
  assert.equal(snapshot.pods.failed, 5);
  assert.equal(snapshot.pods.succeeded, 34);
  assert.equal(snapshot.pods.total, 272);
  assert.equal(snapshot.pods.restarts, 14);

  // restarts=0 的条目不应出现在「重启最多的容器」里
  assert.equal(snapshot.pods.top.length, 2);
  assert.deepEqual(snapshot.pods.top[0], { namespace: "ret2shell", pod: "chal-a", restarts: 4 });
});

test("可用性：在线/离线/告警与逐目标状态", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);

  assert.equal(snapshot.availability.up, 5);
  assert.equal(snapshot.availability.down, 1);
  assert.equal(snapshot.availability.firing, 1);
  // 离线的目标排序在前，方便运维第一眼看到问题
  assert.equal(snapshot.availability.targets[0].up, false);
  assert.equal(snapshot.availability.targets[1].up, true);
});

test("趋势时间轴必须是毫秒，与队伍得分历史保持一致", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);

  assert.ok(snapshot.trend.length > 0, "应当产出趋势点");
  const first = snapshot.trend[0].t;
  // 秒级时间戳约为 1.7e9，毫秒级约为 1.7e12。这里必须落在毫秒量级。
  assert.ok(first > 1e12, `趋势时间戳疑似为秒：${first}`);
  const year = new Date(first).getFullYear();
  assert.ok(year >= 2020 && year <= 2100, `时间戳换算出的年份不合理：${year}`);
});

test("单个查询失败不会让整轮采集失败，只记录错误", async () => {
  const snapshot = await collectClusterMetrics(fakeClient({ fail: ["node_memory_MemAvailable"] }), testConfig);

  assert.equal(snapshot.ok, false);
  assert.ok(snapshot.errors.some((error) => error.message.includes("injected failure")));
  // 其余面板的数据依然可用
  assert.equal(snapshot.nodes.length, 2);
  assert.equal(snapshot.pods.running, 218);
  // mem 缺失的节点应当为 null，而不是 0（0 会被误读成「内存完全空闲」）
  assert.equal(snapshot.nodes[0].mem, null);
});

test("靶机逐 Pod 资源：按 CPU 倒序，并给出合计与运行数", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);
  const pods = snapshot.challengePods;

  assert.equal(pods.count, 2);
  assert.equal(pods.running, 2);
  // 吃资源最多的排最前——这才是运维要先看到的一行
  assert.equal(pods.pods[0].pod, "ret2shell-1");
  assert.equal(pods.pods[0].cpu, 0.42);
  assert.equal(pods.pods[0].mem, 52_428_800);
  assert.equal(pods.pods[1].pod, "ret2shell-2");
  assert.equal(pods.cpuTotal, 0.5);
  assert.equal(pods.memTotal, 62_914_560);
});

test("靶机逐 Pod 带宽：rx/tx 按 pod 名拼到对应的那一行", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);
  const pods = snapshot.challengePods.pods;
  const first = pods.find((item) => item.pod === "ret2shell-1");
  const second = pods.find((item) => item.pod === "ret2shell-2");

  // 字节/秒，且取整（与内存字段的约定一致）
  assert.equal(first.rxBps, 1_048_576);
  assert.equal(first.txBps, 262_144);
  assert.equal(second.txBps, 8_192);
});

test("某一台缺网络序列时该字段是 null，而不是 0 / NaN", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);
  const second = snapshot.challengePods.pods.find((item) => item.pod === "ret2shell-2");

  // 0 会被读成「完全没有流量」，NaN 会让格式化函数输出乱码——两者都不允许。
  assert.equal(second.rxBps, null);
  assert.notEqual(second.rxBps, 0);
  assert.equal(Number.isNaN(second.rxBps), false);
});

test("带宽合计等于逐 Pod 值之和；一条序列都没有时为 null", async () => {
  const snapshot = await collectClusterMetrics(fakeClient(), testConfig);
  const pods = snapshot.challengePods;

  // 只有 ret2shell-1 有 rx：1_048_576
  assert.equal(pods.rxBpsTotal, 1_048_576);
  // 两台都有 tx：262_144 + 8_192
  assert.equal(pods.txBpsTotal, 270_336);
  assert.equal(
    pods.rxBpsTotal,
    snapshot.challengePods.pods.reduce((sum, item) => sum + (item.rxBps ?? 0), 0)
  );

  // 命名空间里一个带宽序列都没有：合计必须是 null，而不是 0
  const empty = await collectClusterMetrics(fakeClient({ podNetwork: false }), testConfig);
  assert.equal(empty.challengePods.rxBpsTotal, null);
  assert.equal(empty.challengePods.txBpsTotal, null);
  for (const item of empty.challengePods.pods) {
    assert.equal(item.rxBps, null);
    assert.equal(item.txBps, null);
  }
});

test("逐 Pod 带宽的 PromQL：命名空间过滤 + 排除 lo + rate(...[5m])", async () => {
  const seen = [];
  const client = fakeClient();
  const original = client.queryVector.bind(client);
  client.queryVector = async (expr) => {
    if (expr.includes("container_network_")) seen.push(expr);
    return await original(expr);
  };

  await collectClusterMetrics(client, { ...testConfig, k8sNamespace: "ret2shell" });

  const rx = seen.find((expr) => expr.includes("container_network_receive_bytes_total"));
  const tx = seen.find((expr) => expr.includes("container_network_transmit_bytes_total"));
  assert.ok(rx && tx, "应当查询逐 Pod 的上下行带宽");

  // 选择器必须是**一个** {} 里的逗号分隔列表：手工拼字符串最容易拼出
  // {...}{...} 或漏掉逗号，Prometheus 会直接报解析错误。
  assert.equal(
    rx,
    'sum by (pod) (rate(container_network_receive_bytes_total{interface!="lo",namespace=~"ret2shell"}[5m]))'
  );
  assert.equal(
    tx,
    'sum by (pod) (rate(container_network_transmit_bytes_total{interface!="lo",namespace=~"ret2shell"}[5m]))'
  );
  for (const expr of [rx, tx]) {
    // counter 必须 rate，绝不能把裸的累计值当成带宽。
    assert.match(expr, /rate\([^)]*\[5m\]\)/, `带宽查询必须 rate：${expr}`);
    assert.match(expr, /namespace=~"ret2shell"/, `未注入命名空间过滤：${expr}`);
    assert.match(expr, /^sum by \(pod\) \(/);
  }

  // 未配置命名空间时选择器里只剩下 interface 条件，不能留下尾逗号。
  const bare = [];
  const bareClient = fakeClient();
  const bareOriginal = bareClient.queryVector.bind(bareClient);
  bareClient.queryVector = async (expr) => {
    if (expr.includes("container_network_")) bare.push(expr);
    return await bareOriginal(expr);
  };
  await collectClusterMetrics(bareClient, testConfig);
  const bareRx = bare.find((expr) => expr.includes("container_network_receive_bytes_total"));
  assert.equal(
    bareRx,
    'sum by (pod) (rate(container_network_receive_bytes_total{interface!="lo"}[5m]))'
  );
});

test("缺少 cAdvisor 指标时靶机面板单独降级，其余面板不受影响", async () => {
  const snapshot = await collectClusterMetrics(
    fakeClient({ fail: ["container_cpu_usage_seconds_total"] }),
    testConfig
  );

  assert.equal(snapshot.challengePods.pods.length, 0);
  assert.equal(snapshot.challengePods.count, 0);
  assert.ok(snapshot.errors.some((error) => error.message.includes("injected failure")));
  // 其他面板照常
  assert.equal(snapshot.pods.running, 218);
  assert.equal(snapshot.nodes.length, 2);
});

test("命名空间过滤会注入到所有容器类查询里", async () => {
  const seen = [];
  const client = fakeClient();
  const original = client.queryVector.bind(client);
  client.queryVector = async (expr) => {
    if (expr.includes("kube_pod_") || expr.includes("container_")) seen.push(expr);
    return await original(expr);
  };

  await collectClusterMetrics(client, { ...testConfig, k8sNamespace: "ret2shell-challenge" });

  assert.ok(seen.length > 0, "应当查询过容器类指标");
  for (const expr of seen) {
    // 相位统计、重启总数、重启榜、逐 Pod CPU/内存都必须限定命名空间，
    // 否则统计里会混进 kube-system / monitoring 之类的系统 Pod。
    // 选择器用 =~（正则匹配），因此普通命名空间名与正则都能直接填。
    assert.match(
      expr,
      /namespace=~"ret2shell-challenge"/,
      `未注入命名空间过滤：${expr}`
    );
  }
  // 重启榜与逐 Pod 查询确实走的是带过滤的构造
  assert.ok(
    seen.some((expr) => expr.includes("topk") && expr.includes("kube_pod_container_status_restarts_total")),
    "重启榜应当被查询"
  );
  assert.ok(
    seen.some((expr) => expr.includes("container_cpu_usage_seconds_total") && expr.includes("sum by (pod)")),
    "逐 Pod CPU 应当被查询"
  );
});

test("未配置命名空间时不注入过滤条件", async () => {
  const seen = [];
  const client = fakeClient();
  const original = client.queryVector.bind(client);
  client.queryVector = async (expr) => {
    if (expr.includes("kube_pod_") || expr.includes("container_")) seen.push(expr);
    return await original(expr);
  };

  await collectClusterMetrics(client, testConfig);

  assert.ok(seen.length > 0);
  for (const expr of seen) {
    assert.ok(!expr.includes("namespace=~"), `不应注入命名空间：${expr}`);
  }
});

test("MOCK_MODE 的靶机带宽与真实路径同形状，且不会出现 undefined / NaN", () => {
  const snapshot = mockMetrics({
    metricsIntervalMs: 15000,
    metricsRangeSeconds: 1800,
    k8sNamespace: "ret2shell",
  });
  const challenge = snapshot.challengePods;

  assert.equal(challenge.pods.length > 0, true);
  assert.equal(challenge.count, challenge.pods.length);
  assert.equal(challenge.running, challenge.pods.length);
  // 合计必须与逐 Pod 值一致，否则面板上的数字会和列表对不上。
  assert.equal(
    challenge.rxBpsTotal,
    challenge.pods.reduce((sum, item) => sum + item.rxBps, 0)
  );
  assert.equal(
    challenge.txBpsTotal,
    challenge.pods.reduce((sum, item) => sum + item.txBps, 0)
  );

  for (const item of challenge.pods) {
    for (const field of ["rxBps", "txBps"]) {
      assert.equal(typeof item[field], "number", `${item.pod}.${field} 必须是数字`);
      assert.equal(Number.isFinite(item[field]), true, `${item.pod}.${field} 不能是 NaN/Infinity`);
      // 量级：几十 KB/s ~ 几 MB/s
      assert.ok(
        item[field] >= 8e3 && item[field] <= 5e6,
        `${item.pod}.${field} 超出合理量级：${item[field]}`
      );
    }
  }
  // 各 Pod 的带宽应当有明显差异，而不是所有靶机同一个数。
  const values = challenge.pods.map((item) => item.rxBps);
  assert.ok(new Set(values).size > values.length / 2, "各 Pod 的带宽差异过小");
});
