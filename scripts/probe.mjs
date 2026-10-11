#!/usr/bin/env node
/**
 * 联调探针：把「配置能不能用」一次性问清楚。
 *
 * 依次检查 Grafana 与 ret2shell，报告：
 *   · Grafana 是否可达、令牌对应什么身份、Prometheus 数据源的 uid 是什么；
 *   · ret2shell 能否登录、有哪些比赛、当前比赛能读到哪些数据（统计 / 题目清单）、
 *     以及能否取到比赛 token（拿到它才能订阅事件推送）。
 *
 * 输出里**不会打印任何密钥**，只显示掩码后的长度与前缀。
 *
 *   node scripts/probe.mjs              # 只体检
 *   node scripts/probe.mjs --write-env  # 顺便把探测到的 game id / token / 数据源 uid 写回 .env
 */

import fs from "node:fs";
import path from "node:path";
import { config, configurationWarnings, projectRoot } from "../server/config.mjs";
import { GrafanaClient } from "../server/grafana.mjs";
import { createPrometheusClient } from "../server/prometheus.mjs";
import { Ret2ShellClient } from "../server/ret2shell.mjs";

const writeEnv = process.argv.includes("--write-env");

const OK = "✓";
const BAD = "✗";
const WARN = "!";

/** 只展示前缀与长度，避免密钥进入终端记录或工单。 */
function mask(value) {
  if (!value) return "(未配置)";
  const text = String(value);
  if (text.length <= 8) return `${"*".repeat(text.length)} (${text.length})`;
  return `${text.slice(0, 6)}…(${text.length})`;
}

function report(ok, label, detail = "") {
  const mark = ok === true ? OK : ok === false ? BAD : WARN;
  console.log(`  ${mark} ${label}${detail ? `  ${detail}` : ""}`);
}

async function checkGrafana() {
  console.log("\n[Grafana]");
  console.log(`  url   = ${config.grafana.url || "(未配置)"}`);
  console.log(`  token = ${mask(config.grafana.token)}`);

  if (!config.grafana.url) {
    report(false, "未配置 GRAFANA_URL");
    return null;
  }

  const client = new GrafanaClient({
    url: config.grafana.url,
    token: config.grafana.token,
    orgId: config.grafana.orgId,
    timeoutMs: config.prometheus.timeoutMs,
  });

  try {
    const health = await client.health();
    report(true, "实例可达", `version=${health?.version ?? "?"} database=${health?.database ?? "?"}`);
  } catch (error) {
    report(false, "实例不可达", String(error.message ?? error));
    return null;
  }

  if (!config.grafana.token) {
    report(false, "未配置 GRAFANA_TOKEN，无法列出数据源");
    return null;
  }

  try {
    const user = await client.currentUser();
    report(true, "令牌有效", `身份=${user.login ?? "?"} 组织=${user.orgId ?? "?"}`);
  } catch (error) {
    report(false, "令牌被拒绝", String(error.message ?? error));
    return null;
  }

  let prometheusUid = null;
  try {
    const sources = await client.listDatasources();
    report(true, `数据源 ${sources.length} 个`);
    for (const source of sources) {
      const isProm = source.type === "prometheus";
      console.log(
        `      ${isProm ? "→" : " "} ${source.name}  type=${source.type} uid=${source.uid}${source.isDefault ? " (默认)" : ""}`
      );
      if (isProm && !prometheusUid) prometheusUid = source.uid;
    }
    if (!prometheusUid) report(false, "没有找到 Prometheus 类型的数据源");
  } catch (error) {
    report(false, "列出数据源失败", String(error.message ?? error));
  }

  return prometheusUid;
}

