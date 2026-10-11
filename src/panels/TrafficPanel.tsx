import { For, Show, createMemo } from "solid-js";
import EChart from "../components/EChart";
import Panel from "../components/Panel";
import { formatBps, formatNumber, formatTimeShort } from "../lib/format";
import { board } from "../lib/store";

/**
 * 把坐标轴上限收敛到一个「好看」的量级。
 *
 * 早先的版本固定向上取整到 1 MB/s，于是在只有几十 Kbps 的安静集群上，
 * 曲线会被压成贴着底部的一条直线。这里按量级取整，曲线就能填满图高。
 */
function niceMax(value: number): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return Math.ceil((value * 1.15) / magnitude) * magnitude;
}

/**
 * 网络流量。
 *
 * 上方三个读数给结论（当前入/出带宽、并发连接），下方曲线给过程。
 * 曲线取自 Prometheus 的区间查询，因此切到看板时就已经有完整历史，不必等待累积。
 */
export default function TrafficPanel() {
  const trend = () => board.metrics?.trend ?? [];

  const peak = createMemo(() => {
    let max = 0;
    for (const point of trend()) {
      max = Math.max(max, point.rx ?? 0, point.tx ?? 0);
    }
    return max;
  });

  const option = createMemo(() => ({
    animation: true,
    animationDuration: 360,
    grid: { left: 62, right: 16, top: 26, bottom: 24 },
    legend: {
      top: 2,
      right: 8,
      itemWidth: 14,
      itemHeight: 8,
      textStyle: { fontSize: 10, color: "#a6c3e8" },
    },
    tooltip: {
      trigger: "axis",
      confine: true,
      valueFormatter: (value: number) => formatBps(value),
    },
    xAxis: {
      type: "time",
      // 面板只有约 400px 宽，默认刻度密度会让 HH:MM 标签互相压在一起。
      splitNumber: 4,
      axisLabel: {
        fontSize: 10,
        color: "#a6c3e8",
        hideOverlap: true,
        formatter: (value: number) => formatTimeShort(value),
      },
    },
    yAxis: {
      type: "value",
      max: niceMax(peak()),
      axisLabel: {
        fontSize: 10,
        color: "#a6c3e8",
        formatter: (value: number) => {
          const bps = value * 8;
          if (bps >= 1e9) return `${(bps / 1e9).toFixed(1)}G`;
          if (bps >= 1e6) return `${(bps / 1e6).toFixed(0)}M`;
          if (bps >= 1e3) return `${(bps / 1e3).toFixed(0)}K`;
          return String(bps);
        },
      },
      splitLine: { lineStyle: { color: "#16357a", type: "dashed" } },
    },
    series: [
      {
        name: "入站",
        type: "line",
        showSymbol: false,
        smooth: true,
        lineStyle: { width: 1.8, color: "#4d9fff" },
        areaStyle: {
          color: {
            type: "linear",
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: "rgba(77, 159, 255, 0.34)" },
              { offset: 1, color: "rgba(77, 159, 255, 0)" },
            ],
          },
        },
        data: trend().map((point) => [point.t, point.rx ?? null]),
      },
      {
        name: "出站",
        type: "line",
        showSymbol: false,
        smooth: true,
        lineStyle: { width: 1.8, color: "#ffc93c" },
        areaStyle: {
          color: {
            type: "linear",
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: "rgba(255, 201, 60, 0.3)" },
              { offset: 1, color: "rgba(255, 201, 60, 0)" },
            ],
          },
        },
        data: trend().map((point) => [point.t, point.tx ?? null]),
      },
    ],
  }));

  const readings = () => [
    { label: "入站", value: formatBps(board.metrics?.network.rx), color: "#4d9fff" },
    { label: "出站", value: formatBps(board.metrics?.network.tx), color: "#ffc93c" },
    { label: "TCP 连接", value: formatNumber(board.metrics?.network.tcpConns), color: "#2fd39c" },
  ];

  return (
    <Panel
      title="网络流量"
      subtitle="集群出口 · 5 分钟速率"
      accent="#35d0e8"
      class="flex-1"
      bodyClass="min-h-0"
    >
      <div class="grid flex-none grid-cols-3 gap-px border-b border-hud-line-soft bg-hud-line-soft/30">
        <For each={readings()}>
          {(reading) => (
            <div class="bg-hud-abyss/60 px-3 py-[7px] text-center">
              <div class="hud-label">{reading.label}</div>
              <div class="hud-value mt-[2px] text-[16px]" style={{ color: reading.color }}>
                {reading.value}
              </div>
            </div>
          )}
        </For>
      </div>

      <EChart option={option()} class="min-h-0 flex-1" />

      <Show when={trend().length === 0}>
        <div class="pointer-events-none absolute inset-0 flex items-center justify-center text-[13px] text-hud-dim">
          {board.status?.prometheus.error ?? "等待 Prometheus 指标…"}
        </div>
      </Show>
    </Panel>
  );
}
