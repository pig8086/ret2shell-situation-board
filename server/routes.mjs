import { Router } from "express";

/**
 * 大屏的只读 API。
 *
 * 前端只跟这个进程说话：平台令牌、Grafana 令牌全都留在服务端，
 * 浏览器拿到的是已经归一化、可以直接渲染的数据。
 */
export function createApiRouter(state) {
  const router = Router();

  // 存活探针，供容器编排使用。刻意不碰任何数据源：数据源不可达时大屏要照常
  // 展播，不能因此被判死重启（数据源健康度见 /board/health）。
  router.get("/ping", (_req, res) => {
    res.set("cache-control", "no-store");
    res.json({ ok: true, uptime: process.uptime() });
  });

  // 首屏快照：一次拿全，避免大屏出现多段式加载。
  router.get("/board/snapshot", (_req, res) => {
    res.set("cache-control", "no-store");
    res.json(state.getSnapshot());
  });

  // 连接与数据源健康度，供运维排查，也用于大屏右上角的状态灯。
  router.get("/board/health", (_req, res) => {
    const status = state.describeStatus();
    const healthy = !status.prometheus.error && status.ret2shell.connected !== false;
    res.status(healthy ? 200 : 503);
    res.set("cache-control", "no-store");
    res.json({ healthy, ...status, clients: state.clients.size });
  });

  // 只回事件流，供外部系统（例如播报机器人）复用。
  router.get("/board/events", (req, res) => {
    const limit = Math.min(200, Number(req.query.limit) || 60);
    res.set("cache-control", "no-store");
    res.json({ events: state.hub.recent?.(limit) ?? [], stats: state.getSnapshot().eventStats });
  });

  // 原始集群指标，便于对账 PromQL 结果。
  router.get("/board/metrics", (_req, res) => {
    res.set("cache-control", "no-store");
    res.json(state.metrics ?? { error: state.metricsError ?? "尚无数据" });
  });

  return router;
}
