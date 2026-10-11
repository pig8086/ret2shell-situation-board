/** 与 BFF 快照一一对应的类型定义。字段名与 server/ 下产出的结构保持一致。 */

export type Severity = "info" | "success" | "warning" | "danger";

export type EventTeam = { id: number | null; name: string };
export type EventUser = { id: number | null; name: string };
export type EventChallenge = { id: number | null; name: string; category: string };

export type BoardEvent = {
  id: string;
  ts: number;
  kind: string;
  severity: Severity;
  message: string;
  team?: EventTeam | null;
  user?: EventUser | null;
  challenge?: EventChallenge | null;
  blood?: number | null;
  reason?: string | null;
};

export type TeamScorePoint = {
  score: number;
  at: number;
  challengeId: number | null;
  blood: number | null;
};

export type ScoreboardTeam = {
  id: number | null;
  name: string;
  score: number;
  state: string;
  /** team::Model 只带 institute_id，名称为服务端映射后的结果。 */
  instituteId: number | null;
  institute: string | null;
  tag: string | null;
  lastActiveAt: number | null;
  solves: number;
  history: TeamScorePoint[];
  rank: number;
  lastScoreAt: number | null;
};

export type Challenge = {
  id: number;
  name: string;
  category: string;
  score: number;
  hidden: boolean;
  solves: number;
};

export type Game = {
  id: number;
  name: string;
  brief: string;
  startAt: number | null;
  endAt: number | null;
  frozen: boolean;
  offline: boolean;
  hidden: boolean;
  teamSize: number;
  logo: string | null;
};

export type NodeMetrics = {
  instance: string;
  cpu: number | null;
  mem: number | null;
  disk: number | null;
  load1: number | null;
};

export type ClusterMetrics = {
  cpu: number | null;
  mem: number | null;
  disk: number | null;
  load1: number | null;
  count: number;
};

export type PodRestart = { namespace: string; pod: string; restarts: number };

export type PodMetrics = {
  running: number | null;
  pending: number | null;
  failed: number | null;
  succeeded: number | null;
  total: number;
  restarts: number | null;
  top: PodRestart[];
};

export type NetworkMetrics = {
  rx: number | null;
  tx: number | null;
  tcpConns: number | null;
};

export type AvailabilityTarget = { job: string; instance: string; up: boolean };

export type AvailabilityMetrics = {
  up: number | null;
  down: number | null;
  firing: number | null;
  targets: AvailabilityTarget[];
};

/** 靶机命名空间里的单个 Pod（逐行展示 CPU / 内存 / 上下行带宽）。 */
export type ChallengePod = {
  pod: string;
  /** 核心数（rate 窗口内的平均占用）。 */
  cpu: number | null;
  /** 工作集内存，字节。 */
  mem: number | null;
  /** 下行（进入容器的）字节率，字节/秒。null = 该 Pod 没有网络序列。 */
  rxBps: number | null;
  /** 上行（容器发出的）字节率，字节/秒。 */
  txBps: number | null;
  /** null = 该 Pod 没有相位指标。 */
  running: boolean | null;
};

export type ChallengePodsSnapshot = {
  count: number;
  running: number;
  cpuTotal: number | null;
  memTotal: number | null;
  rxBpsTotal: number | null;
  txBpsTotal: number | null;
  pods: ChallengePod[];
};

export type TrendPoint = {
  t: number;
  cpu?: number;
  mem?: number;
  rx?: number;
  tx?: number;
};

export type MetricsSnapshot = {
  generatedAt: number;
  ok: boolean;
  errors: { query: string; message: string }[];
  cluster: ClusterMetrics | null;
  nodes: NodeMetrics[];
  pods: PodMetrics;
  challengePods: ChallengePodsSnapshot;
  network: NetworkMetrics;
  availability: AvailabilityMetrics;
  trend: TrendPoint[];
};

export type BoardStatus = {
  ret2shell: {
    status: string;
    connected: boolean;
    connectedAt: number | null;
    lastActivityAt: number | null;
    lastError: string | null;
    reconnectAttempts: number;
    totalSolves: number;
    solvesPerMinute: number;
    error?: string | null;
  };
  prometheus: {
    enabled: boolean;
    viaGrafana: boolean;
    updatedAt: number | null;
    error: string | null;
  };
  mock: boolean;
  at: number;
};

export type EventStats = {
  totalSolves: number;
  solvesPerMinute: number;
  challengeHeat: Record<string, number>;
  /** 已攻克的题目数：来自平台统计（覆盖全部队伍）。 */
  solvedChallenges: number;
  /** 平台统计的全场总解题数，比本地观察到的更权威。 */
  platformTotalSolves: number | null;
  platformTotalTeams: number | null;
  platformTotalSubmissions: number | null;
  /** 真实推送收到的事件条数，以及最近一次的时间。 */
  liveEvents: number;
  lastLiveEventAt: number | null;
  /** 历史回填的时间窗（小时）。 */
  historyHours: number;
  /** 账本里最旧一条的时间，用来如实描述这一屏覆盖了多长时间。 */
  oldestEventAt: number | null;
  /** 账本当前条数。 */
  eventCount: number;
  /** 当前窗口内的解题节奏（次/小时），由服务端按实际覆盖时长算出。 */
  windowSolvesPerHour: number;
  /** 历史来源：submission = 提交日志（权威，含错误提交）；scoreboard = 记分牌历史（退化）。 */
  historySource: string;
  historyError: string | null;
};

export type Snapshot = {
  generatedAt: number;
  board: { title: string; subtitle: string; footer: string };
  mock: boolean;
  links: { ret2shell: string; grafana: string | null; prometheusDirect: boolean };
  status: BoardStatus;
  game: Game | null;
  challenges: Challenge[];
  scoreboard: { total: number; updatedAt: number; teams: ScoreboardTeam[] } | null;
  statistics: {
    total_players: number;
    total_teams: number;
    total_passed_teams: number;
    total_submissions: number;
    total_solves: number;
    /** challenge_id → 提交数 / 解题数（键是字符串形式的 id）。覆盖全部队伍。 */
    challenge_submissions?: Record<string, number>;
    challenge_solves?: Record<string, number>;
  } | null;
  metrics: MetricsSnapshot | null;
  events: BoardEvent[];
  eventStats: EventStats;
};

export type StreamMessage =
  | { type: "snapshot"; payload: Snapshot }
  | { type: "event"; payload: BoardEvent }
  | { type: "metrics"; payload: MetricsSnapshot }
  | { type: "scoreboard"; payload: NonNullable<Snapshot["scoreboard"]> }
  | { type: "status"; payload: BoardStatus }
  | { type: "heartbeat"; payload: { at: number; lastLiveEventAt?: number | null } }
  | { type: "pong"; payload: { at: number } };
