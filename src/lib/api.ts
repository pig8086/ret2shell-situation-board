import type { Snapshot, StreamMessage } from "./types";

const API_BASE = "/api/board";

export async function fetchSnapshot(signal?: AbortSignal): Promise<Snapshot> {
  const response = await fetch(`${API_BASE}/snapshot`, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`快照请求失败：HTTP ${response.status}`);
  }
  return (await response.json()) as Snapshot;
}

export type StreamHandlers = {
  onMessage: (message: StreamMessage) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onError?: (error: Event) => void;
};

export type StreamConnection = {
  close: () => void;
  refresh: () => void;
};

/**
 * 与 BFF 的实时通道。
 *
 * 浏览器看不到 WebSocket 协议级的 Ping/Pong，所以这里自己造一层应用层 ping：
 * 每 10s 发一次 {"type":"ping"}，服务端回 pong。超过 40s 没收到任何消息
 * 就主动重连——大屏通常无人值守，必须能自愈。
 */
export function connectStream(handlers: StreamHandlers): StreamConnection {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const url = `${protocol}://${window.location.host}${API_BASE}/stream`;

  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;
  let pingTimer: number | null = null;
  let attempts = 0;
  let closed = false;

  const clearTimers = () => {
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    if (pingTimer !== null) window.clearInterval(pingTimer);
    reconnectTimer = null;
    pingTimer = null;
  };

  const open = () => {
    if (closed) return;
    socket = new WebSocket(url);

    socket.onopen = () => {
      attempts = 0;
      handlers.onOpen?.();
      pingTimer = window.setInterval(() => {
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "ping" }));
        }
      }, 10000);
    };

    socket.onmessage = (event) => {
      let message: StreamMessage;
      try {
        message = JSON.parse(event.data as string) as StreamMessage;
      } catch {
        return;
      }
      handlers.onMessage(message);
    };

    socket.onerror = (error) => {
      handlers.onError?.(error);
    };

    socket.onclose = () => {
      handlers.onClose?.();
      clearTimers();
      if (closed) return;
      // 指数退避，上限 15s。
      attempts += 1;
      const delay = Math.min(15000, 800 * 2 ** Math.min(attempts, 4));
      reconnectTimer = window.setTimeout(open, delay);
    };
  };

  open();

  return {
    close: () => {
      closed = true;
      clearTimers();
      socket?.close();
      socket = null;
    },
    refresh: () => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "refresh" }));
      }
    },
  };
}
