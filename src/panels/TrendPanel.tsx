import { Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import EChart from "../components/EChart";
import Panel from "../components/Panel";
import { board } from "../lib/store";

const TREND_TEAMS = 8;
/** 横轴跨度超过这个时长就按「月-日」标注，否则同一天的时分会被写成同一串。 */
const DAY_SPAN_MS = 36 * 60 * 60 * 1000;
/**
 * 揭幕动画：整条时间轴从「只有第一天」拉长到「全部赛程」。
 *
 * 用 rAF 逐帧推进而不是定时器逐格跳：60fps 下每一帧的轴宽只差零点几毫秒的刻度，
 * 看上去就是一条连续拉伸的轴，而不是一格一格往外蹦。缓入缓出让起手和收尾都稳。
 */
const GROW_MS = 5200;
/** 拉满之后停留约 3 秒，再从第一天重来一遍。 */
const HOLD_MS = 3000;
/** 初始窗口：整条轴一开始只有第一天这么长。 */
const INITIAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 缓入缓出：起手不突兀、收尾不戛然而止。 */
function easeInOutCubic(value: number): number {
  return value < 0.5 ? 4 * value ** 3 : 1 - (-2 * value + 2) ** 3 / 2;
}

/**
 * 得分趋势。
 *
 * 用阶梯线而不是折线：分数只在解题瞬间跳变，梯形比斜坡更诚实地表达了这一点。
 * 只画前 8 名——再多就变成一团无法辨读的彩色面条，反而丢掉了信息。
 *
 * 曲线会**反复播放「涨上来」的过程**：时间轴从第一天开始，一路拉长到最后一个得分点，
 * 画完停几秒，再从头开始。静态的终局图只能说明"现在谁高"，
 * 而这场比赛真正的信息量在于"分差是什么时候拉开的"——那是动态才看得出来的东西。
 */
export default function TrendPanel() {
  const shown = () => board.teams.slice(0, TREND_TEAMS);

  /** 时间轴拉伸进度：0 = 只到第一天，1 = 拉到最后一个得分点。 */
  const [progress, setProgress] = createSignal(1);

  onMount(() => {
    // 从「已拉满」起步：首屏直接是完整曲线，不至于打开就是一张只有一天的图。
    // 停留几秒后才开始循环播放。
    let frame = 0;
    let phase: "hold" | "grow" = "hold";
    let since = performance.now();
    let holdUntil = since + HOLD_MS;

    const tick = (now: number) => {
      if (phase === "hold") {
        if (now >= holdUntil) {
          phase = "grow";
          since = now;
          setProgress(0);
        }
      } else {
        const ratio = Math.min(1, (now - since) / GROW_MS);
        setProgress(easeInOutCubic(ratio));
        if (ratio >= 1) {
          phase = "hold";
          holdUntil = now + HOLD_MS;
        }
      }
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    onCleanup(() => cancelAnimationFrame(frame));
  });

  /**
   * 全局时间与分数范围。
   *
   * 纵轴按**完整数据**定死并在揭幕过程中保持不动：纵轴如果跟着已揭晓的数据重新缩放，
   * 曲线就会一直贴着满高，看上去反而没有在"长"。
   */
  const range = createMemo(() => {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    let minScore = Number.POSITIVE_INFINITY;
    let maxScore = Number.NEGATIVE_INFINITY;

    for (const team of shown()) {
      for (const point of team.history) {
        if (point.at < min) min = point.at;
        if (point.at > max) max = point.at;
        if (point.score < minScore) minScore = point.score;
        if (point.score > maxScore) maxScore = point.score;
      }
    }

    const ready = Number.isFinite(min) && Number.isFinite(max) && max > min;
    return { min, max, minScore, maxScore, ready };
  });

  /**
   * 当前时间轴的右端。
   *
   * 从「第一天」这么长开始，一路拉到最后一个得分点。赛程不足一天时不做拉伸，
   * 否则轴会从零宽开始——那不是"从第一天开始"，而是一张空图。
   */
  const axisMax = createMemo(() => {
    const current = range();
    if (!current.ready) return undefined;

    const span = current.max - current.min;
    const initial = Math.min(span, INITIAL_WINDOW_MS);
    return current.min + initial + (span - initial) * progress();
  });

  const option = createMemo(() => {
    const teams = shown();
    const current = range();
    const limit = axisMax() ?? Number.POSITIVE_INFINITY;
    const pad = (value: number) => String(value).padStart(2, "0");
    const multiDay = current.ready && current.max - current.min > DAY_SPAN_MS;

    return {
      // 拉伸完全由 rAF 驱动；交给 ECharts 自己做补间会互相打架。
      animation: false,
      grid: { left: 58, right: 18, top: 34, bottom: 24 },
      legend: {
        type: "scroll",
        top: 4,
        left: 8,
        right: 8,
        itemWidth: 14,
        itemHeight: 8,
        itemGap: 12,
        textStyle: { fontSize: 10, color: "#a6c3e8" },
        pageIconColor: "#4d9fff",
        pageIconInactiveColor: "#3f5f9b",
        pageTextStyle: { color: "#a6c3e8", fontSize: 10 },
      },
      tooltip: {
        trigger: "axis",
        confine: true,
        axisPointer: { type: "line" },
        valueFormatter: (value: number) => `${value} 分`,
      },
      xAxis: {
        type: "time",
        // 左端固定，右端随时间拉伸——轴在长，曲线跟着一起长出来。
        min: current.ready ? current.min : undefined,
        max: axisMax(),
        axisLabel: {
          fontSize: 10,
          color: "#a6c3e8",
          hideOverlap: true,
          formatter: (value: number) => {
            const date = new Date(value);
            return multiDay
              ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
              : `${pad(date.getHours())}:${pad(date.getMinutes())}`;
          },
        },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        min: current.ready ? Math.max(0, Math.floor(current.minScore * 0.9)) : undefined,
        max: current.ready ? Math.ceil(current.maxScore * 1.04) : undefined,
        axisLabel: {
          fontSize: 10,
          color: "#a6c3e8",
          formatter: (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value)),
        },
        splitLine: { lineStyle: { color: "#16357a", type: "dashed" } },
      },
      series: teams.map((team, index) => ({
        name: team.name,
        type: "line",
        step: "end",
        showSymbol: false,
        smooth: false,
        // 榜首加重、加光晕，让「谁在领先」在第一眼就成立。
        lineStyle: {
          width: index === 0 ? 2.6 : 1.5,
          shadowColor: index === 0 ? "rgba(255, 201, 60, 0.55)" : "transparent",
          shadowBlur: index === 0 ? 12 : 0,
        },
        emphasis: { focus: "series" },
        data: team.history.filter((point) => point.at <= limit).map((point) => [point.at, point.score]),
      })),
    };
  });

  return (
    <Panel
      title="得分趋势"
      subtitle={`前 ${TREND_TEAMS} 名 · 累计得分 · 循环播放`}
      accent="#8b8cff"
      class="flex-1"
      bodyClass="min-h-0"
    >
      <EChart option={option()} class="min-h-0 flex-1" />

      <Show when={board.teams.length === 0}>
        <div class="pointer-events-none absolute inset-0 flex items-center justify-center text-[13px] text-hud-dim">
          等待记分牌数据…
        </div>
      </Show>
    </Panel>
  );
}
