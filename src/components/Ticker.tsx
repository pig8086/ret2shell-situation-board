import { For, Show, createMemo } from "solid-js";
import { formatStamp } from "../lib/format";
import { board } from "../lib/store";
import { SEVERITY_COLOR, kindLabel } from "../lib/theme";

const TICKER_ITEMS = 22;

/**
 * 底部滚动播报。
 *
 * 内容与「解题动态」面板不同：这里只保留最精简的一句话，供远距离扫视。
 * 轨道内容整体复制一份，配合 -50% 的位移动画实现无缝循环。
 */
export default function Ticker(props: { now: number }) {
  /**
   * 内容与「解题动态」面板不同：这里只保留最精简的一句话，供远距离扫视。
   *
   * 讨论（chat）在这里被再挡一道。服务端已经把 chat 整条丢弃，横幅照理收不到；
   * 但这条横幅是整屏曝光面最大的地方，宁可多一层过滤，也不让选手发言有第二次机会
   * 从这里溜上大屏。
   */
  const items = createMemo(() => board.events.filter((event) => event.kind !== "chat").slice(0, TICKER_ITEMS));

  // 条目越多，滚动越慢，保证单条的阅读时间大致恒定。
  const duration = createMemo(() => Math.max(40, items().length * 7));

  return (
    <footer class="relative z-10 flex h-[52px] flex-none items-center gap-4 border-t border-hud-line bg-hud-abyss/80 px-6">
      <div class="flex flex-none items-center gap-2">
        <span class="live-dot" style={{ background: "#ffc93c", color: "#ffc93c" }} />
        <span class="text-[12px] font-bold tracking-[0.22em] text-hud-gold">实时播报</span>
      </div>

      <div class="h-[22px] w-px flex-none bg-hud-line" />

      <div class="ticker-viewport relative min-w-0 flex-1 overflow-hidden">
        <Show
          when={items().length > 0}
          fallback={<span class="text-[14px] leading-[52px] text-hud-dim">等待事件推送…</span>}
        >
          {/* 两份完全相同的内容，位移到 -50% 时正好无缝衔接 */}
          <div class="ticker-track" style={{ "--ticker-duration": `${duration()}s` }}>
            <For each={[0, 1]}>
              {() => (
                <>
                  <For each={items()}>
                    {(event) => (
                      <span class="flex items-center gap-2 text-[14px]">
                        <time class="tabular-nums text-hud-dim">{formatStamp(event.ts, props.now)}</time>
                        <span
                          class="h-[6px] w-[6px] rounded-full"
                          style={{ background: SEVERITY_COLOR[event.severity] ?? "#8cc2ff" }}
                        />
                        <span class="text-hud-mute">{kindLabel(event.kind)}</span>
                        <span class="text-hud-ink">{event.message}</span>
                      </span>
                    )}
                  </For>
                </>
              )}
            </For>
          </div>
        </Show>
      </div>

      <Show when={board.board.footer}>
        <span class="flex-none text-[11px] tracking-[0.1em] text-hud-dim">{board.board.footer}</span>
      </Show>

      <Show when={board.mock}>
        <span class="flex-none rounded-[3px] border border-hud-gold/50 bg-hud-gold/10 px-2 py-[2px] text-[10px] font-bold tracking-[0.14em] text-hud-gold">
          模拟数据
        </span>
      </Show>
    </footer>
  );
}
