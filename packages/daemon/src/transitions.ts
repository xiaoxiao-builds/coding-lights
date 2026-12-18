import { conversationIdentityForTask } from "./adapters/presentation.js";
import {
  CURRENT_STATE_LIVENESS_TIMEOUT_MS,
  CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS,
  CURRENT_TASK_LIMIT,
  type CurrentStateWatcherLease,
  DESKTOP_DORMANT_RETENTION_MS,
  newGeneration,
} from "./event-contract.js";
import { boundProcessKey, ownsProcessBinding, isWorkspaceWatcherLease,
  changedHostTurn, replacesSurface, releasesChildren, canOwnDelegation,
  currentWatcherLeaseForTask, currentStateLivenessTimeoutMs } from "./adapters/lifecycle.js";
import { desktopVisibility, isHeadlessProcessRow, isProviderPresenceTask } from "./adapters/visibility.js";
import { acknowledgementKey } from "./event-policy.js";
import type { RuntimeState } from "./runtime-state.js";
import { type TaskView, taskKey } from "./state/store.js";
import { type BackgroundState, type ExecutionOrder, type TurnOrder } from "./state/turn-table.js";
import {
  type DelegationOrigin,
  type OrchestratorAgent,
  type SignalColor,
  isExtensionTool,
  statusToColor,
} from "@coding-lights/shared";

