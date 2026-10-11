import { BarChart, GaugeChart, LineChart, PieChart } from "echarts/charts";
import {
  GraphicComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
} from "echarts/components";
import { init, registerTheme, use, type EChartsCoreOption, type EChartsType } from "echarts/core";
import { LabelLayout } from "echarts/features";
import { CanvasRenderer } from "echarts/renderers";
import { createEffect, onCleanup, onMount, type JSX } from "solid-js";

use([
  LineChart,
  BarChart,
  PieChart,
  GaugeChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkLineComponent,
  GraphicComponent,
  LabelLayout,
  CanvasRenderer,
]);

/**
 * 大屏专用的 ECharts 主题。
 *
 * 与页面 CSS 令牌保持同源：同一条青色轴、同一档分隔线、同一套语义色顺序，
 * 这样图表和周围的面板看起来是同一台仪表，而不是嵌进来的第三方组件。
 */
const BOARD_THEME = {
  color: ["#4d9fff", "#ffc93c", "#8b8cff", "#2fd39c", "#ff4d4f", "#35d0e8", "#f472b6", "#ff8a3d"],
  backgroundColor: "transparent",
  textStyle: { fontFamily: "Reverier Mono, ui-monospace, monospace" },
  title: {
    textStyle: { color: "#eaf2ff", fontSize: 13 },
    subtextStyle: { color: "#6d8dbd", fontSize: 11 },
  },
  grid: { borderColor: "#24529f" },
  categoryAxis: {
    axisLine: { show: true, lineStyle: { color: "#24529f" } },
    axisTick: { show: false },
    axisLabel: { color: "#a6c3e8", fontSize: 11 },
    splitLine: { show: false },
  },
  valueAxis: {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: "#a6c3e8", fontSize: 11 },
    splitLine: { show: true, lineStyle: { color: "#16357a", type: "dashed" } },
  },
  timeAxis: {
    axisLine: { show: true, lineStyle: { color: "#24529f" } },
    axisTick: { show: false },
    axisLabel: { color: "#a6c3e8", fontSize: 11 },
    splitLine: { show: false },
  },
  legend: { textStyle: { color: "#a6c3e8", fontSize: 11 } },
  tooltip: {
    backgroundColor: "rgba(6, 24, 43, 0.94)",
    borderColor: "#24529f",
    borderWidth: 1,
    textStyle: { color: "#eaf2ff", fontSize: 12, fontFamily: "Reverier Mono, monospace" },
    axisPointer: { lineStyle: { color: "#4d9fff" }, crossStyle: { color: "#4d9fff" } },
  },
  line: { itemStyle: { borderWidth: 1 }, lineStyle: { width: 2 }, symbol: "none", smooth: false },
  bar: { itemStyle: { barBorderWidth: 0 } },
  pie: { itemStyle: { borderWidth: 2, borderColor: "#070b2e" } },
};

registerTheme("board", BOARD_THEME);

type EChartProps = {
  option: EChartsCoreOption;
  class?: string;
  style?: JSX.CSSProperties;
};

export default function EChart(props: EChartProps) {
  let element!: HTMLDivElement;
  let chart: EChartsType | undefined;
  /** 上一次的系列名集合，用来判断这次该整体重建还是合并更新。 */
  let lastSeriesKey: string | null = null;

  onMount(() => {
    chart = init(element, "board", { renderer: "canvas" });
    chart.setOption(props.option, { notMerge: true });

    // 舞台整体缩放时容器尺寸不变，但面板比例变化仍需重算，交给 ResizeObserver。
    const observer = new ResizeObserver(() => chart?.resize());
    observer.observe(element);

    onCleanup(() => {
      observer.disconnect();
      chart?.dispose();
      chart = undefined;
    });
  });

  createEffect(() => {
    const option = props.option;
    if (!chart) return;

    // 系列名变了必须整体重建（notMerge）：队伍集合会随比赛推进变化，
    // 合并旧系列会残留幽灵曲线。
    //
    // 系列没变时改为合并更新。这一点对「得分趋势」很关键：它按 rAF 逐帧拉伸时间轴，
    // 每帧都重建整张图是纯浪费；合并之后每帧只更新数据与坐标轴，代价低一个量级。
    const seriesKey = Array.isArray(option.series)
      ? option.series.map((series) => String((series as { name?: unknown })?.name ?? "")).join("|")
      : "";
    const notMerge = seriesKey !== lastSeriesKey;
    lastSeriesKey = seriesKey;

    chart.setOption(option, { notMerge, lazyUpdate: true });
  });

  return <div ref={element} class={props.class} style={props.style} />;
}
