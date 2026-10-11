import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** 项目根目录（situation-board/），用于定位 .env 与 dist。 */
export const projectRoot = path.resolve(here, "..");

// Node 20.12+ 原生支持读取 .env，无需额外依赖；文件不存在属正常情况（容器里通常用真实环境变量）。
try {
  process.loadEnvFile(path.join(projectRoot, ".env"));
} catch {
  // 没有 .env 文件时继续，配置全部来自进程环境。
}

const readString = (name, fallback = "") => (process.env[name] ?? fallback).trim();

const readNumber = (name, fallback) => {
  const raw = readString(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const readBoolean = (name, fallback = false) => {
  const raw = readString(name).toLowerCase();
  if (!raw) return fallback;
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
};

const withoutTrailingSlash = (value) => value.replace(/\/+$/, "");

const grafanaUrl = withoutTrailingSlash(readString("GRAFANA_URL"));
const grafanaToken = readString("GRAFANA_TOKEN");
const grafanaOrgId = readNumber("GRAFANA_ORG_ID", 1);
const datasourceUid = readString("GRAFANA_PROM_DATASOURCE_UID", "prometheus");

// 两种取数路径：
//   1) 直连 Prometheus（PROMETHEUS_URL 有值）——延迟最低，推荐生产环境；
//   2) 走 Grafana 的数据源代理——只需一个 Grafana 只读令牌，无需暴露 Prometheus。
const directPrometheusUrl = withoutTrailingSlash(readString("PROMETHEUS_URL"));
const viaGrafana = !directPrometheusUrl && Boolean(grafanaUrl);

const prometheusUrl = directPrometheusUrl
  ? directPrometheusUrl
  : viaGrafana
    ? `${grafanaUrl}/api/datasources/proxy/uid/${encodeURIComponent(datasourceUid)}`
    : "";

export const config = {
  host: readString("HOST", "0.0.0.0"),
  port: readNumber("PORT", 8802),

  ret2shell: {
    baseUrl: withoutTrailingSlash(readString("RET2SHELL_BASE_URL", "http://127.0.0.1:8080")),
    apiBase: withoutTrailingSlash(readString("RET2SHELL_API_BASE", "/api")),
    gameId: readNumber("RET2SHELL_GAME_ID", 1),
    gameToken: readString("RET2SHELL_GAME_TOKEN"),
    authHeader: readString("RET2SHELL_AUTH_HEADER"),
    // 服务账号：用于读统计与题目清单。留空则退化为纯匿名读取（排行榜仍然可用）。
    account: readString("RET2SHELL_ACCOUNT"),
    password: readString("RET2SHELL_PASSWORD"),
    // 从记分牌历史回填解题事件的时间窗（小时）。
    // 平台的 WebSocket 只推实时事件、不回放历史，比赛后期或看板上线晚时
    // 只靠推送会让解题动态全空，因此按这个窗口回填。
    historyHours: readNumber("RET2SHELL_HISTORY_HOURS", 72),
    // 首轮抓取提交日志时最多翻多少页（每页 100 条）。0 表示不读提交日志。
    submissionPages: readNumber("RET2SHELL_SUBMISSION_PAGES", 10),
  },

  prometheus: {
    url: prometheusUrl,
    token: readString("PROMETHEUS_TOKEN") || grafanaToken,
    orgId: grafanaOrgId,
    viaGrafana,
    enabled: Boolean(prometheusUrl),
    timeoutMs: readNumber("PROMETHEUS_TIMEOUT_MS", 12000),
  },

  grafana: {
    url: grafanaUrl,
    token: grafanaToken,
    orgId: grafanaOrgId,
    datasourceUid,
    enabled: Boolean(grafanaUrl && grafanaToken),
  },

  metricsIntervalMs: readNumber("METRICS_INTERVAL_MS", 15000),
  scoreboardIntervalMs: readNumber("SCOREBOARD_INTERVAL_MS", 20000),
  metricsRangeSeconds: readNumber("METRICS_RANGE_SECONDS", 1800),
  // 可选：把容器/Pod 指标限定在某个命名空间（支持正则），只看比赛靶机。
  k8sNamespace: readString("K8S_NAMESPACE"),

  mock: readBoolean("MOCK_MODE", false),

  board: {
    title: readString("BOARD_TITLE", "网络安全攻防演练"),
    subtitle: readString("BOARD_SUBTITLE", "赛事实时态势大屏"),
    footer: readString("BOARD_FOOTER"),
  },
};

/**
 * 返回影响大屏可用性的配置问题，供启动日志提示。
 * 不阻断启动：大屏应当在数据源临时不可用时依然能起来并显示离线态。
 */
export function configurationWarnings() {
  const warnings = [];

  if (config.mock) {
    warnings.push("MOCK_MODE=true：当前使用内置模拟数据，不会连接 Grafana 与 ret2shell。");
    return warnings;
  }

  if (!config.prometheus.enabled) {
    warnings.push("未配置 PROMETHEUS_URL 或 GRAFANA_URL：集群资源、Pod、流量与可用性面板将无数据。");
  } else if (config.prometheus.viaGrafana && !config.grafana.token) {
    warnings.push("走 Grafana 数据源代理但未配置 GRAFANA_TOKEN：Prometheus 查询会被拒绝。");
  }

  if (!config.ret2shell.gameToken) {
    warnings.push("未配置 RET2SHELL_GAME_TOKEN：无法订阅 ret2shell 实时事件推送，解题动态与一血播报将为空。");
  }

  if (!config.ret2shell.account) {
    warnings.push(
      "未配置 RET2SHELL_ACCOUNT：将以匿名身份读取平台。排行榜可用，但统计与题目清单不可用（得分趋势与题目地球只能靠事件流逐步补齐）。"
    );
  }

  return warnings;
}
