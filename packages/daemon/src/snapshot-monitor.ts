import type { Task, WsMessage } from "@coding-lights/shared";
import type { UiSnapshot } from "./services.js";
export { globalColorForProjects } from "./state/store.js";
export type { UiSnapshot } from "./services.js";

export const TIME_DERIVED_SNAPSHOT_INTERVAL_MS = 30_000;

export interface SnapshotMonitorScheduler {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export interface TimeDerivedSnapshotMonitor {
  clientConnected(initialSnapshot?: UiSnapshot): void;
  clientDisconnected(): void;
  observe(snapshot: UiSnapshot): void;
  refresh(snapshot?: UiSnapshot): void;
  stop(): void;
}

interface SnapshotMonitorOptions {
  intervalMs?: number;
  readSnapshot?: () => UiSnapshot | undefined;
  publish?: (message: WsMessage) => void;
  scheduler?: SnapshotMonitorScheduler;
  onError?: (error: unknown) => void;
}

const defaultScheduler: SnapshotMonitorScheduler = {
  setTimeout(callback, delayMs) {
    return setTimeout(callback, delayMs);
  },
  clearTimeout(timer) {
    clearTimeout(timer);
  },
};

export function snapshotMessage(snapshot: UiSnapshot): Extract<WsMessage, { type: "projects_snapshot" }> {
  return {
    type: "projects_snapshot",
    ...(snapshot.monitoring_incomplete ? { monitoring_incomplete: true as const } : {}),
    ...(snapshot.monitoring_reasons?.length ? { monitoring_reasons: snapshot.monitoring_reasons } : {}),
    tools: snapshot.tools, projects: snapshot.projects, quotas: snapshot.quotas,
    ...(snapshot.toolStates?.length ? { tool_states: snapshot.toolStates } : {}),
    daemon_epoch: snapshot.daemon_epoch, revision: snapshot.revision, global_color: snapshot.globalColor,
  };
}

export function snapshotSignature(snapshot: UiSnapshot): string {
  if (snapshot.revision !== undefined) return String(snapshot.revision);
  return JSON.stringify({
    tools: snapshot.tools, quotas: snapshot.quotas,
    ...(snapshot.toolStates?.length ? { tool_states: snapshot.toolStates } : {}),
    monitoring_incomplete: snapshot.monitoring_incomplete,
    ...(snapshot.monitoring_reasons?.length ? { monitoring_reasons: snapshot.monitoring_reasons } : {}),
    global_color: snapshot.globalColor,
    projects: snapshot.projects
      .map((project) => ({
        project_id: project.project_id,
        project_name: project.project_name,
        current_status: project.current_status,
        current_color: project.current_color,
        last_message: project.last_message,
        tasks: project.tasks
          .map(visibleTaskState)
          .sort((left, right) => taskKey(left).localeCompare(taskKey(right))),
      }))
      .sort((left, right) => left.project_id.localeCompare(right.project_id)),
  });
}

export function createTimeDerivedSnapshotMonitor(
  options: SnapshotMonitorOptions = {},
): TimeDerivedSnapshotMonitor {
  const intervalMs = Number.isFinite(options.intervalMs) && (options.intervalMs ?? 0) > 0
    ? Math.floor(options.intervalMs as number)
    : TIME_DERIVED_SNAPSHOT_INTERVAL_MS;
  const readSnapshot = options.readSnapshot ?? (() => undefined);
  const publish = options.publish ?? (() => undefined);
  const scheduler = options.scheduler ?? defaultScheduler;
  let activeClients = 0;
  let currentSignature: string | undefined;
  let currentHealth: "running" | "degraded" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const publishHealth = (health: "running" | "degraded") => {
    if (currentHealth === health) return;
    currentHealth = health;
    publish(health === "running"
      ? { type: "health_updated", status: "running", state_store: "memory" }
      : { type: "health_updated", status: "degraded", state_store: "memory" });
  };

  const markReadFailure = (error?: unknown) => {
    if (currentHealth === "degraded" && currentSignature === undefined) return;
    currentSignature = undefined;
    if (error !== undefined) options.onError?.(error);
    publishHealth("degraded");
  };

  const applySuccessfulRead = (snapshot: UiSnapshot) => {
    const nextSignature = snapshotSignature(snapshot);
    const recovering = currentSignature === undefined && currentHealth === "degraded";
    if (recovering || (currentSignature !== undefined && nextSignature !== currentSignature)) {
      publish(snapshotMessage(snapshot));
    }
    currentSignature = nextSignature;
    publishHealth(snapshot.monitoring_incomplete ? "degraded" : "running");
  };

  const clearScheduledTick = () => {
    if (timer === undefined) return;
    scheduler.clearTimeout(timer);
    timer = undefined;
  };

  const scheduleNextTick = () => {
    if (stopped || activeClients === 0 || timer !== undefined) return;
    timer = scheduler.setTimeout(runTick, intervalMs);
    timer.unref?.();
  };

  const refresh = (knownSnapshot?: UiSnapshot) => {
    if (stopped || activeClients === 0) return;
    try {
      const snapshot = knownSnapshot ?? readSnapshot();
      if (snapshot) applySuccessfulRead(snapshot);
      else markReadFailure();
    } catch (error) {
      markReadFailure(error);
    }
  };

  const runTick = () => {
    timer = undefined;
    refresh();
    scheduleNextTick();
  };

  return {
    refresh,
    clientConnected(initialSnapshot) {
      if (stopped) return;
      const hadClients = activeClients > 0;
      activeClients += 1;
      if (hadClients) {
        if (initialSnapshot) applySuccessfulRead(initialSnapshot);
        else markReadFailure();
        return;
      }
      currentSignature = initialSnapshot ? snapshotSignature(initialSnapshot) : undefined;
      currentHealth = initialSnapshot && !initialSnapshot.monitoring_incomplete ? "running" : "degraded";
      scheduleNextTick();
    },
    clientDisconnected() {
      if (activeClients === 0) return;
      activeClients -= 1;
      if (activeClients > 0) return;
      clearScheduledTick();
      currentSignature = undefined;
      currentHealth = undefined;
    },
    observe(snapshot) {
      if (stopped || activeClients === 0) return;
      if (currentHealth === "degraded") return;
      currentSignature = snapshotSignature(snapshot);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      activeClients = 0;
      currentSignature = undefined;
      currentHealth = undefined;
      clearScheduledTick();
    },
  };
}

function visibleTaskState(task: Task) {
  return {
    task_id: task.task_id,
    project_id: task.project_id,
    agent: task.agent,
    platform: task.platform,
    current_status: task.current_status,
    current_color: task.current_color,
    last_message: task.last_message,
    cwd: task.cwd,
    terminal_tty: task.terminal_tty,
    conversation: task.conversation,
    delegated_agents: task.delegated_agents, delegated_models: task.delegated_models,
    row_kind: task.row_kind, group_label: task.group_label,
    opaque_jump_handle: task.opaque_jump_handle,
  };
}

function taskKey(task: ReturnType<typeof visibleTaskState>): string {
  return `${task.project_id}\0${task.agent}\0${task.task_id}`;
}
