import { EventEmitter } from "node:events";
import { config as defaultConfig } from "./config.mjs";
import { EventHub } from "./events.mjs";
import { countSolvedChallenges, deriveSolveEvents, deriveSubmissionEvents } from "./history.mjs";
import { collectClusterMetrics } from "./metrics.mjs";
import { MockEventFeed, MOCK_CHALLENGES, mockGame, mockMetrics, mockScoreboard, mockStatistics } from "./mock.mjs";
import { createPrometheusClient } from "./prometheus.mjs";
import { Ret2ShellClient, buildScoreboard } from "./ret2shell.mjs";

/** 快照里给每支队伍保留的历史点数：足够画趋势，又不会让推送体量失控。 */
const HISTORY_KEEP = 40;

/**
 * 大屏的唯一数据源。
 *
 * 它把三类数据汇聚成一份快照，并主动推给所有已连接的大屏浏览器：
 *   - ret2shell：比赛详情 + 记分牌 + 实时事件（WebSocket）
 *   - Prometheus/Grafana：节点、Pod、流量、可用性
 *
 * 前端因此不需要轮询，也不需要持有任何平台令牌——令牌只存在于这个进程里。
 */
export class BoardState extends EventEmitter {
  constructor(config = defaultConfig) {
    super();
    this.config = config;
    this.clients = new Set();

    this.prometheus = createPrometheusClient(config.prometheus);
    this.ret2shell = new Ret2ShellClient(config.ret2shell);

    this.metrics = null;
    this.metricsError = null;
    this.metricsUpdatedAt = null;

    this.game = null;
    this.scoreboard = null;
    this.scoreboardError = null;
    this.scoreboardUpdatedAt = null;

    this.challenges = [];
    this.statistics = null;
    /** institute_id → 名称，用于补齐 team::Model 缺失的单位名。 */
    this.institutes = new Map();
    /** 题目清单与单位清单变化极慢，不必跟着 20s 的记分牌节奏反复拉取。 */
    this.slowDataFetchedAt = 0;

    this.timers = [];
    this.polling = { metrics: false, scoreboard: false, slow: false, submissions: false };

    /** 是否已经做过一次历史回填。首次回填随快照下发，不逐条广播，避免一开屏就爆闪。 */
    this.backfillDone = false;
    /** 最近一次**真实**推送的时间与条数：前端据此区分「实时推送」与「提交日志」。 */
    this.lastLiveEventAt = 0;
    this.liveEventCount = 0;

    /**
     * 提交记录来源的水位线。`submission.id` 自增，用它做增量抓取：
     * 一旦某页出现已见过的 id 就说明追上了上次的进度。
     */
    this.lastSubmissionId = 0;
    /** null = 尚未探测；true = 可用（权威来源）；false = 不可用，退回记分牌历史。 */
    this.submissionSource = null;
    this.submissionError = null;

    // 模拟模式下用合成事件流替换真实的平台连接，其余流程完全一致。
    this.hub = config.mock ? new MockEventFeed() : new EventHub(config);
  }

  async start() {
    if (this.config.mock) {
      this.game = mockGame();
    } else {
      await this.refreshSlowData();
      await this.refreshScoreboard();
      await this.refreshEventHistory();
    }

    this.hub.on("event", (event) => {
      this.lastLiveEventAt = Date.now();
      this.liveEventCount += 1;
      this.broadcast({ type: "event", payload: event });
    });
    this.hub.on("status", () => {
      this.broadcast({ type: "status", payload: this.describeStatus() });
    });
    this.hub.start();

    // 模拟模式：直接把生成器挂到同一套刷新节奏上。
    if (this.config.mock) {
      this.metrics = mockMetrics(this.config);
      this.metricsUpdatedAt = Date.now();
      this.scoreboard = mockScoreboard();
      this.scoreboardUpdatedAt = Date.now();
      this.challenges = MOCK_CHALLENGES;
      this.statistics = mockStatistics();
    } else {
      await this.refreshMetrics();
      const metricsTimer = setInterval(() => this.refreshMetrics(), this.config.metricsIntervalMs);
      metricsTimer.unref?.();
      this.timers.push(metricsTimer);
    }

    const scoreboardTimer = setInterval(() => {
      if (this.config.mock) {
        this.scoreboard = mockScoreboard();
        this.scoreboardUpdatedAt = Date.now();
        this.broadcast({ type: "scoreboard", payload: this.scoreboardView() });
        return;
      }
      this.refreshScoreboard();
      // 提交日志跟着记分牌一起刷新：正常情况下只是增量抓一页。
      this.refreshEventHistory();
    }, this.config.scoreboardIntervalMs);
    scoreboardTimer.unref?.();
    this.timers.push(scoreboardTimer);

    // 心跳让前端能区分「没有新事件」和「后端已经死了」，
    // 同时捎带最近一次真实推送的时间——这个值会随时间变化，不能只靠首屏快照。
    const heartbeatTimer = setInterval(() => {
      this.broadcast({
        type: "heartbeat",
        payload: {
          at: Date.now(),
          lastLiveEventAt: this.lastLiveEventAt || null,
        },
      });
    }, 15000);
    heartbeatTimer.unref?.();
    this.timers.push(heartbeatTimer);
  }

