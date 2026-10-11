import { For, createMemo } from "solid-js";
import EChart from "../components/EChart";
import Panel from "../components/Panel";
import { formatNumber } from "../lib/format";
import { board } from "../lib/store";

const PHASES = [
  { key: "running", label: "运行中", color: "#2fd39c" },
  { key: "pending", label: "等待中", color: "#ffc93c" },
  { key: "failed", label: "异常", color: "#ff4d4f" },
  { key: "succeeded", label: "已完成", color: "#a6c3e8" },
] as const;

/**
 * 靶机容器。
 *
 * 只保留「构成」：环形图 + 四个相位计数。
 * 重启相关的两块（累计重启、重启次数最多的容器）被刻意去掉了——
 * 在这套环境里它长期是 0，占着高度却不提供信息；腾出的高度给了「靶机可用性」，
 * 那块逐台列出 CPU / 内存 / 上下行带宽，信息密度高得多。
 */
export default function PodPanel() {
  const pods = () => board.metrics?.pods;

  const counts = createMemo(() =>
    PHASES.map((phase) => ({
      ...phase,
      value: (pods()?.[phase.key] ?? 0) as number,
    }))
  );

  const option = createMemo(() => ({
    animation: true,
    animationDuration: 420,
    tooltip: {
      trigger: "item",
      confine: true,
      formatter: (params: { name: string; value: number; percent: number }) =>
        `${params.name}：${params.value}（${params.percent}%）`,
    },
    series: [
      {
        type: "pie",
        radius: ["58%", "82%"],
        center: ["50%", "50%"],
        avoidLabelOverlap: true,
        // 挖孔底色跟着面板走，否则孔洞会露出一块旧颜色。
        itemStyle: { borderColor: "#0d2470", borderWidth: 2 },
        label: { show: false },
        labelLine: { show: false },
        data: counts()
          .filter((item) => item.value > 0)
          .map((item) => ({
            name: item.label,
            value: item.value,
            itemStyle: { color: item.color },
          })),
      },
    ],
  }));

  const total = () => pods()?.total ?? 0;

  return (
    <Panel
      title="靶机容器"
      subtitle={total() > 0 ? `共 ${formatNumber(total())} 个 Pod` : "无数据"}
      accent="#ffc93c"
      class="flex-none"
    >
      <div class="flex items-center gap-3 px-3 py-2">
        <div class="relative h-[96px] w-[96px] flex-none">
          <EChart option={option()} class="h-full w-full" />
          {/* 环心总数：环形图最好的位置不该被图例占用 */}
          <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
            <span class="hud-value text-[19px] leading-none text-hud-ink">{formatNumber(total())}</span>
            <span class="hud-label mt-[2px]">Pod</span>
          </div>
        </div>

        <div class="min-w-0 flex-1">
          <For each={counts()}>
            {(phase) => (
              <div class="flex items-center gap-2 py-[3px]">
                <span
                  class="h-[7px] w-[7px] flex-none rounded-full"
                  style={{ background: phase.color, "box-shadow": `0 0 7px ${phase.color}` }}
                />
                <span class="flex-1 truncate text-[12px] text-hud-mute">{phase.label}</span>
                <span class="hud-value text-[14px]" style={{ color: phase.color }}>
                  {formatNumber(phase.value)}
                </span>
              </div>
            )}
          </For>
        </div>
      </div>
    </Panel>
  );
}
