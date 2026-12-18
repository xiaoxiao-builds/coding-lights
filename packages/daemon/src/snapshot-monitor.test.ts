import { describe, expect, it, vi } from "vitest";
import type { Project, WsMessage } from "@coding-lights/shared";
import {
  createTimeDerivedSnapshotMonitor,
  globalColorForProjects,
  snapshotSignature,
  type SnapshotMonitorScheduler,
  type UiSnapshot,
} from "./snapshot-monitor.js";

class ManualScheduler implements SnapshotMonitorScheduler {
  readonly callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
  readonly unref = vi.fn();

  setTimeout(callback: () => void): ReturnType<typeof setTimeout> {
    const timer = { unref: this.unref } as unknown as ReturnType<typeof setTimeout>;
    this.callbacks.set(timer, callback);
    return timer;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    this.callbacks.delete(timer);
  }

  runNext(): void {
    expect(this.callbacks.size).toBe(1);
    const [timer, callback] = [...this.callbacks.entries()][0];
    this.callbacks.delete(timer);
    callback();
  }
}

function project(
  status: string,
  overrides: Partial<Project> = {},
): Project {
  return {
    project_id: "energy-project",
    project_name: "Energy Project",
    current_status: status,
    current_color: status === "waiting_confirm" ? "yellow" : "green",
    last_message: status,
    updated_at: "2026-01-01T00:00:00.000Z",
    tasks: [{
      row_kind: "session", opaque_jump_handle: "a".repeat(64), task_id: "energy-task",
      project_id: "energy-project",
      agent: "codex-desktop",
      platform: "macos",
      current_status: status,
      current_color: status === "waiting_confirm" ? "yellow" : "green",
      last_message: status,
      cwd: "/tmp/energy-project",
      updated_at: "2026-01-01T00:00:00.000Z",
    }],
    ...overrides,
  };
}