  async stop() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.hub.stop?.();
    for (const client of this.clients) {
      try {
        client.close();
      } catch {
        // 关闭失败不影响退出流程。
      }
    }
    this.clients.clear();
  }

  async refreshMetrics() {
    if (this.polling.metrics) return;
    if (!this.config.prometheus.enabled) {
      this.metricsError = "未配置 Prometheus 数据源";
      return;
    }
    this.polling.metrics = true;
    try {
      const snapshot = await collectClusterMetrics(this.prometheus, this.config);
      this.metrics = snapshot;
      this.metricsUpdatedAt = Date.now();
      this.metricsError = snapshot.ok ? null : `${snapshot.errors.length} 个指标查询失败`;
      this.broadcast({ type: "metrics", payload: snapshot });
    } catch (error) {
      this.metricsError = String(error?.message ?? error);
    } finally {
      this.polling.metrics = false;
    }
  }

  async refreshScoreboard() {
    if (this.polling.scoreboard) return;
    this.polling.scoreboard = true;
    try {
      const [game, board] = await Promise.all([
        this.ret2shell.getGame().catch(() => null),
        this.ret2shell.getScoreboard({ pageSize: 50 }),
      ]);
      if (game) this.game = game;
      this.scoreboard = { ...board, teams: buildScoreboard(board.teams) };
      this.applyInstituteNames();
      this.scoreboardUpdatedAt = Date.now();
      this.scoreboardError = null;
      this.broadcast({ type: "scoreboard", payload: this.scoreboardView() });

      // 统计接口需要比赛管理员，取不到属正常，不影响其余面板。
      this.ret2shell
        .getStatistics()
        .then((statistics) => {
          this.statistics = statistics;
        })
        .catch(() => {
          this.statistics = null;
        });

      // 题目清单与单位清单变化很慢，按 10 分钟节流，避免给平台添无谓的负载。
      if (Date.now() - this.slowDataFetchedAt > 10 * 60 * 1000) {
        this.refreshSlowData();
      }
    } catch (error) {
      this.scoreboardError = String(error?.message ?? error);
    } finally {
      this.polling.scoreboard = false;
    }
  }

  /**
   * 拉取变化缓慢的辅助数据：题目清单与单位清单。
   * 两者都需要额外权限，取不到时静默保留上一轮结果（或空），其余面板不受影响。
   */
  async refreshSlowData() {
    if (this.polling.slow) return;
    this.polling.slow = true;
    this.slowDataFetchedAt = Date.now();
    try {
      const [institutes, challenges] = await Promise.allSettled([
        this.ret2shell.getInstitutes(),
        this.ret2shell.getChallenges(),
      ]);

      if (institutes.status === "fulfilled" && institutes.value.size > 0) {
        this.institutes = institutes.value;
        this.applyInstituteNames();
      }
      if (challenges.status === "fulfilled" && challenges.value.length > 0) {
        this.challenges = challenges.value;
      }
    } finally {
      this.polling.slow = false;
    }
  }

  /**
   * 题目名册：以接口返回的清单为底，再用事件流与记分牌历史补齐。
   *
   * 这样即使题目清单接口不可用，只要比赛在跑，大屏也能逐步认识每一道题——
   * 从事件里拿到题名与分类，从历史里拿到还没出现过的题号。
   */
  challengeRoster() {
    const heat = this.hub.challengeHeat?.() ?? {};
    const roster = new Map();

    for (const challenge of this.challenges) {
      roster.set(challenge.id, { score: 0, hidden: false, ...challenge });
    }

    for (const event of this.hub.recent?.(200) ?? []) {
      const challenge = event.challenge;
      if (!challenge || challenge.id === undefined || challenge.id === null) continue;
      if (!roster.has(challenge.id)) roster.set(challenge.id, { score: 0, hidden: false, ...challenge });
    }

    for (const team of this.scoreboard?.teams ?? []) {
      for (const entry of team.history) {
        if (entry.challengeId === null || entry.challengeId === undefined) continue;
        if (!roster.has(entry.challengeId)) {
          roster.set(entry.challengeId, {
            id: entry.challengeId,
            name: `题目 #${entry.challengeId}`,
            category: "未分类",
            score: 0,
            hidden: false,
          });
        }
      }
    }

    return [...roster.values()]
      .map((challenge) => ({ ...challenge, solves: heat[challenge.id] ?? 0 }))
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  }

  /**
   * 刷新事件历史。
   *
   * 优先用提交日志——它就是后台「提交日志」的同一份数据，连**错误提交**都在里面；
   * 只有在没有管理员权限、读不到提交日志时，才退回记分牌历史。
   */
  async refreshEventHistory() {
    await this.refreshSubmissions();
    if (this.submissionSource === false) this.ingestDerivedEvents();
  }

  /**
   * 增量抓取提交记录。
   *
   * 首轮会一直翻页把近期历史拉齐（受 submissionPages 限制），之后每次通常只需一页——
   * 因为一旦某页出现已见过的 id，就说明已经追上上次的进度了。
   */
  async refreshSubmissions() {
    if (this.polling.submissions) return;
    this.polling.submissions = true;

    try {
      const batch = await this.ret2shell.getSubmissionsAfter({
        afterId: this.lastSubmissionId,
        maxPages: this.config.ret2shell.submissionPages,
      });

      this.submissionSource = true;
      this.submissionError = null;
      if (batch.length === 0) return;

      const events = deriveSubmissionEvents(batch, this.challenges, {
        // 增量批次只含新提交，因此不设时间下限，靠 id 水位线保证不重复。
        since: 0,
        limit: 4000,
      });

      for (const item of batch) {
        if (item.id !== null && item.id > this.lastSubmissionId) this.lastSubmissionId = item.id;
      }

      this.ingestEvents(events);
    } catch (error) {
      // 权限不足或接口不可用 → 退回记分牌历史，其余面板不受影响。
      this.submissionSource = false;
      this.submissionError = String(error?.message ?? error);
    } finally {
      this.polling.submissions = false;
    }
  }

  /**
   * 把一批已还原的事件写入账本。
   *
   * 首次入库只记不播（随快照一次性下发，避免一开屏炸开几十个冲击波）；
   * 之后只广播真正新增的——那就是刚刚发生的真实提交。
   */
  ingestEvents(events) {
    // 账本用 unshift 插入，因此按时间升序录入，最新的一条才会停在数组最前。
    const fresh = [];
    for (const event of [...events].reverse()) {
      if (this.hub.record(event)) fresh.push(event);
    }

    if (this.backfillDone) {
      for (const event of fresh) this.broadcast({ type: "event", payload: event });
    }

    this.backfillDone = true;
  }

  /**
   * 退化路径：用记分牌历史回填解题事件。
   *
   * 记分牌只记录"得分"那一刻，因此拿不到错误提交；只有在提交日志不可用时才走这里。
   */
  ingestDerivedEvents() {
    if (!this.scoreboard) return;

    const since = Date.now() - this.config.ret2shell.historyHours * 3600 * 1000;
    const derived = deriveSolveEvents(this.scoreboard.teams, this.challenges, { since });
    this.ingestEvents(derived);
  }

  /**
   * 把 institute_id 映射成单位名。
   *
   * team::Model 只带 institute_id（institute_name 是 ExModel 的字段），
   * 所以排行榜上的「单位」必须靠这张表补上。
   */
  applyInstituteNames() {
    if (!this.scoreboard || this.institutes.size === 0) return;
    for (const team of this.scoreboard.teams) {
      if (!team.institute && team.instituteId !== null && team.instituteId !== undefined) {
        team.institute = this.institutes.get(team.instituteId) ?? null;
      }
    }
  }

  /** 计分牌视图：裁掉过长的历史，只保留画趋势需要的尾部。 */
  scoreboardView() {    if (!this.scoreboard) return null;
    return {
      total: this.scoreboard.total,
      updatedAt: this.scoreboardUpdatedAt,
      teams: this.scoreboard.teams.map((team) => ({
        ...team,
        history: team.history.slice(-HISTORY_KEEP),
      })),
    };
  }

  describeStatus() {
    const eventStatus = this.hub.describeStatus?.() ?? { status: "unknown" };
    return {
      ret2shell: { ...eventStatus, error: this.scoreboardError },
      prometheus: {
        enabled: this.config.prometheus.enabled,
        viaGrafana: this.config.prometheus.viaGrafana,
        updatedAt: this.metricsUpdatedAt,
        error: this.metricsError,
      },
      mock: this.config.mock,
      at: Date.now(),
    };
  }

  /** 首屏快照：新连接建立时一次性下发，避免大屏出现多段式加载。 */
  getSnapshot() {
    return {
      generatedAt: Date.now(),
      board: this.config.board,
      mock: this.config.mock,
      // 给大屏上的二维码 / 跳转按钮用，方便领导或运维直接进平台和 Grafana。
      links: {
        ret2shell: this.config.ret2shell.baseUrl,
        grafana: this.config.grafana.url || null,
        prometheusDirect: Boolean(this.config.prometheus.url && !this.config.prometheus.viaGrafana),
      },
      status: this.describeStatus(),
      game: this.game,
      challenges: this.challengeRoster(),
      scoreboard: this.scoreboardView(),
      statistics: this.statistics,
      metrics: this.metrics,
      events: this.hub.recent?.(80) ?? [],
      eventStats: {
        totalSolves: this.hub.totalSolves ?? 0,
        solvesPerMinute: this.hub.solvesPerMinute?.() ?? 0,
        challengeHeat: this.hub.challengeHeat?.() ?? {},
        /** 已攻克的题目数：优先取平台统计（覆盖全部队伍），退化为看板自己观察到的。 */
        solvedChallenges: countSolvedChallenges(this.statistics, this.challenges, this.hub.challengeHeat?.() ?? {}),
        /** 平台统计的全场总解题数，覆盖全部 647 支队伍，比本地观察到的更权威。 */
        platformTotalSolves: this.statistics?.total_solves ?? null,
        platformTotalTeams: this.statistics?.total_teams ?? null,
        platformTotalSubmissions: this.statistics?.total_submissions ?? null,
        liveEvents: this.liveEventCount,
        lastLiveEventAt: this.lastLiveEventAt || null,
        historyHours: this.config.ret2shell.historyHours,
        /** 账本里最旧一条的时间，用来如实描述「这一屏覆盖了多长时间」。 */
        oldestEventAt: this.hub.oldestAt?.() ?? null,
        /** 账本当前条数：事件流面板用它说明自己载入了多少条。 */
        eventCount: this.hub.size?.() ?? 0,
        /**
         * 窗口内的解题节奏（次/小时）。
         *
         * 用"仍在账本里的解题数 ÷ 实际覆盖时长"，而不是"累计解题数 ÷ 配置窗口"——
         * 后者里的累计值只增不减，会算出一条虚高的曲线。
         */
        windowSolvesPerHour: (() => {
          const solves = this.hub.solveCountInHistory?.() ?? 0;
          const oldest = this.hub.oldestAt?.() ?? null;
          if (!oldest || solves === 0) return 0;
          const hours = Math.max(1 / 60, (Date.now() - oldest) / 3600000);
          return Math.round((solves / hours) * 10) / 10;
        })(),
        /** 历史来源：submission = 提交日志（权威）；scoreboard = 记分牌历史（退化）。 */
        historySource: this.submissionSource === false ? "scoreboard" : "submission",
        historyError: this.submissionError,
      },
    };
  }

  addClient(client) {
    this.clients.add(client);
    client.on("close", () => this.clients.delete(client));
    client.on("error", () => this.clients.delete(client));
  }

  broadcast(message) {
    if (this.clients.size === 0) return;
    const data = JSON.stringify(message);
    for (const client of this.clients) {
      // 1 === WebSocket.OPEN：避免为了常量再引入一次依赖。
      if (client.readyState === 1) {
        try {
          client.send(data);
        } catch {
          this.clients.delete(client);
        }
      }
    }
  }
}
