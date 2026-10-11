import { createStore } from "solid-js/store";
import { connectStream, fetchSnapshot, type StreamConnection } from "./api";
import type {
  BoardEvent,
  BoardStatus,
  Challenge,
  EventStats,
  Game,
  MetricsSnapshot,
  ScoreboardTeam,
  Snapshot,
  StreamMessage,
} from "./types";

export type ConnectionState = "connecting" | "online" | "offline";

export type BoardStoreState = {
  ready: boolean;
  connection: ConnectionState;
  lastMessageAt: number;
  error: string | null;

  mock: boolean;
  board: { title: string; subtitle: string; footer: string };
  links: { ret2shell: string; grafana: string | null; prometheusDirect: boolean };

  status: BoardStatus | null;
  game: Game | null;
  challenges: Challenge[];

  teams: ScoreboardTeam[];
  scoreboardTotal: number;
  scoreboardUpdatedAt: number;

  metrics: MetricsSnapshot | null;

  events: BoardEvent[];
  eventStats: EventStats;

  statistics: Snapshot["statistics"];
};

/** 前端只保留最近的事件，长时间投屏也不会让内存与 DOM 无限增长。 */
const EVENT_LIMIT = 140;

const initialState: BoardStoreState = {
  ready: false,
  connection: "connecting",
  lastMessageAt: 0,
  error: null,

  mock: false,
  board: { title: "赛事态势大屏", subtitle: "", footer: "" },
  links: { ret2shell: "", grafana: null, prometheusDirect: false },

  status: null,
  game: null,
  challenges: [],

  teams: [],
  scoreboardTotal: 0,
  scoreboardUpdatedAt: 0,

  metrics: null,

  events: [],
  eventStats: {
    totalSolves: 0,
    solvesPerMinute: 0,
    challengeHeat: {},
    solvedChallenges: 0,
    platformTotalSolves: null,
    platformTotalTeams: null,
    platformTotalSubmissions: null,
    liveEvents: 0,
    lastLiveEventAt: null,
    historyHours: 0,
    oldestEventAt: null,
    eventCount: 0,
    windowSolvesPerHour: 0,
    historySource: "submission",
    historyError: null,
  },

  statistics: null,
};

export const [board, setBoard] = createStore<BoardStoreState>(initialState);

let connection: StreamConnection | null = null;

function applySnapshot(snapshot: Snapshot) {
  setBoard({
    ready: true,
    error: null,
    mock: snapshot.mock,
    board: snapshot.board,
    links: snapshot.links,
    status: snapshot.status,
    game: snapshot.game,
    challenges: snapshot.challenges ?? [],
    teams: snapshot.scoreboard?.teams ?? [],
    scoreboardTotal: snapshot.scoreboard?.total ?? 0,
    scoreboardUpdatedAt: snapshot.scoreboard?.updatedAt ?? 0,
    metrics: snapshot.metrics,
    events: (snapshot.events ?? []).slice(0, EVENT_LIMIT),
    eventStats: snapshot.eventStats,
    statistics: snapshot.statistics,
    lastMessageAt: Date.now(),
  });
}

function pushEvent(event: BoardEvent) {
  setBoard("events", (previous) => {
    if (previous.some((item) => item.id === event.id)) return previous;
    return [event, ...previous].slice(0, EVENT_LIMIT);
  });

  // 本地即时更新解题计数与「最近一次真实推送」，不必等下一次快照或心跳——
  // 心跳 15 秒一次，等它回来角标会在「实时」和「提交日志」之间来回跳。
  const at = Date.now();
  setBoard("eventStats", (stats) => ({
    ...stats,
    liveEvents: stats.liveEvents + 1,
    lastLiveEventAt: at,
    totalSolves: event.kind === "solve" ? stats.totalSolves + 1 : stats.totalSolves,
    challengeHeat:
      event.kind === "solve" && event.challenge?.id != null
        ? {
            ...stats.challengeHeat,
            [event.challenge.id]: (stats.challengeHeat[event.challenge.id] ?? 0) + 1,
          }
        : stats.challengeHeat,
  }));
}

function applyMessage(message: StreamMessage) {
  setBoard("lastMessageAt", Date.now());

  switch (message.type) {
    case "snapshot":
      applySnapshot(message.payload);
      break;
    case "event":
      pushEvent(message.payload);
      break;
    case "metrics":
      setBoard("metrics", message.payload);
      break;
    case "scoreboard": {
      setBoard({
        teams: message.payload.teams,
        scoreboardTotal: message.payload.total,
        scoreboardUpdatedAt: message.payload.updatedAt,
      });
      break;
    }
    case "status":
      setBoard("status", message.payload);
      break;
    case "heartbeat":
      // 心跳只是兜底：正常情况下实时事件到达时就已经在本地更新过了。
      if (message.payload.lastLiveEventAt !== undefined) {
        setBoard("eventStats", "lastLiveEventAt", message.payload.lastLiveEventAt ?? null);
      }
      break;
    default:
      // pong 只需要刷新存活时间，上面已经处理。
      break;
  }
}

/** 首屏拉一次快照，随后完全依赖实时通道推送。 */
export async function bootstrap() {
  try {
    const snapshot = await fetchSnapshot();
    applySnapshot(snapshot);
  } catch (error) {
    setBoard("error", String((error as Error)?.message ?? error));
  }

  connection?.close();
  connection = connectStream({
    onMessage: applyMessage,
    onOpen: () => setBoard("connection", "online"),
    onClose: () => setBoard("connection", "offline"),
  });
}

export function shutdown() {
  connection?.close();
  connection = null;
}

export function requestRefresh() {
  connection?.refresh();
}

/** 超过 40s 没有任何消息（心跳 15s 一次）就判定后端已失联。 */
export function markStaleIfNeeded(now: number) {
  if (!board.ready) return;
  if (board.connection === "offline") return;
  if (board.lastMessageAt === 0 || now - board.lastMessageAt > 40000) {
    setBoard("connection", "offline");
  }
}
