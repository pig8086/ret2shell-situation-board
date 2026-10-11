import { EventEmitter } from "node:events";
import WebSocket from "ws";

/**
 * ret2shell 事件推送中继。
 *
 * 平台侧的 WebSocket（/event/connect?game_id=&token=）只把 token 持有者当作一条
 * 单向事件流：服务端发送的是序列化后的 `Event` 枚举，**不含 game_id**。
 * 该枚举声明了 `#[serde(rename_all = "snake_case")]`，所以线上形如
 * {"submission":{...}} / {"devops":{...}} / {"challenge":{...}} /
 * {"game":{...}} / {"chat":{...}}。
 *
 * 隐私约束：`submission.content` 是选手提交的原始 flag，`operator.email` 是明文邮箱。
 * 这两项**绝不**进入这里产出的事件对象，也就永远不会被推到浏览器或投到大屏上。
 * 归一化只保留 id、昵称与题目名。
 *
 * 中继在这里做三件事：
 *   1. 维持一条到平台的连接（断线退避重连、Ping 存活探测）；
 *   2. 把平台事件翻译成大屏能直接消费的语义事件（解题 / 一血 / 宕机 / 冻结…）；
 *   3. 维护滚动事件流与派生统计，供 HTTP 快照与前端 WebSocket 复用。
 *
 * 浏览器看不到 WebSocket 的 Ping/Pong 帧，所以存活判定必须在服务端做——
 * 这也正是把中继放在 BFF 而不是前端的原因之一。
 */

/** 平台事件 → 大屏语义。severity 决定前端配色。 */
const SEVERITY = {
  correct: "success",
  cheated: "danger",
  too_quick: "warning",
  up: "danger",
  down: "info",
  new_hint: "info",
  freeze: "warning",
  unfreeze: "success",
  new_notification: "info",
  cluster_overloaded: "danger",
  cluster_recovered: "success",
  server_panic: "danger",
};

/** 平台模型字段名在各版本间有过调整，这里按优先级兜底取值。 */
function pick(source, ...keys) {
  if (!source || typeof source !== "object") return null;
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return null;
}

function describeTeam(team) {
  if (!team) return null;
  return {
    id: pick(team, "id"),
    name: pick(team, "name", "nickname") ?? "未知队伍",
  };
}

function describeUser(user) {
  if (!user) return null;
  return {
    id: pick(user, "id"),
    name: pick(user, "nickname", "name", "account") ?? "未知选手",
  };
}

/** 平台上的 Challenge 没有 category 字段：分类就是 `tag` 数组里 primary 的那个标签。 */
export function primaryTag(challenge) {
  const tags = Array.isArray(challenge?.tag) ? challenge.tag : [];
  const primary = tags.find((tag) => tag?.primary) ?? tags[0];
  return primary?.name ?? "未分类";
}

function describeChallenge(challenge) {
  if (!challenge) return null;
  return {
    id: pick(challenge, "id"),
    name: pick(challenge, "name", "title") ?? "未知题目",
    category: primaryTag(challenge),
  };
}

let sequence = 0;

/**
 * 平台侧的 `Event` 枚举带 `#[serde(rename_all = "snake_case")]`
 * （crates/event/src/events.rs:91-92），因此线上键名是全小写的
 * `submission` / `challenge` / `game` / `chat` / `devops`。
 * 这里同时接受首字母大写的形式，以免平台某天改动序列化策略时整屏静默失联。
 */
const VARIANTS = {
  challenge: "Challenge",
  submission: "Submission",
  game: "Game",
  chat: "Chat",
  devops: "Devops",
};

function resolveVariant(key) {
  return VARIANTS[key] ?? (Object.values(VARIANTS).includes(key) ? key : null);
}