async function checkPrometheusQuery(uid) {
  console.log("\n[Prometheus 查询]");
  if (!config.prometheus.enabled) {
    report(false, "未配置 PROMETHEUS_URL 或 GRAFANA_URL，跳过");
    return;
  }
  console.log(`  url = ${config.prometheus.url}`);

  const client = createPrometheusClient({
    ...config.prometheus,
    url: uid ? `${config.grafana.url}/api/datasources/proxy/uid/${encodeURIComponent(uid)}` : config.prometheus.url,
  });

  // 用最基础的两个查询判断指标是否齐备，比逐个查询更快定位问题。
  for (const [label, expr, hint] of [
    ["up（抓取目标）", "count(up)", "Prometheus 自身"],
    ["node_exporter", "count(node_load1)", "节点指标"],
    ["kube-state-metrics", "count(kube_pod_status_phase)", "Pod 指标"],
  ]) {
    try {
      const value = await client.queryScalar(expr);
      if (value === null) report(WARN, `${label} 无数据`, `缺少 ${hint}`);
      else report(true, `${label}`, `${Math.round(value)} 条序列`);
    } catch (error) {
      report(false, `${label} 查询失败`, String(error.message ?? error).slice(0, 160));
    }
  }

  // 「靶机可用性」面板要逐 Pod 显示 CPU / 内存，这两组指标来自 cAdvisor，
  // 与 node_exporter / kube-state-metrics 是各自独立部署的，因此单独体检。
  const namespace = config.k8sNamespace || "ret2shell-challenge";
  report(WARN, `容器资源指标按命名空间 ${namespace} 检查`);
  for (const [label, expr, hint] of [
    [
      "容器 CPU（cAdvisor）",
      `count(container_cpu_usage_seconds_total{namespace="${namespace}"})`,
      "container_cpu_usage_seconds_total",
    ],
    [
      "容器内存（cAdvisor）",
      `count(container_memory_working_set_bytes{namespace="${namespace}"})`,
      "container_memory_working_set_bytes",
    ],
    ["Pod 相位（按 Pod）", `count(kube_pod_status_phase{namespace="${namespace}"})`, "kube_pod_status_phase"],
  ]) {
    try {
      const value = await client.queryScalar(expr);
      if (value === null) report(WARN, `${label} 无数据`, `缺少 ${hint}`);
      else report(true, `${label}`, `${Math.round(value)} 条序列`);
    } catch (error) {
      report(false, `${label} 查询失败`, String(error.message ?? error).slice(0, 160));
    }
  }
}