export function createTransitions(state: RuntimeState["state"]) {
  function currentProcessPresenceIsLive(
    processTaskId: string,
    platform: string,
    terminalTty: string,
    now: number,
  ): boolean {
    const processTask = state.get(boundProcessKey(processTaskId));
    if (
      !processTask || !ownsProcessBinding(processTask)
      || processTask.current_status.toLowerCase() === "inactive"
      || processTask.platform !== platform
      || processTask.terminal_tty !== terminalTty
    ) {
      return false;
    }
    const ageMs = now - processTask.observedAtMs;
    return (ageMs >= 0 && ageMs <= CURRENT_STATE_LIVENESS_TIMEOUT_MS)
      || currentWatcherLeaseIsHealthy(processTask, now);
  }

  function currentTaskForEvent(projectId: string, taskId: string, agent: string): TaskView | undefined {
    const candidate = state.get(taskKey(projectId, taskId, agent));
    if (!candidate) return undefined;
    if (taskId === "unknown" && candidate.project_id !== projectId) return undefined;
    return candidate;
  }

  function upsertCurrentTask(input: {
    previousTask?: TaskView;
    projectId: string;
    projectName: string;
    taskId: string;
    agent: string;
    source: string;
    platform: string;
    status: string;
    color: SignalColor;
    message: string;
    cwd: string;
    terminalTty: string;
    clientSurface?: "terminal" | "desktop" | "unknown";
    desktopHostId?: string;
    sidebarProjectId?: string;
    linkedProcessTaskId?: string;
    completionId?: string;
    replyStamp?: string;
    backgroundState?: BackgroundState;
    dormantSinceMs?: number;
    orchestratorAgent?: OrchestratorAgent;
    delegationOrigin?: DelegationOrigin;
    executionOrder?: ExecutionOrder;
    turnOrder?: TurnOrder;
    changedAtMs?: number;
  }): { accepted: boolean; changed: boolean } {
    const key = taskKey(input.projectId, input.taskId, input.agent);
    const existing = input.previousTask;
    if (!existing && state.size >= CURRENT_TASK_LIMIT) {
      return { accepted: false, changed: false };
    }
    const authoritativeSurfaceSource = replacesSurface(input.source);
    const nextCwd = authoritativeSurfaceSource ? input.cwd : input.cwd || existing?.cwd || "";
    const nextTerminalTty = authoritativeSurfaceSource ? input.terminalTty : input.terminalTty || existing?.terminal_tty || "";
    const nextClientSurface = authoritativeSurfaceSource ? input.clientSurface : input.clientSurface || existing?.clientSurface;
    // Missing metadata revokes navigation: never keep a stale host binding.
    const nextDesktopHostId = input.clientSurface === "desktop"
      ? input.desktopHostId : undefined;
    const nextSidebarProjectId = nextClientSurface === "desktop"
      ? input.sidebarProjectId : undefined;
    const nextLinkedProcessTaskId = input.linkedProcessTaskId || "";
    const changed = !existing
      || existing.project_id !== input.projectId
      || changedHostTurn(existing, input.source, input.turnOrder, input.executionOrder)
      || existing.turnOrder?.processInstance !== input.turnOrder?.processInstance
      || existing.ownerSource !== input.source
      || (existing.platform || "") !== input.platform
      || existing.current_status !== input.status
      || existing.current_color !== input.color
      || (existing.last_message || "") !== input.message
      || (existing.cwd || "") !== nextCwd
      || (existing.terminal_tty || "") !== nextTerminalTty
      || (existing.clientSurface || "") !== (nextClientSurface || "")
      || existing.desktopHostId !== nextDesktopHostId
      || existing.sidebarProjectId !== nextSidebarProjectId
      || (existing.linkedProcessTaskId || "") !== nextLinkedProcessTaskId
      || existing.replyStamp !== input.replyStamp
      || (existing.completionId || "") !== (input.completionId || "")
      || (existing.backgroundState ?? "clean_empty") !== (input.backgroundState ?? "clean_empty")
      || existing.dormantSinceMs !== input.dormantSinceMs
      || existing.orchestratorAgent !== input.orchestratorAgent
      || existing.delegationOrigin !== input.delegationOrigin;
    const now = Date.now();
    const releasesDelegatedChildren = releasesChildren(input.source, input.status);
    if (!changed && existing) {
      existing.observedAtMs = now;
      existing.turnOrder = input.turnOrder;
      existing.executionOrder = input.executionOrder;
      const projectChanged = state.projects.get(input.projectId)?.project_name !== input.projectName
        || Boolean(input.cwd && state.projects.get(input.projectId)?.repo_path !== input.cwd);
      const accepted = setCurrentTaskWithoutEviction(key, existing, releasesDelegatedChildren, input.projectName);
      return {accepted, changed: accepted && projectChanged};
    }

    const nextGeneration = newGeneration();
    const accepted = setCurrentTaskWithoutEviction(key, {
      task_id: input.taskId,
      project_id: input.projectId,
      agent: input.agent,
      ownerSource: input.source,
      platform: input.platform,
      current_status: input.status,
      current_color: input.color,
      last_message: input.message,
      cwd: nextCwd || undefined,
      terminal_tty: nextTerminalTty || undefined,
      clientSurface: nextClientSurface,
      desktopHostId: nextDesktopHostId,
      sidebarProjectId: nextSidebarProjectId,
      linkedProcessTaskId: nextLinkedProcessTaskId || undefined,
      completionId: input.completionId,
      replyStamp: input.replyStamp,
      backgroundState: input.backgroundState,
      dormantSinceMs: input.dormantSinceMs,
      orchestratorAgent: input.orchestratorAgent,
      delegationOrigin: input.delegationOrigin,
      delegationReleased: existing?.delegationReleased,
      turnOrder: input.turnOrder,
      executionOrder: input.executionOrder,
      generation: nextGeneration,
      changedAtMs: input.changedAtMs ?? now,
      observedAtMs: now,
    }, releasesDelegatedChildren, input.projectName);
    if (!accepted) return { accepted: false, changed: false };
    return { accepted: true, changed: true };
  }

  function retireCurrentTask(projectId: string, taskId: string, agent: string): boolean {
    const key = taskKey(projectId, taskId, agent);
    return state.commit({kind: "retire", key});
  }

  function pruneStaleCurrentState(now = Date.now()): boolean {
    let retired = false;
    pruneExpiredCurrentWatcherLeases(now);
    for (const [processTaskId, binding] of state.sessions.processFences) {
      if (binding.switchCapacityReached) continue;
      const ageMs = now - binding.observedAtMs;
      if (ageMs >= 0 && ageMs <= CURRENT_STATE_LIVENESS_TIMEOUT_MS) continue;
      if (currentProcessPresenceIsLive(
        processTaskId,
        binding.platform,
        binding.terminalTty,
        now,
      )) continue;
      state.sessions.processFences.delete(processTaskId);
      state.sessions.retiredOwners.delete(processTaskId);
    }
    for (const [processTaskId, retired] of state.sessions.retiredOwners) {
      if (state.sessions.processFences.has(processTaskId)) continue;
      const current = retired.filter((candidate) => (
        now - candidate.observedAtMs <= CURRENT_STATE_LIVENESS_TIMEOUT_MS
        || currentProcessPresenceIsLive(
          processTaskId,
          candidate.platform,
          candidate.terminalTty,
          now,
        )
      ));
      if (current.length === 0) {
        state.sessions.retiredOwners.delete(processTaskId);
      } else if (current.length !== retired.length) {
        state.sessions.retiredOwners.set(processTaskId, current);
      }
    }
    for (const [key, task] of state) {
      const green = statusToColor(task.current_status) === "green";
      const dormantAgeMs = task.dormantSinceMs === undefined
        ? undefined : now - task.dormantSinceMs;
      const keep = green && task.dormantSinceMs !== undefined
        ? dormantAgeMs !== undefined && dormantAgeMs >= 0
          && dormantAgeMs < DESKTOP_DORMANT_RETENTION_MS
        : !green
          || now - task.observedAtMs <= currentStateLivenessTimeoutMs(task)
          || currentWatcherLeaseIsHealthy(task, now);
      if (keep) continue;
      retired = state.commit({kind: "retire", key}) || retired;
      if (ownsProcessBinding(task)) {
        const binding = state.sessions.processFences.get(task.task_id);
        if (!binding?.switchCapacityReached) {
          state.sessions.processFences.delete(task.task_id);
          state.sessions.retiredOwners.delete(task.task_id);
        }
      }
      const ackKey = acknowledgementKey(task.project_id, task.task_id, task.agent);
      const ack = state.turns.acknowledgements.get(ackKey);
      if (!(ack && (ack.acknowledgedCompletionId || ack.completionObservedAtMs !== undefined)
        && currentWatcherLeaseIsHealthy(task, now))) {
        state.commit({kind: "acknowledgement", key: ackKey, value: null});
      }
    }
    return retired;
  }

  function observeCurrentWatcherLease(
    watcherLease: CurrentStateWatcherLease,
    now = Date.now(),
  ): void {
    if (isWorkspaceWatcherLease(watcherLease)) {
      for (const existingLease of state.watcherLeases.keys()) {
        if (isWorkspaceWatcherLease(existingLease)) {
          state.watcherLeases.delete(existingLease);
        }
      }
    }
    state.watcherLeases.set(watcherLease, now);
  }

  function pruneExpiredCurrentWatcherLeases(now: number): void {
    for (const [watcherLease, observedAtMs] of state.watcherLeases) {
      const ageMs = now - observedAtMs;
      if (ageMs >= 0 && ageMs <= CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS) continue;
      state.watcherLeases.delete(watcherLease);
    }
  }

  function currentWatcherLeaseIsHealthy(task: TaskView, now: number): boolean {
    const watcherLease = currentWatcherLeaseForTask(task);
    if (!watcherLease) return false;
    const observedAtMs = state.watcherLeases.get(watcherLease);
    if (observedAtMs === undefined) return false;
    const ageMs = now - observedAtMs;
    return ageMs >= 0 && ageMs <= CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS;
  }

  function setCurrentTaskWithoutEviction(key: string, value: TaskView, newTurn = false, projectName?: string): boolean {
    const previous = state.sessions.get(key);
    const executor = Boolean(value.delegationOrigin || value.delegationReleased || isHeadlessProcessRow(value));
    const visibility = desktopVisibility(value);
    const canParent = !executor && canOwnDelegation(value.project_id);
    return state.commit({kind: "observe", row: value, facts: {
      independentPresence: isExtensionTool(value.agent),
      presenceOnly: isProviderPresenceTask(value), presentationHost: conversationIdentityForTask(value, previous),
      isExecutor: executor, canParent, visibility, newTurn, projectName,
      opensTool: !executor && visibility === "visible" && value.clientSurface !== "unknown",
    }});
  }

  return { currentTaskForEvent, currentWatcherLeaseIsHealthy, upsertCurrentTask, retireCurrentTask,
    pruneStaleCurrentState, observeCurrentWatcherLease, setCurrentTaskWithoutEviction };
}
