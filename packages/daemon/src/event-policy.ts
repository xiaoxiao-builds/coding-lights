import { type ProcessEventPayload, isAcknowledgementEventSource, isCompletionStatus, isIdleStatus, newGeneration, normalizeCompletionId, normalizeGeneration } from "./event-contract.js";
import type { RuntimeState } from "./runtime-state.js";
import { type TaskView } from "./state/store.js";
import { type Acknowledgement } from "./state/turn-table.js";
import { isCompetingTerminalTask } from "@coding-lights/shared";
import { canBindView, canRememberView, isReplayOfViewedResult, observedReplyTime } from "./adapters/read-evidence.js";

export function acknowledgementKey(projectId: string, taskId: string, agent: string): string {
  return JSON.stringify([projectId, taskId, agent]);
}

export function setBoundedValue<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldestKey = map.keys().next().value as K | undefined;
    if (oldestKey === undefined) return;
    map.delete(oldestKey);
  }
}

export function createEventPolicy({ state, missedTasks }: RuntimeState) {
  function acknowledgementForTask(
    payload: ProcessEventPayload,
  ): Acknowledgement | undefined {
    return state.turns.acknowledgements.get(
      acknowledgementKey(payload.project_id, payload.task_id, payload.agent),
    );
  }

  // A new task in the same terminal does not change the old task's generation.
  function terminalViewIsAmbiguous(task: TaskView): boolean {
    if (!task.terminal_tty || task.clientSurface === "desktop") return false;
    if (missedTasks.incomplete) return true;
    for (const other of state.values()) {
      if (other.clientSurface !== "desktop" && isCompetingTerminalTask(task, other)) return true;
    }
    return false;
  }

  function matchesCurrentReply(
    payload: ProcessEventPayload, task: TaskView | undefined, platform: string, completionId: string | undefined,
  ): boolean {
    // A generation is mandatory. Never fill in a missing reply ID from a newer snapshot.
    const generation = normalizeGeneration(payload.expected_generation);
    return !!generation && !!task && task.project_id === payload.project_id && task.platform === platform
      && task.generation === generation
      && task.completionId === completionId && isCompletionStatus(task.current_status)
      && canBindView(payload, task)
      && !terminalViewIsAmbiguous(task);
  }

  function canAcceptCurrentAcknowledgement(payload: ProcessEventPayload): boolean {
    if (
      !isAcknowledgementEventSource(payload.source)
      || payload.status.toLowerCase() !== "confirmed"
    ) {
      return true;
    }
    const key = acknowledgementKey(payload.project_id, payload.task_id, payload.agent);
    if (state.turns.acknowledgements.has(key)) return true;
    if (!canRememberView(payload)) return true;
    return state.turns.acceptsAcknowledgement(key);
  }

  function retireAcknowledgementsOutsideProject(
    payload: ProcessEventPayload,
  ): boolean {
    let changed = false;
    for (const [key, acknowledgement] of state.turns.acknowledgements) {
      if (
        acknowledgement.projectId === payload.project_id
        || acknowledgement.taskId !== payload.task_id
        || acknowledgement.agent !== payload.agent
      ) {
        continue;
      }
      changed = state.commit({kind: "acknowledgement", key, value: null}) || changed;
    }
    return changed;
  }

  function updateCurrentAcknowledgement(
    payload: ProcessEventPayload,
    status: string,
    previousTask?: TaskView,
  ): boolean {
    const key = acknowledgementKey(payload.project_id, payload.task_id, payload.agent);
    const migratedAcknowledgementRetired = retireAcknowledgementsOutsideProject(payload);
    const normalizedStatus = status.toLowerCase();
    if (
      payload.status.toLowerCase() === "inactive"
      || isIdleStatus(payload.status)
    ) {
      return state.commit({kind: "acknowledgement", key, value: null}) || migratedAcknowledgementRetired;
    }
    if (isAcknowledgementEventSource(payload.source) && normalizedStatus !== "confirmed") {
      return migratedAcknowledgementRetired;
    }
    if (!isAcknowledgementEventSource(payload.source)) {
      // Only a replay that resolved to the already-confirmed current completion
      // may preserve suppression. Any active, idle, inactive, attention, or new
      // completion lifecycle clears it immediately.
      return normalizedStatus !== "confirmed"
        ? state.commit({kind: "acknowledgement", key, value: null}) || migratedAcknowledgementRetired
        : migratedAcknowledgementRetired;
    }

    const previous = state.turns.acknowledgements.get(key);
    const incomingCompletionId = normalizeCompletionId(payload.completion_id);
    if (!canRememberView(payload)) {
      return state.commit({kind: "acknowledgement", key, value: null}) || migratedAcknowledgementRetired;
    }
    const nextOwnerSource = payload.source || "unknown";
    const nextPlatform = payload.platform || previous?.platform;
    if (
      previous
      && (!incomingCompletionId || previous.acknowledgedCompletionId === incomingCompletionId)
      && previous.ownerSource === nextOwnerSource
      && (previous.platform || "") === (nextPlatform || "")
    ) {
      // The same acknowledged current completion is already suppressed. It is
      // neither reordered nor turned into an event/history record.
      return migratedAcknowledgementRetired;
    }
    const next = {
      projectId: payload.project_id,
      taskId: payload.task_id,
      agent: payload.agent,
      ownerSource: nextOwnerSource,
      changedAtMs: Date.now(),
      acknowledgedCompletionId: incomingCompletionId,
      replyStamp: previousTask?.replyStamp,
      ...(previousTask?.turnOrder ? {hookCompletion: true as const} : {}),
      completionObservedAtMs: observedReplyTime(payload, previousTask),
      platform: nextPlatform,
      generation: newGeneration(),
    };
    return state.commit({kind: "acknowledgement", key, value: next});
  }

  function shouldPreserveUserAcknowledgement(payload: ProcessEventPayload, previousTask?: TaskView): boolean {
    return isReplayOfViewedResult(payload, acknowledgementForTask(payload), previousTask);
  }

  return { acknowledgementForTask, matchesCurrentReply, canAcceptCurrentAcknowledgement,
    updateCurrentAcknowledgement, shouldPreserveUserAcknowledgement };
}
