import http from "node:http";
import path from "node:path";
import express from "express";
import { WebSocketServer } from "ws";
import { config, configurationWarnings, projectRoot } from "./config.mjs";
import { createApiRouter } from "./routes.mjs";
import { BoardState } from "./state.mjs";

const log = {
  info: (...args) => console.log(`[board]`, ...args),
  warn: (...args) => console.warn(`[board]`, ...args),
  error: (...args) => console.error(`[board]`, ...args),
};

const app = express();
app.disable("x-powered-by");

const state = new BoardState(config);

app.use("/api", createApiRouter(state));

// 生产形态：同一个进程既提供 API / WebSocket，也托管前端构建产物。
const distDir = path.join(projectRoot, "dist");
app.use(
  express.static(distDir, {
    etag: true,
    lastModified: true,
    maxAge: "1h",
    setHeaders: (res, filePath) => {
      // 入口 HTML 必须每次校验，否则发版后浏览器仍会加载旧的资源清单。
      if (filePath.endsWith("index.html")) res.setHeader("cache-control", "no-cache");
    },
  })
);

// SPA 兜底：非 /api 的 GET 一律交回前端路由。Express 5 不再支持 "*"，用中间件收口。
app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api")) return next();
  res.sendFile(path.join(distDir, "index.html"), (error) => {
    if (error) next();
  });
});

const server = http.createServer(app);

// 浏览器与 BFF 之间的实时通道：/api/board/stream
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (request, socket, head) => {
  const { pathname } = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);
  if (pathname !== "/api/board/stream") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (client) => {
    wss.emit("connection", client, request);
  });
});

wss.on("connection", (client, request) => {
  state.addClient(client);
  const from = request.socket.remoteAddress ?? "unknown";
  log.info(`大屏已接入 ${from}（当前 ${state.clients.size} 块屏）`);

  // 连上就先给一份完整快照，后续只推增量。
  client.send(JSON.stringify({ type: "snapshot", payload: state.getSnapshot() }));

  client.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    // 应用层 ping：浏览器的 WebSocket API 看不到协议级 Ping，只能自己造一层。
    if (message?.type === "ping") {
      client.send(JSON.stringify({ type: "pong", payload: { at: Date.now() } }));
    } else if (message?.type === "refresh") {
      state.refreshMetrics();
      state.refreshScoreboard?.();
      client.send(JSON.stringify({ type: "snapshot", payload: state.getSnapshot() }));
    }
  });

  client.on("close", () => {
    log.info(`大屏已断开 ${from}（剩余 ${state.clients.size} 块屏）`);
  });
});

async function main() {
  for (const warning of configurationWarnings()) log.warn(warning);

  await state.start();

  server.listen(config.port, config.host, () => {
    const shown = config.host === "0.0.0.0" ? "127.0.0.1" : config.host;
    log.info(`赛事态势大屏已启动：http://${shown}:${config.port}`);
    if (config.mock) log.info("当前为模拟数据模式（MOCK_MODE=true）");
  });

  const shutdown = async (signal) => {
    log.info(`收到 ${signal}，正在退出`);
    await state.stop();
    server.close(() => process.exit(0));
    // 兜底：连接迟迟不释放时也要退出，避免容器卡在 terminating。
    setTimeout(() => process.exit(0), 5000).unref?.();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  log.error("启动失败：", error);
  process.exit(1);
});

export default app;
