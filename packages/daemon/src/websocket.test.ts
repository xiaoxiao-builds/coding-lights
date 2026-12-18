import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsMessage } from "@coding-lights/shared";
import type { WebSocket } from "ws";
import {
  MAX_WEBSOCKET_BUFFERED_BYTES,
  MAX_WEBSOCKET_CLIENTS,
  createWebsocketHub,
} from "./websocket.js";

class FakeWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  sent: string[] = [];
  closedWith: [number, string] | null = null;
  terminated = false;
  throwOnSend = false;
  throwOnPing = false;
  throwOnClose = false;
  throwOnTerminate = false;

  send(value: string): void {
    if (this.throwOnSend) throw new Error("send failed");
    this.sent.push(value);
  }

  ping(): void {
    if (this.throwOnPing) throw new Error("ping failed");
  }

  close(code: number, reason: string): void {
    if (this.throwOnClose) throw new Error("close failed");
    this.closedWith = [code, reason];
    this.readyState = 3;
    this.emit("close");
  }

  terminate(): void {
    if (this.throwOnTerminate) throw new Error("terminate failed");
    this.terminated = true;
    this.readyState = 3;
    this.emit("close");
  }
}

let hub: ReturnType<typeof createWebsocketHub>;
beforeEach(() => { hub = createWebsocketHub(); });
const sockets: FakeWebSocket[] = [];

function connect(): FakeWebSocket {
  const socket = new FakeWebSocket();
  sockets.push(socket);
  return socket;
}

afterEach(() => {
  for (const socket of sockets.splice(0)) {
    socket.throwOnClose = false;
    socket.throwOnTerminate = false;
    if (socket.readyState === socket.OPEN) socket.close(1000, "test cleanup");
  }
  expect(hub.clientCount()).toBe(0);
  hub.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("bounded current WebSocket clients", () => {
  it("refuses clients beyond the small single-user window set", () => {
    for (let index = 0; index < MAX_WEBSOCKET_CLIENTS; index += 1) {
      expect(hub.addClient(connect() as unknown as WebSocket)).toBe(true);
    }
    const rejected = connect();

    expect(hub.addClient(rejected as unknown as WebSocket)).toBe(false);
    expect(hub.clientCount()).toBe(MAX_WEBSOCKET_CLIENTS);
    expect(rejected.closedWith?.[0]).toBe(1013);
  });

  it("terminates a slow client instead of buffering snapshots without bound", () => {
    const socket = connect();
    socket.bufferedAmount = MAX_WEBSOCKET_BUFFERED_BYTES + 1;
    expect(hub.addClient(socket as unknown as WebSocket)).toBe(true);

    hub.broadcast({ type: "global_status_updated", global_color: "green" });

    expect(socket.terminated).toBe(true);
    expect(socket.sent).toEqual([]);
    expect(hub.clientCount()).toBe(0);
  });

  it("counts UTF-8 bytes at the exact remaining budget for snapshots and stale notices", () => {
    const socket = connect();
    const frame: WsMessage = {
      type: "projects_snapshot", tools: [], global_color: "green", daemon_epoch: "a".repeat(32), revision: 7,
      projects: [{ project_id: "p", project_name: "中文".repeat(150), tasks: [], current_status: "running", current_color: "green" }],
    };
    const data = JSON.stringify(frame);
    const stale = JSON.stringify({ type: "snapshot_stale", daemon_epoch: frame.daemon_epoch, revision: frame.revision });
    socket.bufferedAmount = MAX_WEBSOCKET_BUFFERED_BYTES - Buffer.byteLength(data);
    expect(hub.addClient(socket as unknown as WebSocket, [frame])).toBe(true);
    expect(socket.sent).toEqual([data]);
    socket.bufferedAmount++;
    hub.broadcast(frame);
    expect(socket.sent.at(-1)).toBe(stale);
    socket.bufferedAmount = MAX_WEBSOCKET_BUFFERED_BYTES - Buffer.byteLength(stale);
    hub.broadcast(frame);
    expect(socket.sent).toEqual([data, stale, stale]);
    expect(socket.terminated).toBe(false);
    socket.bufferedAmount++;
    hub.broadcast(frame);
    expect(socket.terminated).toBe(true);
    expect(hub.clientCount()).toBe(0);
  });

  it("removes clients even when send and terminate both throw", () => {
    const socket = connect();
    socket.throwOnSend = true;
    socket.throwOnTerminate = true;
    expect(hub.addClient(socket as unknown as WebSocket)).toBe(true);

    expect(() => {
      hub.broadcast({ type: "global_status_updated", global_color: "green" });
    }).not.toThrow();
    expect(hub.clientCount()).toBe(0);
  });

  it("stops only the closing hub's heartbeat and does not disconnect twice", () => {
    vi.useFakeTimers();
    const other = createWebsocketHub();
    const first = connect();
    const second = connect();
    const disconnected = vi.fn();
    const firstPing = vi.spyOn(first, "ping");
    const secondPing = vi.spyOn(second, "ping");
    hub.addClient(first as unknown as WebSocket, [], disconnected);
    other.addClient(second as unknown as WebSocket);
    hub.close();
    hub.close();
    vi.advanceTimersByTime(30_000);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(firstPing).not.toHaveBeenCalled();
    expect(secondPing).toHaveBeenCalledOnce();
    other.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("contains heartbeat close races without crashing or retaining clients", () => {
    vi.useFakeTimers();
    const socket = connect();
    socket.throwOnPing = true;
    socket.throwOnTerminate = true;
    expect(hub.addClient(socket as unknown as WebSocket)).toBe(true);

    expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
    expect(hub.clientCount()).toBe(0);
  });
});