async function checkRet2Shell() {
  console.log("\n[ret2shell]");
  console.log(`  base  = ${config.ret2shell.baseUrl}${config.ret2shell.apiBase}`);
  console.log(`  game  = ${config.ret2shell.gameId}`);
  console.log(`  token = ${mask(config.ret2shell.gameToken)}`);
  console.log(`  account = ${config.ret2shell.account || "(未配置)"}  password = ${mask(config.ret2shell.password)}`);

  const client = new Ret2ShellClient(config.ret2shell);
  const result = { gameId: null, gameToken: null };

  try {
    await client.ensureToken();
    if (config.ret2shell.account && config.ret2shell.password) {
      report(true, "服务账号登录成功", `令牌 ${mask(client.token)} 有效期至 ${client.tokenExpiresAt ? new Date(client.tokenExpiresAt * 1000).toLocaleString() : "?"}`);
    } else {
      report(WARN, "未配置服务账号，以匿名身份继续");
    }
  } catch (error) {
    report(false, "服务账号登录失败", String(error.message ?? error));
  }

  // 比赛列表：匿名可读，用来确认 game_id 配对。
  try {
    const games = await client.getGameList();
    report(true, `比赛列表 ${games.length} 个`);
    for (const game of games) {
      const now = Date.now();
      const state =
        game.startAt && now < game.startAt
          ? "未开始"
          : game.endAt && now > game.endAt
            ? "已结束"
            : "进行中";
      console.log(`      id=${game.id}  ${game.name}  [${state}]`);
    }
    result.gameId = games.find((game) => game.id === config.ret2shell.gameId)?.id ?? games[0]?.id ?? null;
  } catch (error) {
    report(false, "读取比赛列表失败", String(error.message ?? error));
  }

  // 比赛详情：确认能否取到推送 token（拿不到就得手工填）。
  try {
    const raw = await client.get(`/game/${config.ret2shell.gameId}`);
    report(true, "比赛详情可读", `name=${raw?.name ?? "?"} frozen=${Boolean(raw?.frozen)}`);
    if (raw?.token) {
      result.gameToken = raw.token;
      report(true, "已取到比赛推送 token", mask(raw.token));
    } else {
      const have = config.ret2shell.gameToken;
      report(
        have ? true : WARN,
        have ? "使用配置里的推送 token" : "平台未返回 token",
        have ? mask(have) : "需要管理员身份，或手工在后台「事件推送」处复制"
      );
      if (have) result.gameToken = have;
    }
  } catch (error) {
    report(false, "读取比赛详情失败", String(error.message ?? error));
  }

  // 记分牌：排行榜的主数据源，同时也是得分趋势的来源。
  try {
    const board = await client.getScoreboard({ pageSize: 5 });
    report(true, "记分牌可读", `${board.total} 支队伍`);
    const top = board.teams[0];
    if (top) {
      report(true, "样本队伍", `${top.name} 分数=${top.score} 历史点=${top.history.length} 单位=${top.institute ?? `#${top.instituteId}`}`);
    }
    if (board.teams.every((team) => team.history.length === 0)) {
      report(WARN, "所有队伍的历史为空", "得分趋势图将没有数据");
    }
  } catch (error) {
    report(false, "记分牌读取失败", String(error.message ?? error));
  }

  // 单位清单：排行榜副标题里的「单位」列靠它把 institute_id 映射成名称。
  try {
    const institutes = await client.getInstitutes();
    if (institutes.size > 0) {
      const sample = [...institutes.entries()].slice(0, 3).map(([id, name]) => `${id}=${name}`);
      report(true, `单位清单 ${institutes.size} 个`, sample.join("  "));
    } else {
      report(WARN, "单位清单为空", "排行榜的单位列会退化为显示编号");
    }
  } catch (error) {
    report(WARN, "单位清单不可读", String(error.message ?? error));
  }

  // 统计：需要比赛管理员。
  try {
    const stats = await client.getStatistics();
    report(true, "全局统计可读", `解题=${stats?.total_solves} 提交=${stats?.total_submissions} 队伍=${stats?.total_teams}`);
  } catch (error) {
    report(WARN, "全局统计不可读", `${String(error.message ?? error)}（需要比赛管理员，看板会自动降级）`);
  }

  // 题目清单：需要登录 + 已验证 + 参赛资格。
  try {
    const challenges = await client.getChallenges();
    report(true, "题目清单可读", `${challenges.length} 道题`);
    const categories = [...new Set(challenges.map((item) => item.category))];
    report(true, "分类", categories.join(" / "));
  } catch (error) {
    report(WARN, "题目清单不可读", `${String(error.message ?? error)}（地球会退化为从事件流自学）`);
  }

  return result;
}

/** 把探测结果写回 .env，保持其余行原样。 */
function writeEnvFile(updates) {
  const envPath = path.join(projectRoot, ".env");
  if (!fs.existsSync(envPath)) {
    console.log("\n未找到 .env，跳过写回（请先 cp .env.example .env）");
    return;
  }

  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  const pending = new Map(Object.entries(updates).filter(([, value]) => value !== null && value !== undefined));

  const output = lines.map((line) => {
    const match = /^([A-Z0-9_]+)=/.exec(line);
    if (!match || !pending.has(match[1])) return line;
    const value = pending.get(match[1]);
    pending.delete(match[1]);
    return `${match[1]}=${value}`;
  });

  // 原文件里没有的键，追加到末尾。
  for (const [key, value] of pending) output.push(`${key}=${value}`);

  fs.writeFileSync(envPath, output.join("\n"), "utf8");
  console.log(`\n已写回 .env：${Object.keys(updates).filter((key) => updates[key] !== null && updates[key] !== undefined).join(", ")}`);
}

async function main() {
  console.log("=".repeat(72));
  console.log("situation-board 联调探针");
  console.log("=".repeat(72));

  for (const warning of configurationWarnings()) console.log(`[配置] ${warning}`);

  const prometheusUid = await checkGrafana();
  await checkPrometheusQuery(prometheusUid);
  const result = await checkRet2Shell();

  console.log("\n[结论]");
  const updates = {};
  if (prometheusUid && prometheusUid !== config.grafana.datasourceUid) {
    report(WARN, "GRAFANA_PROM_DATASOURCE_UID 需要更新", `${config.grafana.datasourceUid} → ${prometheusUid}`);
    updates.GRAFANA_PROM_DATASOURCE_UID = prometheusUid;
  } else if (prometheusUid) {
    report(true, "GRAFANA_PROM_DATASOURCE_UID 正确", prometheusUid);
  }

  if (result.gameId && result.gameId !== config.ret2shell.gameId) {
    report(WARN, "RET2SHELL_GAME_ID 需要更新", `${config.ret2shell.gameId} → ${result.gameId}`);
    updates.RET2SHELL_GAME_ID = String(result.gameId);
  }
  if (result.gameToken && result.gameToken !== config.ret2shell.gameToken) {
    report(WARN, "RET2SHELL_GAME_TOKEN 需要更新");
    updates.RET2SHELL_GAME_TOKEN = result.gameToken;
  }

  if (Object.keys(updates).length === 0) {
    report(true, "配置无需改动");
  } else if (writeEnv) {
    writeEnvFile(updates);
  } else {
    console.log("\n  加上 --write-env 可自动写回上述配置项。");
  }
  console.log("");
}

main().catch((error) => {
  console.error("\n探针异常：", error);
  process.exit(1);
});
