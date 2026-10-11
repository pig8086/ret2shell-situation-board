import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import Panel from "../components/Panel";
import { attachAutoScroll } from "../lib/autoscroll";
import { rankMovement, recentGain } from "../lib/derive";
import { formatNumber, truncate } from "../lib/format";
import { board } from "../lib/store";
import { rankColor } from "../lib/theme";

/** 队伍刚刚得分时，行高亮持续多久。 */
const FLASH_MS = 2600;
/**
 * 「近期得分」的统计窗口。
 * 5 分钟在真实比赛中太短——多数队伍两次得分间隔超过它，整列会一直是空的。
 */
const GAIN_WINDOW_MS = 15 * 60 * 1000;
/**
 * 渲染多少行的上限。
 *
 * 记分牌里有 600+ 支队伍，全渲染出来接近 26000px 高：即使按 15px/s 滚动，
 * 单程也要半小时，往返一次一小时——观众永远看不到榜首。这里设一个上限，
 * 让「往返滚动」真的能在一个可接受的时间里走完一轮。
 * 实际渲染行数由副标题如实报出，因此不会把「只拿到前 N 名」说成「一共就这么多」。
 */
const RANKING_ROWS = 60;

/**
 * 积分排名。
 *
 * 信息构成：名次（含升降）/ 队伍名 + 单位 / 近 15 分钟得分 / 总分。
 * 行底有一条按「相对榜首分数」绘制的细条，扫一眼就能看出梯队差距，
 * 而不必逐行读数字比大小。
 */
export default function RankingPanel(props: { now: number }) {
  let list!: HTMLDivElement;

  onMount(() => {
    const scroller = attachAutoScroll(list, { speed: 15, pauseMs: 3200 });
    onCleanup(() => scroller.detach());
  });

  const rows = createMemo(() => board.teams.slice(0, RANKING_ROWS));

  /**
   * 副标题如实说明「榜上现在有多少、全场有多少」。
   *
   * 后端只下发记分牌的前若干页，所以这里用真正渲染出来的行数，而不是配置的上限——
   * 否则会显示成「前 60 / 648」，而屏幕里其实只有 50 支队伍。
   */
  const subtitle = () => {
    const shown = rows().length;
    return shown < board.scoreboardTotal ? `前 ${shown} / ${board.scoreboardTotal} 支队伍` : `${shown} 支队伍`;
  };

  // 分数上涨时闪一下：这是唯一能让人「注意到」比赛正在进行的本地信号。
  const [flashAt, setFlashAt] = createSignal<Record<number, number>>({});
  const [movement, setMovement] = createSignal<Map<number, number>>(new Map());
  const lastScores = new Map<number, number>();
  let lastRanks = new Map<number, number>();

  createEffect(() => {
    const teams = board.teams;
    const updates: Record<number, number> = {};
    let changed = false;

    for (const team of teams) {
      if (team.id === null) continue;
      const previous = lastScores.get(team.id);
      if (previous !== undefined && team.score > previous) {
        updates[team.id] = Date.now();
        changed = true;
      }
      lastScores.set(team.id, team.score);
    }

    if (changed) setFlashAt((current) => ({ ...current, ...updates }));

    // 名次变化只在拿到新一版记分牌时才有意义，因此在这里和分数一起结算。
    const moved = rankMovement(lastRanks, teams);
    if (moved.size > 0) setMovement(moved);

    lastRanks = new Map(
      teams.filter((team) => team.id !== null).map((team) => [team.id as number, team.rank])
    );
  });

  const flashing = (id: number | null) => id !== null && props.now - (flashAt()[id] ?? 0) < FLASH_MS;
  const leaderScore = () => Math.max(1, board.teams[0]?.score ?? 1);

  return (
    <Panel
      title="积分排名"
      subtitle={subtitle()}
      accent="#ffc93c"
      class="flex-1"
      bodyClass="min-h-0"
    >
      <div class="grid grid-cols-[70px_1fr_82px_88px] items-center gap-x-2 border-b border-hud-line-soft px-4 py-2">
        <span class="hud-label">名次</span>
        <span class="hud-label">队伍 / 单位</span>
        <span class="hud-label text-right">近 15 分钟</span>
        <span class="hud-label text-right">总分</span>
      </div>

      <div ref={list} class="hud-scroll min-h-0 flex-1">
        <For each={rows()}>
          {(team) => {
            const gain = () => recentGain(team, GAIN_WINDOW_MS, props.now);
            const ratio = () => Math.max(0.02, Math.min(1, team.score / leaderScore()));
            const color = () => rankColor(team.rank);
            const delta = () => (team.id === null ? 0 : (movement().get(team.id) ?? 0));

            return (
              <div
                class="relative grid grid-cols-[70px_1fr_82px_88px] items-center gap-x-2 px-4 py-[9px] transition-colors duration-500"
                style={{
                  "border-bottom": "1px solid rgba(13, 41, 66, 0.6)",
                  background: flashing(team.id) ? "rgba(47, 211, 156, 0.14)" : "transparent",
                }}
              >
                {/* 相对榜首的分数条 */}
                <div
                  class="pointer-events-none absolute inset-y-0 left-0 opacity-[0.16]"
                  style={{
                    width: `${ratio() * 100}%`,
                    background: `linear-gradient(90deg, ${color()}00, ${color()})`,
                  }}
                />

                <div class="relative flex items-baseline gap-[5px]">
                  <Show when={team.rank <= 3}>
                    <svg viewBox="0 0 12 12" class="h-[12px] w-[12px] flex-none self-center" aria-hidden="true">
                      <path d="M6 1 11 6 6 11 1 6Z" fill={color()} opacity="0.9" />
                    </svg>
                  </Show>
                  <span class="hud-value text-[19px] leading-none" style={{ color: color() }}>
                    {team.rank}
                  </span>

                  {/* 名次升降：只在真的换位时出现，避免整列噪声 */}
                  <Show when={delta() !== 0}>
                    <span
                      class="text-[11px] font-bold leading-none"
                      style={{ color: delta() > 0 ? "#2fd39c" : "#ff4d4f" }}
                      title={delta() > 0 ? `上升 ${delta()} 位` : `下降 ${Math.abs(delta())} 位`}
                    >
                      {delta() > 0 ? "▲" : "▼"}
                      {Math.abs(delta())}
                    </span>
                  </Show>
                </div>

                <div class="relative min-w-0">
                  <div
                    class="truncate text-[15px] font-bold leading-tight transition-colors duration-500"
                    style={{ color: flashing(team.id) ? "#2fd39c" : "#eaf2ff" }}
                    title={team.name}
                  >
                    {truncate(team.name, 16)}
                  </div>
                  <div class="truncate text-[10px] leading-tight tracking-[0.08em] text-hud-dim">
                    {team.institute ?? (team.instituteId !== null ? `单位 #${team.instituteId}` : "—")}
                  </div>
                </div>

                <div class="relative text-right">
                  <Show when={gain() > 0} fallback={<span class="text-[13px] text-hud-dim">—</span>}>
                    <span class="text-[15px] font-bold text-hud-success glow-success">+{gain()}</span>
                  </Show>
                </div>

                <div class="relative text-right">
                  <span class="hud-value text-[18px]" style={{ color: team.rank <= 3 ? color() : "#eaf2ff" }}>
                    {formatNumber(team.score)}
                  </span>
                </div>
              </div>
            );
          }}
        </For>

        <Show when={board.teams.length === 0}>
          <div class="flex h-full items-center justify-center text-[13px] text-hud-dim">
            等待记分牌数据…
          </div>
        </Show>
      </div>
    </Panel>
  );
}