/** 把一条平台 `Event` 归一化为大屏事件；无法识别的返回 null。 */
export function normalizeEvent(raw) {
  if (!raw || typeof raw !== "object") return null;

  const key = Object.keys(raw)[0];
  const variant = resolveVariant(key);
  if (!variant) return null;
  const payload = raw[key];
  if (!payload) return null;

  const ts = Date.now();
  const base = { id: `e${ts}-${sequence++}`, ts };

  switch (variant) {
    case "Submission": {
      const team = describeTeam(payload.team);
      const user = describeUser(payload.operator);
      const challenge = describeChallenge(payload.challenge);
      const type = payload.event_type ?? "correct";
      const submissionId = pick(payload.submission, "id");
      const correct = type === "correct";

      const label = correct
        ? "解题成功"
        : type === "cheated"
          ? "作弊判定"
          : type === "too_quick"
            ? "提交过快"
            : "提交事件";

      return {
        ...base,
        // 与提交记录回填共用 `s:<提交 id>` 这一 id 空间：
        // 同一次提交无论是实时推来的还是后来从日志回填的，都只会被记一次。
        id: submissionId !== null ? `s:${submissionId}` : base.id,
        // 平台虽然会推 blood_state，但看板不做「几血」的呈现：
        // 历史窗口不完整时该字段无法核对，展示一个可能错的竞技指标得不偿失。
        kind: correct ? "solve" : "submission",
        severity: SEVERITY[type] ?? "info",
        team,
        user,
        challenge,
        blood: null,
        milestoneCount: Array.isArray(payload.milestones) ? payload.milestones.length : 0,
        reason: payload.reason ?? null,
        message: `${team?.name ?? user?.name ?? "未知队伍"} ${label} ${challenge?.name ?? ""}`.trim(),
      };
    }

    case "Challenge": {
      const challenge = describeChallenge(payload.challenge);
      const type = payload.event_type ?? "up";
      return {
        ...base,
        kind: type === "up" ? "challenge_up" : type === "down" ? "challenge_down" : "challenge_hint",
        severity: SEVERITY[type] ?? "info",
        user: describeUser(payload.operator),
        challenge,
        message:
          type === "up"
            ? `题目上线：${challenge?.name ?? "未知题目"}`
            : type === "down"
              ? `题目下线：${challenge?.name ?? "未知题目"}`
              : `新增提示：${challenge?.name ?? "未知题目"}`,
      };
    }

    case "Game": {
      const type = payload.event_type ?? "new_notification";
      return {
        ...base,
        kind: type,
        severity: SEVERITY[type] ?? "info",
        user: describeUser(payload.operator),
        message: payload.message || (type === "freeze" ? "比赛已冻结" : type === "unfreeze" ? "比赛已解冻" : "比赛通知"),
      };
    }

    case "Chat": {
      // 题目讨论区的发言是选手之间的话，不是赛事态势。
      // 把它原样投到领导看板的滚动横幅上等于公开私信，所以**整条丢弃**：
      // 内容根本不进入 BFF 的事件账本，前端也就无从渲染。
      // `events.test.mjs` 把这条隐私约束钉住了。
      return null;
    }

    case "Devops": {
      const type = payload.event_type ?? "server_panic";
      const running = payload.running ?? null;
      const pending = payload.pending ?? null;
      return {
        ...base,
        kind: type,
        severity: SEVERITY[type] ?? "info",
        message:
          payload.message ||
          (type === "cluster_overloaded"
            ? `集群负载过高（运行 ${running ?? "?"} / 排队 ${pending ?? "?"}）`
            : type === "cluster_recovered"
              ? "集群负载已恢复"
              : "服务异常"),
      };
    }

    default:
      return null;
  }
}

/**
 * 事件账本：滚动日志 + 派生统计。
 *
 * 真实事件流（EventHub）与模拟事件流（MockEventFeed）共用这一份实现，
 * 保证快照的结构在两种模式下完全一致，前端不需要为演示模式写任何分支。
 */
export function createEventBook({ historyLimit = 200 } = {}) {
  /** 去重用的已见事件 id。记分牌回填与真实推送可能描述同一次解题。 */
  const seen = new Set();
  const seenOrder = [];

  const book = {
    history: [],
    solvesByChallenge: new Map(),
    solvesByTeam: new Map(),
    solveBuckets: new Map(),
    totalSolves: 0,

    /** @returns {boolean} 是否真的记入（重复事件返回 false） */
    record(event) {
      if (event.id) {
        if (seen.has(event.id)) return false;
        seen.add(event.id);
        seenOrder.push(event.id);
        // 账本只保留 historyLimit 条，seen 同步裁剪，避免长时间运行内存缓慢增长。
        if (seenOrder.length > historyLimit * 4) {
          const drop = seenOrder.splice(0, seenOrder.length - historyLimit * 2);
          for (const id of drop) seen.delete(id);
        }
      }

      book.history.unshift(event);
      if (book.history.length > historyLimit) book.history.length = historyLimit;

      const isSolve = event.kind === "solve";
      if (!isSolve) return true;

      book.totalSolves += 1;

      const challengeId = event.challenge?.id;
      if (challengeId !== undefined && challengeId !== null) {
        book.solvesByChallenge.set(challengeId, (book.solvesByChallenge.get(challengeId) ?? 0) + 1);
      }

      const teamId = event.team?.id;
      if (teamId !== undefined && teamId !== null) {
        book.solvesByTeam.set(teamId, (book.solvesByTeam.get(teamId) ?? 0) + 1);
      }

      const minute = Math.floor(event.ts / 60000);
      book.solveBuckets.set(minute, (book.solveBuckets.get(minute) ?? 0) + 1);
      // 只保留最近 60 分钟的分桶，避免长时间运行时内存缓慢增长。
      const cutoff = minute - 60;
      for (const key of book.solveBuckets.keys()) {
        if (key < cutoff) book.solveBuckets.delete(key);
      }
      return true;
    },

    /** 最近 5 分钟窗口内的解题数，折算成「每分钟解题」。 */
    solvesPerMinute() {
      const current = Math.floor(Date.now() / 60000);
      let total = 0;
      for (let offset = 0; offset < 5; offset += 1) {
        total += book.solveBuckets.get(current - offset) ?? 0;
      }
      return Math.round((total / 5) * 10) / 10;
    },

    challengeHeat() {
      return Object.fromEntries(book.solvesByChallenge);
    },

    recent(limit = 60) {
      return book.history.slice(0, limit);
    },

    /** 账本里最旧一条的时间：用来如实描述这一屏覆盖了多长时间。 */
    oldestAt() {
      return book.history.length > 0 ? book.history[book.history.length - 1].ts : null;
    },

    /** 账本当前条数（受 historyLimit 上限约束）。 */
    size() {
      return book.history.length;
    },

    /**
     * 账本里保留的解题条数（含一血）。
     *
     * 与 `totalSolves` 的区别很重要：`totalSolves` 是只增不减的累计计数，
     * 而账本只保留最近若干条。要算"当前节奏"必须用**仍在窗口内**的条数，
     * 否则累计值会随时间无上限增长，除以固定窗口得到一条虚高的曲线。
     */
    solveCountInHistory() {
      return book.history.filter((event) => event.kind === "solve").length;
    },
  };

  return book;
}

