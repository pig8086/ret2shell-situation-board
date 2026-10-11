import { For, createMemo } from "solid-js";
import Panel from "../components/Panel";
import { formatNumber, formatPercent } from "../lib/format";
import { board } from "../lib/store";
import { loadColor } from "../lib/theme";

type Stat = { label: string; value: string; percent: number | null; color: string };

/**
 * 节点资源。
 *
 * 只展示集群整体的四项水位（CPU / 内存 / 磁盘 / 平均负载）。
 * 逐节点的 IP 列表被刻意去掉了：比赛集群里节点数量少、且运维真正关心的是
 * 整体水位；把这块高度让给「靶机容器」和「服务可用性」，那两块信息密度更高。
 *
 * 用「读数 + 细条」而不是仪表盘：在 440px 宽的栏里，细条能同时表达数值、
 * 阈值配色与横向对比，而圆盘仪表只能表达三个数字。
 */
export default function NodeResourcePanel() {
  const cluster = () => board.metrics?.cluster;

  const stats = createMemo<Stat[]>(() => {
    const current = cluster();
    return [
      {
        label: "CPU 水位",
        value: formatPercent(current?.cpu),
        percent: current?.cpu ?? null,
        color: loadColor(current?.cpu),
      },
      {
        label: "内存水位",
        value: formatPercent(current?.mem),
        percent: current?.mem ?? null,
        color: loadColor(current?.mem),
      },
      {
        label: "磁盘水位",
        value: formatPercent(current?.disk),
        percent: current?.disk ?? null,
        color: loadColor(current?.disk),
      },
      {
        label: "平均负载",
        value: current?.load1 === null || current?.load1 === undefined ? "—" : formatNumber(current.load1, 2),
        // 负载没有百分比语义，用节点数归一化只为给一个视觉参照。
        percent:
          current?.load1 != null && current.count > 0
            ? Math.min(100, (current.load1 / current.count) * 100)
            : null,
        color: "#8b8cff",
      },
    ];
  });

  return (
    <Panel
      title="节点资源"
      subtitle={cluster() ? `${cluster()?.count} 台节点` : (board.status?.prometheus.error ?? "无数据")}
      accent="#4d9fff"
      class="flex-none"
    >
      <div class="grid grid-cols-2 gap-x-4 gap-y-[10px] px-4 py-3">
        <For each={stats()}>
          {(stat) => (
            <div>
              <div class="flex items-baseline justify-between gap-2">
                <span class="hud-label truncate">{stat.label}</span>
                <span class="hud-value text-[15px]" style={{ color: stat.color }}>
                  {stat.value}
                </span>
              </div>
              <div class="mt-[5px] h-[3px] w-full overflow-hidden rounded-full bg-hud-line-soft">
                <div
                  class="h-full rounded-full transition-[width] duration-700"
                  style={{
                    width: `${stat.percent ?? 0}%`,
                    background: stat.color,
                    "box-shadow": `0 0 8px ${stat.color}`,
                  }}
                />
              </div>
            </div>
          )}
        </For>
      </div>
    </Panel>
  );
}
