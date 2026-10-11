import { EventEmitter } from "node:events";
import { createEventBook } from "./events.mjs";

/**
 * 内置模拟数据源（MOCK_MODE=true）。
 *
 * 存在的意义有两个：
 *   1. 在拿到 Grafana / ret2shell 真实凭据之前，大屏就能跑起来、能验收布局与工艺；
 *   2. 演示与培训场景下，可以在没有真实集群的机器上展示完整效果。
 *
 * 所有数值都是时间的确定性函数（正弦 + 哈希噪声），因此刷新页面不会跳变，
 * 趋势图也会自然地连续演进，而不是每次随机重画。
 */

const NODE_NAMES = ["node-a-01", "node-a-02", "node-b-01", "node-b-02", "node-c-01", "node-c-02"];

const TEAM_NAMES = [
  "星尘实验室",
  "白泽",
  "N30",
  "暗流",
  "NullPointer",
  "玄武",
  "Rustacean",
  "赤霄",
  "Polaris",
  "0x0BAD",
  "烛龙",
  "ByteForce",
  "山海",
  "KernelPanic",
  "青鸾",
  "ShadowWalk",
];

const INSTITUTES = ["清华大学", "北京大学", "浙江大学", "上海交通大学", "中国矿业大学", "电子科技大学", "武汉大学", "中山大学"];

const CHALLENGES = [
  { id: 1, name: "ez_upload", category: "Web" },
  { id: 2, name: "jwt_forge", category: "Web" },
  { id: 3, name: "babystack", category: "Pwn" },
  { id: 4, name: "heap_notes", category: "Pwn" },
  { id: 5, name: "vm_revenge", category: "Reverse" },
  { id: 6, name: "wasm_guard", category: "Reverse" },
  { id: 7, name: "lattice_lite", category: "Crypto" },
  { id: 8, name: "rsa_reuse", category: "Crypto" },
  { id: 9, name: "traffic_dig", category: "取证" },
  { id: 10, name: "log_hunter", category: "取证" },
  { id: 11, name: "misc_escape", category: "Misc" },
  { id: 12, name: "综合防御-01", category: "综合防御" },
];

export const MOCK_CHALLENGES = CHALLENGES;

/**
 * 靶机 Pod 名。真实集群里是 <题目>-<ReplicaSet 哈希>-<随机后缀>，
 * 这里用固定后缀拼出来，既像真的，又保证每次刷新都是同一批名字。
 */
const POD_SUFFIXES = [
  "7d9f-2xk4",
  "5c8b-hh2m",
  "84d7-lz5p",
  "9f2c-q4tn",
  "3ab1-w8zd",
  "6e40-r7pk",
  "b5f3-m2vc",
  "1d8a-jx9q",
  "c7e2-t4nb",
  "0a9f-zp6r",
  "48d6-kq3w",
  "e1b7-v5ms",
];

const CHALLENGE_PODS = CHALLENGES.map((challenge, index) => {
  const slug = challenge.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  // 纯中文题名（如「综合防御-01」）转出来只剩数字，回退到题目 id 更可读。
  const label = /[a-z]/.test(slug) ? slug : String(challenge.id);
  return `chal-${label}-${POD_SUFFIXES[index % POD_SUFFIXES.length]}`;
});

/** 32 位整数哈希，给每个实体系上一个稳定的随机相位。 */
function hash(value) {
  let result = 2166136261;
  const text = String(value);
  for (let index = 0; index < text.length; index += 1) {
    result ^= text.charCodeAt(index);
    result = Math.imul(result, 16777619);
  }
  return ((result >>> 0) % 10000) / 10000;
}

