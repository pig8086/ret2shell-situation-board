import { Show } from "solid-js";
import { board } from "../lib/store";
import { formatClock, formatDuration } from "../lib/format";

type TopBarProps = { now: number };

function StatusLight(props: { label: string; ok: boolean; detail?: string; color?: string }) {
  const color = () => props.color ?? (props.ok ? "#2fd39c" : "#ff4d4f");
  return (
    <div class="flex items-center gap-2">
      <span class="live-dot" style={{ background: color(), color: color() }} />
      <div class="leading-none">
        <div class="text-[12px] tracking-[0.16em] text-hud-ink">{props.label}</div>
        <Show when={props.detail}>
          <div class="mt-[3px] text-[10px] tracking-[0.08em] text-hud-dim">{props.detail}</div>
        </Show>
      </div>
    </div>
  );
}

/** 顶部信息带：赛事身份、比赛时钟、三条数据源健康状态。 */
export default function TopBar(props: TopBarProps) {
  const game = () => board.game;

  /** 比赛时钟：赛前倒数、赛中剩余、赛后已结束，三种语义共用一个位置。 */
  const phase = () => {
    const current = game();
    if (!current?.startAt || !current?.endAt) return { label: "比赛状态", value: "--:--:--", color: "#a6c3e8" };
    const now = props.now;

    if (now < current.startAt) {
      return { label: "距开始", value: formatDuration(current.startAt - now), color: "#ffc93c" };
    }
    if (now < current.endAt) {
      return { label: "剩余时间", value: formatDuration(current.endAt - now), color: "#4d9fff" };
    }
    return { label: "比赛已结束", value: formatDuration(now - current.endAt), color: "#a6c3e8" };
  };

  const streamOk = () => board.status?.ret2shell.connected !== false;
  const metricsOk = () => Boolean(board.metrics) && !board.status?.prometheus.error;
  const connectionOk = () => board.connection === "online";

  return (
    <header class="relative z-10 flex h-[88px] flex-none items-center gap-6 px-7">
      {/* 赛事标识 */}
      <div class="flex min-w-0 items-center gap-4">
        <svg viewBox="0 0 48 48" class="h-[46px] w-[46px] flex-none" aria-hidden="true">
          <defs>
            <linearGradient id="emblem" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#4d9fff" />
              <stop offset="100%" stop-color="#8b8cff" />
            </linearGradient>
          </defs>
          <path
            d="M24 3 42 12v13c0 10-7.4 17.6-18 20C13.4 42.6 6 35 6 25V12L24 3Z"
            fill="none"
            stroke="url(#emblem)"
            stroke-width="1.6"
            opacity="0.95"
          />
          <path d="M24 14 33 19v7c0 5.2-3.8 9.2-9 10.6-5.2-1.4-9-5.4-9-10.6v-7l9-5Z" fill="url(#emblem)" opacity="0.22" />
          <path d="M18.5 24.5 22.5 28.5 30 20.5" fill="none" stroke="#eaf2ff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>

        <div class="min-w-0">
          <h1 class="truncate text-[26px] font-bold leading-tight tracking-[0.1em] text-hud-ink glow-primary">
            {board.board.title}
          </h1>
          <p class="truncate text-[12px] tracking-[0.3em] text-hud-mute">
            {board.board.subtitle}
            <Show when={game()?.name}>
              <span class="ml-3 text-hud-dim">/ {game()?.name}</span>
            </Show>
          </p>
        </div>
      </div>

      {/* 中央时钟 */}
      <div class="ml-auto flex items-center gap-8">
        <div class="text-right">
          <div class="hud-label">当前时间</div>
          <div class="text-[30px] font-bold leading-none tracking-[0.06em] text-hud-ink">
            {formatClock(props.now)}
          </div>
        </div>

        <div class="h-[46px] w-px bg-hud-line" />

        <div class="text-right">
          <div class="hud-label">{phase().label}</div>
          <div class="text-[30px] font-bold leading-none tracking-[0.06em]" style={{ color: phase().color }}>
            {phase().value}
          </div>
        </div>

        <div class="h-[46px] w-px bg-hud-line" />

        <div class="flex items-center gap-6">
          <StatusLight
            label="事件推送"
            ok={streamOk()}
            color={streamOk() ? "#2fd39c" : "#ff4d4f"}
            detail={streamOk() ? `${board.eventStats.totalSolves} 次解题` : (board.status?.ret2shell.status ?? "未连接")}
          />
          <StatusLight
            label="集群指标"
            ok={metricsOk()}
            color={metricsOk() ? "#4d9fff" : "#ffc93c"}
            detail={metricsOk() ? `节点 ${board.metrics?.cluster?.count ?? 0} 台` : (board.status?.prometheus.error ?? "等待数据")}
          />
          <StatusLight
            label="看板链路"
            ok={connectionOk()}
            color={connectionOk() ? "#8b8cff" : "#ff4d4f"}
            detail={connectionOk() ? "实时推送中" : "重连中"}
          />
        </div>
      </div>
    </header>
  );
}
