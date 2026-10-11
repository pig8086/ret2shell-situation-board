import type { JSX } from "solid-js";
import { cx } from "../lib/cx";

type PanelProps = {
  title: string;
  /** 标题右侧的补充说明，通常是数据来源或刷新时间。 */
  subtitle?: string;
  /** 主强调色，决定标题竖条与左侧渐变。默认青色。 */
  accent?: string;
  /** 是否显示缓慢下扫的光带。数据面板建议开启，静态说明类建议关闭。 */
  scan?: boolean;
  class?: string;
  bodyClass?: string;
  actions?: JSX.Element;
  children: JSX.Element;
};

/**
 * 大屏面板外框：切角轮廓 + 标题导轨 + 局部高光。
 * 所有面板共用同一套外框，是整屏「同一台仪表」观感的基础。
 */
export default function Panel(props: PanelProps) {
  const accent = () => props.accent ?? "#4d9fff";

  return (
    <section class={cx("panel flex flex-col min-h-0", props.scan && "panel-scan", props.class)}>
      {/* 左上 / 右下的角标：细直角，强调"这是一块仪表" */}
      <span
        class="pointer-events-none absolute left-0 top-0 h-[14px] w-[14px]"
        style={{
          "border-top": `1.5px solid ${accent()}`,
          "border-left": `1.5px solid ${accent()}`,
          opacity: 0.95,
        }}
      />
      <span
        class="pointer-events-none absolute bottom-0 right-0 h-[14px] w-[14px]"
        style={{
          "border-bottom": `1.5px solid ${accent()}`,
          "border-right": `1.5px solid ${accent()}`,
          opacity: 0.6,
        }}
      />

      <header class="panel-head">
        {/* 标题左侧的三角标：参考图里每个面板的标题条都以它起手 */}
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            left: "12px",
            top: "50%",
            transform: "translateY(-50%)",
            width: "0",
            height: "0",
            "border-left": `7px solid ${accent()}`,
            "border-top": "5px solid transparent",
            "border-bottom": "5px solid transparent",
            filter: `drop-shadow(0 0 6px ${accent()})`,
          }}
        />
        <h2 class="panel-title">{props.title}</h2>
        {props.subtitle && <span class="panel-sub">{props.subtitle}</span>}
        <div class="ml-auto flex items-center gap-2">{props.actions}</div>
      </header>

      <div class={cx("panel-body", props.bodyClass)}>{props.children}</div>
    </section>
  );
}
