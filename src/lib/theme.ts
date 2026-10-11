import type { Severity } from "./types";

/**
 * 分类色板。
 *
 * 界面用色在 src/styles/board.css 的 @theme 令牌里，但那套是**语义**色
 * （主色 / 强调 / 威胁 …），不适合题目分类这种需要 6–8 个彼此可分辨颜色的场景——
 * 全都用主色蓝就分不出 Web 和 Crypto 了。
 *
 * 因此分类、图表系列、canvas 里的多值配色统一走这一套：色相与主色板同源
 * （皇家蓝为基），但彼此拉开距离，保证缩到投屏尺寸仍能一眼分辨。
 * 优先命中 ret2shell 常见的分类名，其余走哈希兜底。
 */
const CATEGORY_PALETTE: Record<string, string> = {
  web: "#4d9fff",
  pwn: "#ff4d4f",
  reverse: "#8b8cff",
  re: "#8b8cff",
  crypto: "#2fd39c",
  misc: "#ffc93c",
  取证: "#35d0e8",
  综合防御: "#f472b6",
  渗透: "#ff8a3d",
  二进制: "#ff4d4f",
  杂项: "#ffc93c",
};

const FALLBACK_PALETTE = ["#4d9fff", "#ff4d4f", "#8b8cff", "#2fd39c", "#ffc93c", "#35d0e8", "#f472b6", "#ff8a3d"];

export function categoryColor(category: string | null | undefined): string {
  if (!category) return FALLBACK_PALETTE[0];
  const key = category.trim().toLowerCase();
  const hit = CATEGORY_PALETTE[key] ?? CATEGORY_PALETTE[category.trim()];
  if (hit) return hit;

  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
  }
  return FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length];
}

export const SEVERITY_COLOR: Record<Severity, string> = {
  info: "#8cc2ff",
  success: "#2fd39c",
  warning: "#ffc93c",
  danger: "#ff4d4f",
};

export const SEVERITY_GLOW: Record<Severity, string> = {
  info: "rgba(140, 194, 255, 0.5)",
  success: "rgba(47, 211, 156, 0.5)",
  warning: "rgba(255, 201, 60, 0.5)",
  danger: "rgba(255, 77, 79, 0.55)",
};

/** 事件类型 → 中文短标签，用于事件流左侧的徽标。 */
const KIND_LABEL: Record<string, string> = {
  solve: "解题",
  submission: "提交",
  challenge_up: "上线",
  challenge_down: "故障",
  challenge_hint: "提示",
  chat: "讨论",
  freeze: "冻结",
  unfreeze: "解冻",
  new_notification: "公告",
  cluster_overloaded: "过载",
  cluster_recovered: "恢复",
  server_panic: "异常",
};

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? "事件";
}

/** 资源水位着色：低=薄荷，中=青，高=琥珀，极高=玫红。 */
export function loadColor(percent: number | null | undefined): string {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return "#6d8dbd";
  if (percent >= 90) return "#ff4d4f";
  if (percent >= 75) return "#ffc93c";
  if (percent >= 50) return "#4d9fff";
  return "#2fd39c";
}

/** 排名配色：前三名用金/银/铜的科技化变体，其余保持低饱和。 */
export function rankColor(rank: number): string {
  if (rank === 1) return "#ffc93c";
  if (rank === 2) return "#d6e4f7";
  if (rank === 3) return "#d98a4a";
  return "#a6c3e8";
}
