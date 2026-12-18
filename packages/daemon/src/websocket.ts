import type { WebSocket } from "ws";
import type { WsMessage } from "@coding-lights/shared";

const HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_WEBSOCKET_CLIENTS = 16;
export const MAX_WEBSOCKET_BUFFERED_BYTES = 256 * 1024;

function terminateSafely(ws: WebSocket): void {
  try {
    ws.terminate();
  } catch {
    // The socket is already closing or closed.
  }
}

function sendBounded(ws: WebSocket, message: WsMessage, supplemental = false): boolean {
  if (ws.readyState !== ws.OPEN) return false;
  let data: string;
  try {
    data = JSON.stringify(message);
  } catch {
    return false;
  }
  const bytes = Buffer.byteLength(data);
  if (
    bytes > MAX_WEBSOCKET_BUFFERED_BYTES
    || ws.bufferedAmount > MAX_WEBSOCKET_BUFFERED_BYTES - bytes
  ) {
    if (supplemental) return true;
    if (message.type === "projects_snapshot" && message.daemon_epoch !== undefined && message.revision !== undefined) {
      return sendBounded(ws, { type: "snapshot_stale", daemon_epoch: message.daemon_epoch, revision: message.revision });
    }
    terminateSafely(ws);
    return false;
  }
  try {
    ws.send(data);
    return true;
  } catch {
    terminateSafely(ws);
    return false;
  }
}

export function createWebsocketHub() {
  const clients = new Map<WebSocket, () => void>();

  function addClient(
    ws: WebSocket,
    initialState?: WsMessage[],
    onDisconnect?: () => void,
  ): boolean {
    if (clients.size >= MAX_WEBSOCKET_CLIENTS) {
      try {
        ws.close(1013, "Coding Lights client limit reached");
      } catch {
        terminateSafely(ws);
      }
      return false;
    }
    let alive = true;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const removeClient = () => {
      if (!clients.delete(ws)) return;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      onDisconnect?.();
    };
    clients.set(ws, removeClient);
    ws.on("close", removeClient);
    ws.on("error", removeClient);

    heartbeat = setInterval(() => {
      if (!alive || ws.readyState !== ws.OPEN) {
        terminateSafely(ws);
        removeClient();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        terminateSafely(ws);
        removeClient();
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();
    ws.on("pong", () => { alive = true; });

    if (initialState) {
      for (const message of initialState) {
        if (sendBounded(ws, message, message.type === "global_status_updated")) continue;
        removeClient();
        return false;
      }
    }
    return true;
  }

  function broadcast(message: WsMessage, supplemental = false) {
    for (const [ws, removeClient] of clients) {
      if (!sendBounded(ws, message, supplemental)) removeClient();
    }
  }

  function clientCount(): number {
    return clients.size;
  }

  function close() {
    for (const [socket, remove] of clients) {
      remove();
      terminateSafely(socket);
    }
  }

  return { addClient, broadcast, clientCount, close };
}
