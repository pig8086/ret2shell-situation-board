import { For, Show, createEffect, createMemo, onCleanup, onMount } from "solid-js";
import Panel from "../components/Panel";
import { attachAutoScroll, type AutoScrollHandle } from "../lib/autoscroll";
import { formatSpan, formatStamp } from "../lib/format";
import { board } from "../lib/store";
import { SEVERITY_COLOR, kindLabel } from "../lib/theme";

/** 最近一次真实推送在多久之内，才敢把状态标成「实时」。 */
const LIVE_WINDOW_MS = 5 * 60 * 1000;
/** 单行高度（含边框）。新事件插到最前时用它补偿滚动位置。 */
const ROW_HEIGHT = 33;

/**
 * 解题动态。
 *
 * 数据来自提交日志（后台「提交日志」的同一份数据），因此正确与错误的提交都在里面，
 * 和后台看到的是一致的；实时推送到达时按同一条 id 空间去重，不会重复。
 *
 * 列表自上而下往返滚动：到到底停留片刻，再自下而上滚回顶部。
 */
export default function EventFeedPanel(props: { now: number }) {
  let list!: HTMLDivElement;
  let scroller!: AutoScrollHandle;

  onMount(() => {
    scroller = attachAutoScroll(list, { speed: 18, pauseMs: 2600 });
    onCleanup(() => scroller.detach());
  });

  // 新提交会插到列表最前，把正在阅读的内容整体下推一行。
  // 这里补回同样的位移，让观众正在看的那一条停在原地；已经在顶部时不动，
  // 否则新内容会被自己推出去。
  let lastNewestId: string | null = null;
  createEffect(() => {
    const newest = board.events[0];
    if (!newest || newest.id === lastNewestId) return;
    const isFirst = lastNewestId === null;
    lastNewestId = newest.id;
    if (isFirst || !scroller) return;
    if (scroller.position() > 1) scroller.nudge(ROW_HEIGHT);
  });

  /**
   * 状态角标只描述「这份列表的数据是怎么来的」。
   *
   * 早先还有一个「历史回放」态，由后端按「90 秒内有没有真实推送」判定，经心跳
   * （15 秒一次）下发。真实推送偶发时就会出现：刚刚收到一条实时事件，心跳里带的
   * 却还是上一轮算出的「正在回放」，角标于是在两种状态之间反复横跳。
   * 现在只用「最近一次真实推送距今多久」这一个事实判断，不再有第二种来源。
   */
  const status = createMemo(() => {
    const lastLive = board.eventStats.lastLiveEventAt;
    if (lastLive && props.now - lastLive < LIVE_WINDOW_MS) {
      return { label: "实时推送", color: "#2fd39c", title: "最近 5 分钟内收到过平台实时事件推送" };
    }
    return {
      label: "提交日志",
      color: "#4d9fff",
      title:
        board.eventStats.historySource === "submission"
          ? "平台当前没有实时事件推送，本列表来自提交日志（与后台「提交日志」同一份数据，含错误提交）"
          : "读不到提交日志，本列表由记分牌历史还原",
    };
  });

  /**
   * 副标题说明「这一屏覆盖了什么」。
   *
   * 有实时流量时报每分钟速率；静默时报实际覆盖的时间跨度与条数——
   * 此时「每分钟 0.0 次」虽然属实，却会被读成看板坏了。
   */
  const subtitle = createMemo(() => {
    const stats = board.eventStats;
    const lastLive = stats.lastLiveEventAt;
    if (lastLive && props.now - lastLive < LIVE_WINDOW_MS) {
      return `每分钟 ${stats.solvesPerMinute.toFixed(1)} 次`;
    }
    if (stats.oldestEventAt) {
      return `近 ${formatSpan(props.now - stats.oldestEventAt)} ${stats.eventCount} 条`;
    }
    return `${stats.eventCount} 条`;
  });

  return (
    <Panel
      title="解题动态"
      accent="#2fd39c"
      class="flex-1"
      subtitle={subtitle()}
      actions={
        <span class="flex items-center gap-2 text-[11px]" style={{ color: status().color }} title={status().title}>
          <span class="live-dot" style={{ background: status().color, color: status().color }} />
          {status().label}
        </span>
      }
      bodyClass="min-h-0"
    >
      <div ref={list} class="hud-scroll min-h-0 flex-1 py-1">
        <For each={board.events}>
          {(event) => (
            <article
              class="relative flex gap-3 px-4 py-[7px]"
              style={{ "border-bottom": "1px solid rgba(13, 41, 66, 0.5)" }}
            >
              <span
                class="absolute inset-y-[5px] left-0 w-[3px] rounded-full"
                style={{
                  background: SEVERITY_COLOR[event.severity] ?? "#8cc2ff",
                  "box-shadow": `0 0 8px ${SEVERITY_COLOR[event.severity] ?? "#8cc2ff"}`,
                }}
              />

              <time class="mt-[2px] w-[74px] flex-none text-[11px] tabular-nums text-hud-dim">
                {formatStamp(event.ts, props.now)}
              </time>

              <span
                class="mt-[1px] h-[17px] flex-none rounded-[3px] px-[5px] text-[10px] font-bold leading-[17px] tracking-[0.06em]"
                style={{
                  color: SEVERITY_COLOR[event.severity] ?? "#8cc2ff",
                  background: `${SEVERITY_COLOR[event.severity] ?? "#8cc2ff"}1f`,
                  border: `1px solid ${SEVERITY_COLOR[event.severity] ?? "#8cc2ff"}44`,
                }}
              >
                {kindLabel(event.kind)}
              </span>

              <div class="min-w-0 flex-1">
                {/* 徽标已经说明了事件类型，正文里就不再重复一遍「解题」二字。 */}
                <Show
                  when={event.team?.name}
                  fallback={
                    <p class="truncate text-[12px] leading-snug text-hud-mute" title={event.message}>
                      {event.message}
                    </p>
                  }
                >
                  <p class="truncate text-[13px] leading-snug" title={event.message}>
                    <span class="font-bold text-hud-ink">{event.team?.name}</span>
                    <Show when={event.challenge?.name}>
                      <span class="text-hud-dim"> · </span>
                      <span class="text-hud-mute">{event.challenge?.name}</span>
                    </Show>
                  </p>
                </Show>
              </div>
            </article>
          )}
        </For>

        <Show when={board.events.length === 0}>
          <div class="flex h-full items-center justify-center text-[13px] text-hud-dim">
            暂无事件推送
          </div>
        </Show>
      </div>
    </Panel>
  );
}