/** 平滑波形：base + 振幅·sin，phase 由实体名哈希得到，保证各节点曲线错开。 */
function wave(seconds, periodSeconds, phase, amplitude, base) {
  return base + amplitude * Math.sin(((seconds / periodSeconds) + phase) * Math.PI * 2);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function mockGame() {
  const now = Date.now();
  return {
    id: 1,
    name: "第六届网络安全攻防演练",
    brief: "模拟数据模式",
    // 比赛进行中：已开始 2 小时，还剩 6 小时。
    startAt: now - 2 * 3600 * 1000,
    endAt: now + 6 * 3600 * 1000,
    registerAt: now - 48 * 3600 * 1000,
    archiveAt: now + 30 * 24 * 3600 * 1000,
    hidden: false,
    offline: false,
    frozen: false,
    hostType: 1,
    teamSize: 4,
    logo: null,
  };
}

export function mockMetrics(config) {
  const nowSeconds = Date.now() / 1000;
  const step = Math.max(30, Math.round(config.metricsIntervalMs / 1000) * 2);
  const points = Math.max(20, Math.floor(config.metricsRangeSeconds / step));

  const nodes = NODE_NAMES.map((instance) => {
    const phase = hash(instance);
    return {
      instance,
      cpu: round(clamp(wave(nowSeconds, 900, phase, 22, 46), 3, 98), 1),
      mem: round(clamp(wave(nowSeconds, 2400, phase + 0.3, 14, 62), 10, 96), 1),
      disk: round(clamp(wave(nowSeconds, 7200, phase + 0.6, 6, 41), 5, 95), 1),
      load1: round(clamp(wave(nowSeconds, 700, phase + 0.15, 2.4, 5.6), 0.2, 40), 2),
    };
  }).sort((a, b) => b.cpu - a.cpu);

  const cluster = {
    cpu: round(nodes.reduce((sum, node) => sum + node.cpu, 0) / nodes.length, 1),
    mem: round(nodes.reduce((sum, node) => sum + node.mem, 0) / nodes.length, 1),
    disk: round(nodes.reduce((sum, node) => sum + node.disk, 0) / nodes.length, 1),
    // 与真实指标路径保持一致：负载取平均，而不是求和。
    load1: round(
      nodes.reduce((sum, node) => sum + node.load1, 0) / nodes.length,
      2
    ),
    count: nodes.length,
  };

  const running = Math.round(clamp(wave(nowSeconds, 600, 0.11, 38, 212), 40, 400));
  const pending = Math.round(clamp(wave(nowSeconds, 420, 0.42, 7, 9), 0, 40));
  const failed = Math.round(clamp(wave(nowSeconds, 1500, 0.77, 2, 3), 0, 12));

  const pods = {
    running,
    pending,
    failed,
    succeeded: 34,
    total: running + pending + failed + 34,
    restarts: Math.round(clamp(wave(nowSeconds, 3000, 0.21, 6, 14), 0, 60)),
    top: [
      { namespace: "ret2shell", pod: "chal-ez-upload-7d9f-2xk4", restarts: 4 },
      { namespace: "ret2shell", pod: "chal-babystack-5c8b-hh2m", restarts: 3 },
      { namespace: "kube-system", pod: "coredns-6f8d-qq9z", restarts: 2 },
      { namespace: "ret2shell", pod: "chal-heap-notes-84d7-lz5p", restarts: 1 },
    ],
  };

  const rx = clamp(wave(nowSeconds, 260, 0.05, 22e6, 68e6), 2e6, 200e6);
  const tx = clamp(wave(nowSeconds, 310, 0.35, 16e6, 41e6), 1e6, 160e6);

  // 靶机逐 Pod 资源：与真实路径（cAdvisor）保持完全相同的形状，
  // 因此前端在 MOCK_MODE 下不需要任何分支。带宽同样是每秒字节数（rate 之后的量）。
  const challengePodList = CHALLENGE_PODS.map((pod, index) => {
    const phase = hash(pod);
    // 「活跃度」取自 Pod 名哈希：有的靶机几乎没人碰，有的被打得很热闹，
    // 因此各 Pod 的带宽差异是稳定的，而不是每次刷新随机跳。
    const activity = 0.08 + hash(`${pod}-traffic`) ** 2 * 1.3;
    return {
      pod,
      cpu: round(clamp(wave(nowSeconds, 600 + (index % 5) * 90, phase + 0.2, 0.22, 0.28), 0.01, 1.6), 3),
      mem: Math.round(clamp(wave(nowSeconds, 1800, phase + 0.5, 42e6, 118e6), 24e6, 320e6)),
      // 量级：几十 KB/s ~ 几 MB/s，与真实靶机容器的观感一致。
      rxBps: Math.round(clamp(1.9e6 * activity * wave(nowSeconds, 620, phase + 0.4, 0.3, 0.85), 12e3, 4.5e6)),
      txBps: Math.round(clamp(1.1e6 * activity * wave(nowSeconds, 540, phase + 0.7, 0.32, 0.8), 8e3, 3.5e6)),
      running: true,
    };
  }).sort((a, b) => b.cpu - a.cpu);

  const challengePods = {
    count: challengePodList.length,
    running: challengePodList.length,
    cpuTotal: round(
      challengePodList.reduce((sum, item) => sum + item.cpu, 0),
      3
    ),
    memTotal: challengePodList.reduce((sum, item) => sum + item.mem, 0),
    // 合计与真实路径一致：逐 Pod 值（已取整）之和，绝不会是 undefined / NaN。
    rxBpsTotal: challengePodList.reduce((sum, item) => sum + item.rxBps, 0),
    txBpsTotal: challengePodList.reduce((sum, item) => sum + item.txBps, 0),
    pods: challengePodList,
  };

  const targets = [
    { job: "prometheus", instance: "10.0.1.11:9090", up: true },
    { job: "kube-state-metrics", instance: "10.0.1.12:8080", up: true },
    { job: "node-exporter", instance: "10.0.1.21:9100", up: true },
    { job: "node-exporter", instance: "10.0.1.22:9100", up: true },
    { job: "ret2shell-server", instance: "10.0.2.5:8080", up: true },
    { job: "ret2shell-checker", instance: "10.0.2.6:8081", up: false },
  ];

  const trend = [];
  for (let index = points; index >= 0; index -= 1) {
    const at = nowSeconds - index * step;
    trend.push({
      // 与真实 Prometheus 路径一致：趋势点的时间轴一律用毫秒。
      t: Math.round(at * 1000),
      cpu: round(clamp(wave(at, 900, 0.2, 16, 47), 3, 98), 1),
      mem: round(clamp(wave(at, 2400, 0.5, 10, 63), 10, 96), 1),
      rx: Math.round(clamp(wave(at, 260, 0.05, 22e6, 68e6), 1e6, 220e6)),
      tx: Math.round(clamp(wave(at, 310, 0.35, 16e6, 41e6), 1e6, 180e6)),
    });
  }

  return {
    generatedAt: Date.now(),
    ok: true,
    errors: [],
    cluster,
    nodes,
    pods,
    challengePods,
    network: {
      rx,
      tx,
      tcpConns: Math.round(clamp(wave(nowSeconds, 480, 0.9, 900, 4200), 200, 9000)),
    },
    availability: {
      up: targets.filter((target) => target.up).length,
      down: targets.filter((target) => !target.up).length,
      firing: 1,
      targets,
    },
    trend,
  };
}

/**
 * 模拟记分牌。分数随比赛时间持续推进，且每次调用都基于同一套时间函数，
 * 因此排行榜的名次变化是连续、可信的，而不会来回横跳。
 */
export function mockScoreboard() {
  const now = Date.now();
  const nowSeconds = now / 1000;

  const teams = TEAM_NAMES.map((name, index) => {
    const phase = hash(name);
    // 强队基础分更高，且推进更快，形成稳定的梯队。
    const strength = 1 - index / (TEAM_NAMES.length + 4);
    const base = 2400 * strength ** 1.6 + 180;
    const pace = 220 * strength + 40;
    const score = Math.round(base + pace * (0.6 + 0.4 * Math.sin((nowSeconds / 3600 + phase) * Math.PI * 2)) * 3);

    const solves = Math.max(1, Math.round(score / 145));
    const history = [];
    let running = 0;
    for (let step = 0; step < solves; step += 1) {
      running += Math.round(145 + phase * 40);
      history.push({
        score: running,
        at: now - (solves - step) * (5 + phase * 6) * 60 * 1000,
        challengeId: CHALLENGES[(step + index) % CHALLENGES.length].id,
        blood: step === 0 && index < 3 ? index + 1 : null,
      });
    }

    return {
      id: index + 1,
      name,
      score,
      state: "passed",
      instituteId: (index % INSTITUTES.length) + 1,
      institute: INSTITUTES[index % INSTITUTES.length],
      tag: null,
      lastActiveAt: now - Math.round(phase * 90000),
      solves,
      history,
      fallbackRank: index + 1,
    };
  })
    .sort((a, b) => b.score - a.score)
    .map((team, index) => ({
      ...team,
      rank: index + 1,
      lastScoreAt: team.history.length > 0 ? team.history[team.history.length - 1].at : null,
    }));

  return { total: teams.length, teams, updatedAt: now };
}

export function mockStatistics() {
  return {
    total_players: 268,
    total_teams: TEAM_NAMES.length,
    total_passed_teams: TEAM_NAMES.length,
    total_submissions: 4180,
    total_solves: 1126,
    institute_players: {},
    institute_teams: {},
    challenge_submissions: Object.fromEntries(CHALLENGES.map((challenge) => [challenge.id, 40 + challenge.id * 7])),
    challenge_solves: Object.fromEntries(CHALLENGES.map((challenge, index) => [challenge.id, 30 - index * 2])),
  };
}

/**
 * 模拟事件流：按不固定间隔产出解题 / 一血 / 宕机 / 提示等事件，
 * 让大屏的滚动播报与地球脉冲在离线状态下也能动起来。
 */
export class MockEventFeed extends EventEmitter {
  constructor({ intervalMs = 3200, historyLimit = 200 } = {}) {
    super();
    this.intervalMs = intervalMs;
    this.timer = null;
    this.sequence = 0;
    this.startedAt = Date.now();
    // 与真实事件流共用同一份账本实现，快照结构因此完全一致。
    this.book = createEventBook({ historyLimit });
    this.seed(48);
  }

  get totalSolves() {
    return this.book.totalSolves;
  }

  solvesPerMinute() {
    return this.book.solvesPerMinute();
  }

  challengeHeat() {
    return this.book.challengeHeat();
  }

  recent(limit) {
    return this.book.recent(limit);
  }

  oldestAt() {
    return this.book.oldestAt();
  }

  size() {
    return this.book.size();
  }

  solveCountInHistory() {
    return this.book.solveCountInHistory();
  }

  /** 预填一段历史，让大屏在打开的第一秒就是「比赛进行中」的状态。 */
  seed(count) {
    const now = Date.now();
    const events = [];
    for (let index = count; index > 0; index -= 1) {
      // 越靠近现在越密集，符合比赛后半程节奏加快的真实观感。
      const at = now - Math.round((index ** 1.35 / count ** 0.35) * 42 * 60 * 1000);
      events.push(this.makeEvent(at));
    }
    // 账本按下标 0 为最新，因此反向灌入。
    for (const event of events.reverse()) this.book.record(event);
  }

  /** 与 EventHub 保持同名接口，供 state.mjs 统一调用。 */
  record(event) {
    return this.book.record(event);
  }

  start() {
    this.stop();
    const schedule = () => {
      // 3.2s ± 1.6s 的随机间隔，避免机械的节拍感。
      const delay = this.intervalMs * (0.5 + Math.random());
      this.timer = setTimeout(() => {
        const event = this.makeEvent(Date.now());
        this.book.record(event);
        this.emit("event", event);
        schedule();
      }, delay);
      this.timer.unref?.();
    };
    schedule();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** 合成一条可信的事件。约 1/10 是公告或题目异常，其余是解题（其中约 1/6 记为一血）。 */
  makeEvent(ts) {
    const roll = Math.random();
    const team = TEAM_NAMES[Math.floor(Math.random() * TEAM_NAMES.length)];
    const challenge = CHALLENGES[Math.floor(Math.random() * CHALLENGES.length)];
    const id = `mock-${ts}-${this.sequence++}`;

    if (roll < 0.06) {
      return {
        id,
        ts,
        kind: "challenge_down",
        severity: "danger",
        challenge: { id: challenge.id, name: challenge.name, category: challenge.category },
        message: `题目异常：${challenge.name} 检查未通过`,
      };
    }

    if (roll < 0.1) {
      return {
        id,
        ts,
        kind: "new_notification",
        severity: "info",
        message: "裁判组已发布新的比赛公告，请各队注意查看",
      };
    }

    return {
      id,
      ts,
      kind: "solve",
      severity: "success",
      team: { id: TEAM_NAMES.indexOf(team) + 1, name: team },
      user: { id: null, name: `${team}·队员${1 + Math.floor(Math.random() * 4)}` },
      challenge: { id: challenge.id, name: challenge.name, category: challenge.category },
      blood: null,
      // 与真实数据一致：不做「几血」判定，只是普通解题。
      message: `${team} 解题成功 ${challenge.name}`,
    };
  }

  describeStatus() {
    return {
      status: "connected",
      connected: true,
      connectedAt: this.startedAt,
      lastActivityAt: Date.now(),
      lastError: null,
      reconnectAttempts: 0,
      totalSolves: this.totalSolves,
      solvesPerMinute: this.solvesPerMinute(),
      mock: true,
    };
  }
}

