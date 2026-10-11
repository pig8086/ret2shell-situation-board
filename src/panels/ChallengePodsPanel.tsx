import { For, Show, createMemo, onCleanup, onMount } from "solid-js";
import Panel from "../components/Panel";
import { attachAutoScroll } from "../lib/autoscroll";
import { formatBps, formatBytes, formatCores } from "../lib/format";
import { board } from "../lib/store";

const EMPTY = {
  count: 0,
  running: 0,
  cpuTotal: null,
  memTotal: null,
  rxBpsTotal: null,
  txBpsTotal: null,
  pods: [],
};

/**
 * 数值列宽度。固定住才能让表头与每一行严格对齐成一张表。
 *
 * 带宽列按最长的形态留位（`124.4 Kbps`），否则比赛忙起来时数字会顶到相邻列上。
 */
const COL_CPU = 48;
const COL_MEM = 62;
const COL_RX = 64;
const COL_TX = 64;

/**
 * 靶机可用性。
 *
 * 逐行列出比赛命名空间里的每个靶机 Pod 及其 CPU / 内存 / 上下行带宽，
 * 做成一张真正的表：表头给出列名，每台靶机一行，数值右对齐成列。
 *
 * 两处刻意的取舍：
 * - **不画进度条。** 每行四组"细条 + 数字"会让一屏之内出现四十多个图形元素，
 *   眼睛反而抓不到异常；右对齐的数字列横向一扫就能比出高低。
 * - **上下行各占一列**，而不是挤在第二行。带宽本来就是两个平行的量，
 *   并排成列才能一眼看出"哪台在上传、哪台在下载"。
 */
export default function ChallengePodsPanel() {
  let list!: HTMLDivElement;

  onMount(() => {
    const scroller = attachAutoScroll(list, { speed: 14, pauseMs: 3200 });
    onCleanup(() => scroller.detach());
  });

  const snapshot = () => board.metrics?.challengePods ?? EMPTY;
  const pods = () => snapshot().pods;

  /**
   * 去掉 `ret2shell-` 前缀再显示。
   *
   * 靶机名形如 `ret2shell-12-230-1791633447`，前缀对每一行都一样、不含信息，
   * 而真正区分彼此的是后面的编号。去掉前缀后整名刚好放得下，不必截断；
   * 完整名字仍留在 title 里。
   */
  const shortName = (pod: string) => (pod.startsWith("ret2shell-") ? pod.slice("ret2shell-".length) : pod);

  const summary = createMemo(() => {
    const current = snapshot();
    return [
      { label: "运行中", value: `${current.running}/${current.count}`, sub: null, color: "#2fd39c" },
      { label: "CPU 合计", value: formatCores(current.cpuTotal), sub: null, color: "#4d9fff" },
      { label: "内存合计", value: formatBytes(current.memTotal), sub: null, color: "#8b8cff" },
      {
        label: "网络合计",
        value: `↓ ${formatBps(current.rxBpsTotal)}`,
        sub: `↑ ${formatBps(current.txBpsTotal)}`,
        color: "#ffc93c",
      },
    ];
  });

  return (
    <Panel
      title="靶机可用性"
      subtitle="比赛容器 · 逐台资源与带宽"
      accent="#2fd39c"
      class="flex-1"
      bodyClass="min-h-0"
    >
      <div class="grid flex-none grid-cols-4 gap-px border-b border-hud-line-soft bg-hud-line-soft/30">
        <For each={summary()}>
          {(item) => (
            <div class="bg-hud-abyss/60 px-1 py-[6px] text-center">
              <div class="hud-label truncate">{item.label}</div>
              <div class="hud-value mt-[2px] text-[14px]" style={{ color: item.color }}>
                {item.value}
              </div>
              <Show when={item.sub}>
                <div class="text-[10px] tabular-nums text-hud-dim">{item.sub}</div>
              </Show>
            </div>
          )}
        </For>
      </div>

      <div class="flex flex-none items-center gap-[6px] border-b border-hud-line-soft px-3 py-[5px]">
        <span class="w-[7px] flex-none" />
        <span class="hud-label min-w-0 flex-1">靶机</span>
        <span class="hud-label flex-none text-right" style={{ width: `${COL_CPU}px` }}>
          CPU
        </span>
        <span class="hud-label flex-none text-right" style={{ width: `${COL_MEM}px` }}>
          内存
        </span>
        <span class="hud-label flex-none text-right" style={{ width: `${COL_RX}px` }}>
          ↓ 下行
        </span>
        <span class="hud-label flex-none text-right" style={{ width: `${COL_TX}px` }}>
          ↑ 上行
        </span>
      </div>

      <div ref={list} class="hud-scroll min-h-0 flex-1">
        <For each={pods()}>
          {(pod) => {
            // 三态：明确运行中 / 明确不在运行 / 未知（通常是正在终止的 Pod，
            // cAdvisor 的序列比 Pod 本身多存活几分钟）。
            const state = () =>
              pod.running === true
                ? { color: "#2fd39c", title: "运行中" }
                : pod.running === false
                  ? { color: "#ff4d4f", title: "未在运行" }
                  : { color: "#ffc93c", title: "状态未知（可能正在终止）" };

            return (
              <div class="flex items-center gap-[6px] border-b border-hud-line-soft/60 px-3 py-[6px] text-[11px] tabular-nums odd:bg-hud-raise/15">
                <span
                  class="h-[7px] w-[7px] flex-none rounded-full"
                  style={{
                    background: state().color,
                    "box-shadow": `0 0 7px ${state().color}`,
                  }}
                  title={state().title}
                />

                <span class="min-w-0 flex-1 truncate text-[12px] text-hud-ink" title={pod.pod}>
                  {shortName(pod.pod)}
                </span>

                <span class="flex-none text-right text-hud-primary-soft" style={{ width: `${COL_CPU}px` }}>
                  {formatCores(pod.cpu)}
                </span>
                <span class="flex-none text-right text-hud-aux" style={{ width: `${COL_MEM}px` }}>
                  {formatBytes(pod.mem)}
                </span>
                <span class="flex-none text-right text-hud-primary-soft" style={{ width: `${COL_RX}px` }}>
                  {formatBps(pod.rxBps)}
                </span>
                <span class="flex-none text-right text-hud-gold" style={{ width: `${COL_TX}px` }}>
                  {formatBps(pod.txBps)}
                </span>
              </div>
            );
          }}
        </For>

        <Show when={pods().length === 0}>
          <div class="flex h-full items-center justify-center px-4 text-center text-[12px] leading-relaxed text-hud-dim">
            {board.status?.prometheus.error ?? "等待容器指标（cAdvisor）…"}
          </div>
        </Show>
      </div>
    </Panel>
  );
}