/**
 * 事件中枢：持有到平台的连接，向所有订阅者广播归一化事件，
 * 并维护一份滚动日志与实时统计。
 */
export class EventHub extends EventEmitter {
  constructor(config, { historyLimit = 200 } = {}) {
    super();
    this.config = config;
    this.book = createEventBook({ historyLimit });

    this.socket = null;
    this.status = "idle";
    this.connectedAt = null;
    this.lastActivityAt = null;
    this.lastError = null;

    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.closed = false;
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


  start() {
    if (this.closed) return;
    const { baseUrl, apiBase, gameId, gameToken } = this.config.ret2shell;

    if (!gameToken) {
      this.status = "unconfigured";
      this.lastError = "缺少 RET2SHELL_GAME_TOKEN";
      return;
    }

    const wsBase = baseUrl.replace(/^http/, "ws");
    const url = new URL(`${wsBase}${apiBase}/event/connect`);
    url.searchParams.set("game_id", String(gameId));
    url.searchParams.set("token", gameToken);
    url.searchParams.set("client", "situation-board v0.1.0");

    this.status = this.reconnectAttempts === 0 ? "connecting" : "reconnecting";

    let socket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.lastError = String(error?.message ?? error);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.on("open", () => {
      this.status = "connected";
      this.connectedAt = Date.now();
      this.lastActivityAt = Date.now();
      this.reconnectAttempts = 0;
      this.lastError = null;
      this.emit("status", this.describeStatus());
      this.startWatchdog();
    });

    socket.on("message", (data) => {
      this.lastActivityAt = Date.now();
      this.ingest(data);
    });

    // 平台每 10s 发一次 Ping，ws 会自动回 Pong；这里用它刷新存活时间。
    socket.on("ping", () => {
      this.lastActivityAt = Date.now();
    });

    socket.on("pong", () => {
      this.lastActivityAt = Date.now();
    });

    socket.on("error", (error) => {
      this.lastError = String(error?.message ?? error);
    });

    socket.on("close", (code, reason) => {
      this.stopWatchdog();
      if (this.closed) return;
      this.status = "disconnected";
      this.lastError = this.lastError ?? `连接关闭（${code}${reason?.length ? ` ${reason}` : ""}）`;
      this.emit("status", this.describeStatus());
      this.scheduleReconnect();
    });
  }

  /** 30s 内没有任何消息或 Ping，视为半开连接，主动断开重连。 */
  startWatchdog() {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(
      () => {
        if (!this.lastActivityAt) return;
        if (Date.now() - this.lastActivityAt > 30000) {
          this.lastError = "事件流超过 30s 无心跳，判定连接已失效";
          this.emit("status", this.describeStatus());
          this.socket?.terminate();
        }
      },
      10 * 1000
    );
    this.watchdogTimer.unref?.();
  }

  stopWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    // 指数退避，上限 30s：平台重启时不要把它打垮。
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.reconnectAttempts, 5));
    this.status = "reconnecting";
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  ingest(data) {
    let parsed;
    try {
      parsed = JSON.parse(typeof data === "string" ? data : data.toString("utf8"));
    } catch {
      return;
    }

    const event = normalizeEvent(parsed);
    if (!event) return;

    this.record(event);
    this.emit("event", event);
  }

  record(event) {
    return this.book.record(event);
  }

  describeStatus() {
    return {
      status: this.status,
      connected: this.status === "connected",
      connectedAt: this.connectedAt,
      lastActivityAt: this.lastActivityAt,
      lastError: this.lastError,
      reconnectAttempts: this.reconnectAttempts,
      totalSolves: this.totalSolves,
      solvesPerMinute: this.solvesPerMinute(),
    };
  }

  stop() {
    this.closed = true;
    this.stopWatchdog();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.socket?.close();
    this.socket = null;
  }
}
