import { describe, expect, it } from "vitest";
import type { ApiResponse, Project } from "@coding-lights/shared";
import type { HealthResult } from "./services.js";
import {
  attachStreamClient,
  initialStreamState,
} from "./routes.js";
import {
  createTimeDerivedSnapshotMonitor,
  type SnapshotMonitorScheduler,
} from "./snapshot-monitor.js";

const HEALTHY: ApiResponse<HealthResult> = {
  ok: true,
  data: { status: "running", state_store: "memory" },
};

const PROJECT: Project = {
  project_id: "health-contract",
  project_name: "Health Contract",
  current_status: "running",
  current_color: "green",
  tasks: [],
};

const SNAPSHOT = { tools: [], projects: [PROJECT], quotas: [], globalColor: "green" as const };

describe("initial WebSocket health contract", () => {
  it("sends the effective state followed by explicit running health", () => {
    const state = initialStreamState(SNAPSHOT, HEALTHY);

    expect(state.snapshot).toEqual({ tools: [], projects: [PROJECT], quotas: [], globalColor: "green" });
    expect(state.messages.map((message) => message.type)).toEqual([
      "projects_snapshot",
      "health_updated",
    ]);
    expect(state.messages.at(-1)).toEqual({
      type: "health_updated",
      status: "running",
      state_store: "memory",
    });
  });

  it.each([
    [undefined, HEALTHY],
    [
      SNAPSHOT,
      {
        ok: false,
        error: "State unavailable",
        data: { status: "degraded", state_store: "memory" },
      } satisfies ApiResponse<HealthResult>,
    ],
  ])("never substitutes an empty green snapshot for a failed read", (projects, health) => {
    const state = initialStreamState(projects, health);

    expect(state.snapshot).toBeUndefined();
    expect(state.messages).toEqual([
      { type: "health_updated", status: "degraded", state_store: "memory" },
    ]);
  });

  it("starts monitoring only for an accepted client and stops after disconnect", () => {
    const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
    const scheduler: SnapshotMonitorScheduler = {
      setTimeout(callback) {
        const timer = { unref() {} } as unknown as ReturnType<typeof setTimeout>;
        callbacks.set(timer, callback);
        return timer;
      },
      clearTimeout(timer) {
        callbacks.delete(timer);
      },
    };
    const monitor = createTimeDerivedSnapshotMonitor({ scheduler });
    const state = initialStreamState(SNAPSHOT, HEALTHY);

    expect(attachStreamClient(
      {} as never,
      state,
      monitor,
      () => false,
    )).toBe(false);
    expect(callbacks.size).toBe(0);

    let disconnect: (() => void) | undefined;
    expect(attachStreamClient(
      {} as never,
      state,
      monitor,
      (_socket, _messages, onDisconnect) => {
        disconnect = onDisconnect;
        return true;
      },
    )).toBe(true);
    expect(callbacks.size).toBe(1);

    disconnect?.();
    expect(callbacks.size).toBe(0);
    monitor.stop();
  });

  it("balances a client that disconnects synchronously during acceptance", () => {
    const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
    const monitor = createTimeDerivedSnapshotMonitor({
      scheduler: {
        setTimeout(callback) {
          const timer = { unref() {} } as unknown as ReturnType<typeof setTimeout>;
          callbacks.set(timer, callback);
          return timer;
        },
        clearTimeout(timer) {
          callbacks.delete(timer);
        },
      },
    });
    const state = initialStreamState(SNAPSHOT, HEALTHY);

    expect(attachStreamClient(
      {} as never,
      state,
      monitor,
      (_socket, _messages, onDisconnect) => {
        onDisconnect?.();
        return true;
      },
    )).toBe(true);
    expect(callbacks.size).toBe(0);
    monitor.stop();
  });
});
