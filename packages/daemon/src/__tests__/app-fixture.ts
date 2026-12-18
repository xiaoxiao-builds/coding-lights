import { EventEmitter } from "node:events";
import http from "node:http";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, expect, vi } from "vitest";
import { WebSocket } from "ws";
import { buildDaemonApp } from "../app.js";
import { createTempDirTracker, useTestRuntime } from "./event-factory.js";

export const ACCESS_TOKEN = "A".repeat(43);
export const WRONG_TOKEN = "B".repeat(43);
export const AUTHORIZATION = `Bearer ${ACCESS_TOKEN}`;
export const PRODUCTION_ORIGINS = ["tauri://localhost", "http://tauri.localhost"];
export const DEVELOPMENT_ORIGINS = ["http://localhost:5180", "http://127.0.0.1:5180"];

export function postEvent(instance: FastifyInstance, payload: object) {
  return instance.inject({
    method: "POST",
    url: "/event",
    headers: { authorization: AUTHORIZATION, "content-type": "application/json" },
    payload,
  });
}

export function useDaemonAppTestHarness() {
  const tracker = createTempDirTracker("daemon app test resources");
  let app: FastifyInstance | undefined;

  const services = useTestRuntime();

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  afterAll(async () => {
    const cleanupErrors: unknown[] = [];
    if (app) {
      try {
        await app.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      app = undefined;
    }
    try {
      tracker.cleanup();
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, "Failed to clean up daemon app test resources");
    }
  });

  async function createApp(
    options: boolean | { allowDevelopmentOrigins?: boolean; timeDerivedSnapshotIntervalMs?: number } = false,
  ): Promise<FastifyInstance> {
    if (app) {
      await app.close();
      app = undefined;
      services.restart();
    }
    const normalized = typeof options === "boolean"
      ? { allowDevelopmentOrigins: options }
      : options;
    app = await buildDaemonApp({
      runtime: services.runtime(),
      logger: false,
      accessToken: ACCESS_TOKEN,
      ...normalized,
    });
    return app;
  }

  async function closeApp(): Promise<void> {
    if (app) {
      await app.close();
      app = undefined;
      services.restart();
    }
  }

  function observeBroadcasts() {
    const probe = new BroadcastProbe();
    expect(services.runtime().websocket.addClient(probe as unknown as WebSocket)).toBe(true);
    return probe;
  }

  return { ...services, observeBroadcasts, createApp, closeApp, postEvent, makeTempDir: tracker.makeTempDir };
}

export interface WebSocketCheck {
  status: number;
  protocol?: string;
}

export class BroadcastProbe extends EventEmitter {
  readonly OPEN = 1;
  readyState: number = this.OPEN;
  bufferedAmount = 0;
  readonly sent: string[] = [];

  send(value: string): void {
    this.sent.push(value);
  }

  ping(): void {}

  close(): void {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.emit("close");
  }

  terminate(): void {
    this.close();
  }
}

export async function websocketStatus(options: {
  origin?: string;
  token?: string;
  allowDevelopmentOrigins?: boolean;
  includeBaseProtocol?: boolean;
} = {}): Promise<WebSocketCheck> {
  const instance = await buildDaemonApp({
    logger: false,
    accessToken: ACCESS_TOKEN,
    allowDevelopmentOrigins: options.allowDevelopmentOrigins,
  });
  const protocols = options.includeBaseProtocol === false ? [] : ["coding-lights"];
  if (options.token) protocols.push(`coding-lights.auth.${options.token}`);

  try {
    const address = await instance.listen({ host: "127.0.0.1", port: 0 });
    return await new Promise<WebSocketCheck>((resolve, reject) => {
      const request = http.request(`${address}/stream`, {
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": Buffer.from("coding-lights-ws").toString("base64"),
          "Sec-WebSocket-Protocol": protocols.join(", "),
          ...(options.origin ? { Origin: options.origin } : {}),
        },
      });
      const timeout = setTimeout(() => {
        request.destroy();
        reject(new Error("WebSocket access check timed out"));
      }, 3000);
      request.once("response", (response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        response.once("end", () => {
          clearTimeout(timeout);
          request.destroy();
          resolve({ status });
        });
      });
      request.once("upgrade", (response, socket) => {
        clearTimeout(timeout);
        const protocol = response.headers["sec-websocket-protocol"];
        socket.destroy();
        resolve({ status: 101, protocol: typeof protocol === "string" ? protocol : undefined });
      });
      request.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      request.end();
    });
  } finally {
    await instance.close();
  }
}

export async function websocketProjectSnapshot(address: string, projectId: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(
      `${address.replace(/^http/u, "ws")}/stream`,
      ["coding-lights", `coding-lights.auth.${ACCESS_TOKEN}`],
      { headers: { Origin: "tauri://localhost" } },
    );
    const timeout = setTimeout(() => {
      socket.terminate();
      reject(new Error("WebSocket project snapshot timed out"));
    }, 3000);
    socket.on("message", (data) => {
      const message = data.toString();
      if (!message.includes(projectId)) return;
      clearTimeout(timeout);
      socket.close();
      resolve(message);
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

export function projectsSnapshotProject(
  message: Record<string, unknown>,
  projectId: string,
): Record<string, unknown> | undefined {
  if (message.type !== "projects_snapshot" || !Array.isArray(message.projects)) return undefined;
  const project = message.projects.find((candidate) => (
    typeof candidate === "object"
    && candidate !== null
    && "project_id" in candidate
    && candidate.project_id === projectId
  ));
  return typeof project === "object" && project !== null
    ? project as Record<string, unknown>
    : undefined;
}

export function projectsSnapshotStatus(
  message: Record<string, unknown>,
  projectId: string,
): string | undefined {
  const project = projectsSnapshotProject(message, projectId);
  if (!project || !("current_status" in project)) return undefined;
  return typeof project.current_status === "string" ? project.current_status : undefined;
}

export function projectsSnapshotOmits(
  message: Record<string, unknown>,
  projectId: string,
): boolean {
  return message.type === "projects_snapshot"
    && Array.isArray(message.projects)
    && projectsSnapshotProject(message, projectId) === undefined;
}
