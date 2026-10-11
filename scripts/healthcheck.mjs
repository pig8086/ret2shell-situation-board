#!/usr/bin/env node
/**
 * 容器健康探针：只回答「BFF 进程还在不在」。
 *
 * 刻意打 /api/ping 而不是 /api/board/health —— 后者在 Grafana 或 ret2shell
 * 不可达时返回 503，而数据源抖动本就是大屏要硬扛的场景。拿它当探针，一块本身
 * 好好的屏会因为上游打嗝被判死、被编排系统重启掉。数据源的健康度归右上角
 * 三盏状态灯与 /api/board/health 管，归编排系统管的只有进程本身。
 *
 * 端口按服务端同一套规则解析（含 .env），否则改过 PORT 之后探针会指向空处。
 */

import { config } from "../server/config.mjs";

// 与 server/index.mjs 的启动日志同一套写法：监听 0.0.0.0 时要回落到回环地址。
const host = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;

try {
  const response = await fetch(`http://${host}:${config.port}/api/ping`, {
    signal: AbortSignal.timeout(3000),
  });
  process.exit(response.ok ? 0 : 1);
} catch {
  process.exit(1);
}