describe("time-derived WebSocket snapshot monitor", () => {
  it("broadcasts Claude display-name and lineage changes without lifecycle changes", () => {
    const base = project("running");
    const snapshot = (value: Project): UiSnapshot => ({projects: [value], tools: [], globalColor: "green"});
    const original = snapshotSignature(snapshot(base));
    base.tasks[0]!.conversation = {id: "local_00000009-0000-4000-8000-000000000009", title: "Main conversation"};
    const named = snapshotSignature(snapshot(base));
    expect(named).not.toBe(original);
    base.tasks[0]!.conversation = {id: "local_00000009-0000-4000-8000-000000000009",
      title: "Review branch", parent_title: "Main conversation", relation: "side_session",
      parent_id: "local_00000006-0000-4000-8000-000000000006",
    };
    expect(snapshotSignature(snapshot(base))).not.toBe(named);
    delete base.tasks[0]!.conversation;
    expect(snapshotSignature(snapshot(base))).toBe(original);
    expect(base.tasks[0]!.current_status).toBe("running");
  });
  it("aggregates global color from the same effective project snapshot", () => {
    expect(globalColorForProjects([])).toBe("green");
    expect(globalColorForProjects([
      project("idle"),
      project("waiting_confirm", { project_id: "attention-project" }),
    ])).toBe("yellow");
    expect(globalColorForProjects([
      project("waiting_confirm"),
      project("failed", { project_id: "failed-project", current_color: "red" }),
    ])).toBe("red");
    expect(globalColorForProjects([], [{platform: "codex-desktop", status: "quota_blocked", blocked: true, windows: []}])).toBe("red");
    expect(globalColorForProjects([], [{platform: "codex-desktop", status: "quota_limited", windows: [{key: "seven_day", remaining_percent: 9}]}])).toBe("green");
  });

  it("includes raw quota changes in the visible signature without task changes", () => {
    const projects = [project("running")];
    const sample = (remaining_percent: number): UiSnapshot => ({
      projects, tools: [], globalColor: "green", quotas: [{platform: "claude-code", status: "normal", windows: [{key: "five_hour", remaining_percent}]}],
    });
    expect(snapshotSignature(sample(75))).not.toBe(snapshotSignature(sample(60)));
    expect(projects[0].tasks[0]?.current_color).toBe("green");
  });

  it("ignores liveness timestamps and internal ordering in the visible signature", () => {
    const first: UiSnapshot = {
      tools: [], globalColor: "green",
      projects: [
        project("running"),
        project("idle", {
          project_id: "another-project",
          project_name: "Another Project",
          tasks: [
            { ...project("idle").tasks[0], task_id: "task-b", updated_at: "2026-01-01T00:00:00Z" },
            { ...project("idle").tasks[0], task_id: "task-a", updated_at: "2026-01-01T00:00:00Z" },
          ],
        }),
      ],
    };
    const second: UiSnapshot = {
      tools: [], globalColor: "green",
      projects: [
        {
          ...first.projects[1],
          updated_at: "2026-01-02T00:00:00Z",
          tasks: [...first.projects[1].tasks].reverse().map((task) => ({
            ...task,
            updated_at: "2026-01-02T00:00:00Z",
          })),
        },
        {
          ...first.projects[0],
          updated_at: "2026-01-02T00:00:00Z",
          tasks: first.projects[0].tasks.map((task) => ({
            ...task,
            updated_at: "2026-01-02T00:00:00Z",
          })),
        },
      ],
    };

    expect(snapshotSignature(second)).toBe(snapshotSignature(first));
  });

  it("works only with clients and publishes each derived visible change once", () => {
    const scheduler = new ManualScheduler();
    const publish = vi.fn<(message: WsMessage) => void>();
    let current: UiSnapshot = { projects: [project("running")], tools: [], globalColor: "green" };
    const readSnapshot = vi.fn(() => current);
    const monitor = createTimeDerivedSnapshotMonitor({
      intervalMs: 30_000,
      readSnapshot,
      publish,
      scheduler,
    });

    expect(scheduler.callbacks.size).toBe(0);
    expect(readSnapshot).not.toHaveBeenCalled();

    monitor.clientConnected(current);
    expect(scheduler.callbacks.size).toBe(1);
    expect(scheduler.unref).toHaveBeenCalledTimes(1);

    scheduler.runNext();
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    expect(scheduler.callbacks.size).toBe(1);

    current = {
      projects: [project("idle", {
        last_message: "工具当前空闲",
        tasks: [{
          ...project("idle").tasks[0],
          last_message: "工具当前空闲",
        }],
      })],
      tools: [], globalColor: "green",
    };
    scheduler.runNext();
    expect(publish.mock.calls.map(([message]) => message.type)).toEqual([
      "projects_snapshot",
    ]);

    publish.mockClear();
    scheduler.runNext();
    expect(publish).not.toHaveBeenCalled();

    current = {
      ...current,
      quotas: [{platform: "codex-desktop", status: "normal", windows: [{key: "five_hour", remaining_percent: 76}]}],
    };
    monitor.observe(current);
    scheduler.runNext();
    expect(publish).not.toHaveBeenCalled();

    current = {
      ...current,
      quotas: [],
    };
    scheduler.runNext();
    expect(publish.mock.calls.map(([message]) => message.type)).toEqual([
      "projects_snapshot",
    ]);

    publish.mockClear();
    current = { projects: [], tools: [], globalColor: "green" };
    scheduler.runNext();
    expect(publish).toHaveBeenCalledWith({ type: "projects_snapshot", tools: [], global_color: "green", projects: [] });

    monitor.clientDisconnected();
    expect(scheduler.callbacks.size).toBe(0);
    monitor.stop();
  });

  it("publishes incomplete data once and keeps existing rows until recovery", () => {
    const initial: UiSnapshot = { projects: [project("running")], tools: [], globalColor: "green", revision: 1 };
    const incomplete: UiSnapshot = { ...initial, revision: 2, monitoring_incomplete: true, globalColor: "red" };
    const sent: WsMessage[] = [];
    const monitor = createTimeDerivedSnapshotMonitor({ publish: message => sent.push(message) });
    monitor.clientConnected(initial);
    monitor.refresh(incomplete);
    monitor.refresh(incomplete);
    expect(sent).toMatchObject([
      { type: "projects_snapshot", monitoring_incomplete: true, global_color: "red", projects: initial.projects },
      { type: "health_updated", status: "degraded" },
    ]);
    monitor.refresh({ ...initial, revision: 3 });
    expect(sent.slice(2)).toMatchObject([
      { type: "projects_snapshot", global_color: "green", revision: 3 },
      { type: "health_updated", status: "running" },
    ]);
    monitor.stop();
  });

  it("publishes one degraded transition and restores snapshot before health exactly once", () => {
    const scheduler = new ManualScheduler();
    const publish = vi.fn<(message: WsMessage) => void>();
    const onError = vi.fn();
    const initial: UiSnapshot = { projects: [project("running")], tools: [], globalColor: "green" };
    let current: UiSnapshot | Error = initial;
    const readSnapshot = vi.fn<() => UiSnapshot>(() => {
      if (current instanceof Error) throw current;
      return current;
    });
    const monitor = createTimeDerivedSnapshotMonitor({
      readSnapshot,
      publish,
      scheduler,
      onError,
    });

    monitor.clientConnected(initial);
    expect(scheduler.callbacks.size).toBe(1);

    current = new Error("temporary read failure");
    scheduler.runNext();
    expect(onError).toHaveBeenCalledOnce();
    expect(publish.mock.calls.map(([message]) => message)).toEqual([
      { type: "health_updated", status: "degraded", state_store: "memory" },
    ]);
    expect(scheduler.callbacks.size).toBe(1);

    scheduler.runNext();
    expect(onError).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledTimes(1);

    current = initial;
    scheduler.runNext();
    expect(publish.mock.calls.map(([message]) => message)).toEqual([
      { type: "health_updated", status: "degraded", state_store: "memory" },
      { type: "projects_snapshot", tools: [], global_color: "green", projects: initial.projects },
      { type: "health_updated", status: "running", state_store: "memory" },
    ]);

    scheduler.runNext();
    expect(publish).toHaveBeenCalledTimes(3);

    monitor.clientDisconnected();
    expect(scheduler.callbacks.size).toBe(0);
    monitor.clientConnected();
    expect(scheduler.callbacks.size).toBe(1);
    monitor.stop();
    expect(scheduler.callbacks.size).toBe(0);
  });
});
