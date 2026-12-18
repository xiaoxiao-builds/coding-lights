import { decideTurn } from "./turn-decision.js";
import { createSessionFacts } from "./session-facts.js";
import type { SessionFact } from "./observation.js";
import { authoritativeTerminationIsStale, shouldInferCompletionFromIdle } from "./adapters/lifecycle.js";
import { isProviderPresenceTask, safeEventMessage } from "./adapters/visibility.js";
import { CONVERSATION_METADATA_SOURCES } from "./adapters/sources.js";
import type { createHostAdapters } from "./adapters/observation.js";
import { observeConnector } from "./adapters/generic.js";
import { hasUnexpectedPresentation, observeConversationPresentation } from "./adapters/presentation.js";
import {
  GENERIC_EVENT_SOURCE,
  CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR,
  CURRENT_TASK_CAPACITY_ERROR,
  eventConflictCode,
  eventDecision,
  type EventOutcome,
  type EventResult,
  type ProcessEventPayload,
  STALE_ACKNOWLEDGEMENT_ERROR,
  STALE_AUTHORITATIVE_TERMINATION_ERROR,
  STALE_WATCHER_RECONCILIATION_ERROR,
  defaultPlatform,
  isAcknowledgementEventSource,
  isCompletionStatus,
  isWatcherReconciliationInactive,
  normalizeEventSource,
  normalizeGeneration,
} from "./event-contract.js";
import type { createEventPolicy } from "./event-policy.js";
import type { UiSnapshot, createProjections } from "./projections.js";
import type { RuntimeState } from "./runtime-state.js";
import { taskKey } from "./state/store.js";
import type { createTransitions } from "./transitions.js";
import {
  type ApiResponse,
  isExtensionTool,
  statusToColor,
} from "@coding-lights/shared";

interface EventContext {
  pruned: boolean;
  identity?: ProcessEventPayload;
  applied?: boolean;
  onSettled?: (projectId: string) => void;
}

export function createEventIngress(
  { state, missedTasks, toolGroupLifecycle }: RuntimeState,
  transitions: ReturnType<typeof createTransitions>,
  policy: ReturnType<typeof createEventPolicy>,
  { observeHost }: ReturnType<typeof createHostAdapters>,
  { getDesktopSnapshot, projectById }: ReturnType<typeof createProjections>,
) {
  const { pruneStaleCurrentState, retireCurrentTask, upsertCurrentTask } = transitions;
  const { acceptHandled, applySessionFacts } = createSessionFacts(state, transitions);
  const { acknowledgementForTask, canAcceptCurrentAcknowledgement, matchesCurrentReply,
    shouldPreserveUserAcknowledgement, updateCurrentAcknowledgement } = policy;

  function processEvent(
    payload: ProcessEventPayload,
    publish?: (snapshot: UiSnapshot, completedProjectId?: string) => void,
  ): ApiResponse<EventResult> {
    // A settled reply runs later and needs a fresh snapshot. The synchronous
    // response and stream share one view, even if only an older task expired.
    const context: EventContext = {pruned: false, onSettled: publish && (id => publish(getDesktopSnapshot(), id))};
    let snapshot: UiSnapshot;
    let data: EventResult;
    try {
      const result = applyEvent(payload, context);
      if (!result.ok) {
        if (result.error === CURRENT_TASK_CAPACITY_ERROR) {
          missedTasks.reject(context.identity ?? payload);
          publish?.(getDesktopSnapshot());
        }
        const code = eventConflictCode(result.error);
        return code ? { ...result, code } : result;
      }
      const incomplete = missedTasks.incomplete;
      if (incomplete && context.applied && !isAcknowledgementEventSource(payload.source ?? "")) {
        missedTasks.observed(context.identity ?? payload);
      }
      // A late event still identifies the incoming project, but may belong to a different live owner.
      const project = result.ownerProjectId === null ? undefined : projectById(result.ownerProjectId);
      snapshot = getDesktopSnapshot();
      data = {
        state_changed: result.stateChanged || incomplete !== missedTasks.incomplete,
        project_id: result.projectId,
        project_name: result.projectName,
        project_color: project?.current_color ?? statusToColor(result.status),
        project_status: project?.current_status ?? result.status,
        project_message: project?.last_message ?? result.message,
        global_color: snapshot.globalColor,
        task_completed: result.taskCompleted,
      };
    } catch {
      return {ok: false, error: "Internal error processing event"};
    }
    if (data.state_changed || context.pruned) {
      publish?.(snapshot, data.task_completed ? data.project_id : undefined);
    }
    return {ok: true, data};
  }

  function applyEvent(payload: ProcessEventPayload, context: EventContext): EventOutcome {
    const facts: SessionFact[] = [];
    if (CONVERSATION_METADATA_SOURCES.has(payload.source || "") || payload.status === "metadata") {
      return acceptHandled(observeConversationPresentation(state, payload), facts);
    }
    if (hasUnexpectedPresentation(payload)) return {ok: false, error: "Invalid conversation metadata"};
    context.pruned = pruneStaleCurrentState() || context.pruned;
    const source = normalizeEventSource(payload.source);
    const platform = payload.platform || defaultPlatform();
    const observation = source === GENERIC_EVENT_SOURCE || isExtensionTool(payload.agent)
      ? observeConnector(state, payload)
      : observeHost(payload, source, platform, facts, identity => { context.identity = identity; });
    if ("ok" in observation) return acceptHandled(observation, facts);
    const { normalizedPayload, previousTask, projectName, completionId, terminalTty, displayedLinkedProcessTaskId,
      desktopDormancyEvent, preservePendingConfirmation, dormantAfterView } = observation;
    const { orchestrator_agent: orchestratorAgent, delegation_origin: delegationOrigin, client_surface: clientSurface,
      cwd = "" } = normalizedPayload;
    context.identity = normalizedPayload;
    const previousAcknowledgement = acknowledgementForTask(normalizedPayload);
    if (
      normalizedPayload.status.toLowerCase() === "confirmed"
      && !isAcknowledgementEventSource(source)
    ) {
      return { ok: false, error: "Invalid acknowledgement source" };
    }
    if (authoritativeTerminationIsStale(
      normalizedPayload,
      previousTask,
      previousAcknowledgement,
      platform,
    )) {
      return { ok: false, error: STALE_AUTHORITATIVE_TERMINATION_ERROR };
    }
    if (isWatcherReconciliationInactive(normalizedPayload)) {
      const expectedGeneration = normalizeGeneration(
        normalizedPayload.expected_generation,
      );
      if (
        !expectedGeneration
        || (
          previousTask
          && (
            previousTask.generation !== expectedGeneration
            || previousTask.project_id !== normalizedPayload.project_id
            || previousTask.platform !== platform
          )
        )
        || (
          !previousTask
          && previousAcknowledgement
          && previousAcknowledgement.generation !== expectedGeneration
        )
        || (
          previousAcknowledgement
          && previousAcknowledgement.platform !== platform
        )
      ) {
        return { ok: false, error: STALE_WATCHER_RECONCILIATION_ERROR };
      }
    }
    if (isAcknowledgementEventSource(source) && !matchesCurrentReply(normalizedPayload, previousTask, platform, completionId)) {
      return { ok: false, error: STALE_ACKNOWLEDGEMENT_ERROR };
    }
    if (!canAcceptCurrentAcknowledgement(normalizedPayload)) {
      return { ok: false, error: CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR };
    }
    if (desktopDormancyEvent && previousTask?.dormantSinceMs !== undefined) {
      return eventDecision(normalizedPayload, projectName,
        previousTask.last_message ?? safeEventMessage(previousTask.agent, previousTask.current_status, source),
        {status: previousTask.current_status});
    }
    const matchingOwner = previousTask?.project_id === normalizedPayload.project_id && previousTask.platform === platform;
    const preserveUserAcknowledgement = !observation.incomplete && shouldPreserveUserAcknowledgement(normalizedPayload, previousTask);
    if (preserveUserAcknowledgement && (observation.replyStamp || (observation.keepViewed && matchingOwner))) {
      return eventDecision(normalizedPayload, projectName, previousTask?.last_message ?? safeEventMessage(
        normalizedPayload.agent, "confirmed", source), {status: "confirmed"});
    }
    const inferredCompletion = observation.canInferCompletion
      && shouldInferCompletionFromIdle(
        normalizedPayload.agent,
        normalizedPayload.status,
        previousTask,
      );
    const incomingChildKey = taskKey(normalizedPayload.project_id, normalizedPayload.task_id, normalizedPayload.agent);
    const {
      status, color, terminal, taskCompleted, dismissedReply, suppressDelegatedCompletion, retainIdle,
      resumeAutonomousWorkAfterAck, acknowledgeDormantDesktop, acknowledgeActiveDesktop, preserveViewedDesktop,
    } = decideTurn(observation, {
      matchingOwner, viewed: source === "ui_user_ack", preserveUserAcknowledgement,
      inferredCompletion: Boolean(inferredCompletion), dismissed: toolGroupLifecycle.isDismissed(normalizedPayload.agent),
      delegated: Boolean(state.delegations.active(incomingChildKey)),
    });
    const message = desktopDormancyEvent && previousTask && isCompletionStatus(status)
      ? previousTask.last_message ?? safeEventMessage(
        previousTask.agent, previousTask.current_status, source,
      )
      : observation.message ?? safeEventMessage(
      normalizedPayload.agent,
      status,
      source,
      normalizedPayload.message,
    );
    const delegationSigBefore = state.delegations.signature();
    if (dismissedReply && orchestratorAgent && !matchingOwner) return eventDecision(normalizedPayload, projectName, message, {status});
    let stateChanged = false;

    if (terminal) {
      if (suppressDelegatedCompletion) observation.onSuppressed?.(incomingChildKey);
      stateChanged = retireCurrentTask(
        normalizedPayload.project_id,
        normalizedPayload.task_id,
        normalizedPayload.agent,
      ) || stateChanged;
    } else {
      const taskUpsert = upsertCurrentTask({
        previousTask,
        projectId: normalizedPayload.project_id,
        projectName,
        taskId: normalizedPayload.task_id,
        agent: normalizedPayload.agent,
        source: observation.preserveSource && previousTask ? previousTask.ownerSource : source,
        platform,
        status,
        color,
        message,
        cwd,
        terminalTty,
        turnOrder: observation.turnOrder,
        executionOrder: observation.executionOrder,
        clientSurface: dormantAfterView ? "desktop" : desktopDormancyEvent || acknowledgeDormantDesktop
          || acknowledgeActiveDesktop || preserveViewedDesktop
          ? previousTask?.clientSurface : clientSurface,
        desktopHostId: desktopDormancyEvent || acknowledgeDormantDesktop
          || acknowledgeActiveDesktop || preserveViewedDesktop
          ? previousTask?.desktopHostId : observation.desktopHostId,
        sidebarProjectId: desktopDormancyEvent || acknowledgeDormantDesktop
          || acknowledgeActiveDesktop || preserveViewedDesktop
          ? previousTask?.sidebarProjectId : observation.sidebarProjectId,
        linkedProcessTaskId: displayedLinkedProcessTaskId,
        completionId,
        replyStamp: desktopDormancyEvent || preservePendingConfirmation ? previousTask?.replyStamp : observation.replyStamp,
        changedAtMs: observation.changedAtMs,
        backgroundState: observation.incomplete ? "incomplete_evidence" : !desktopDormancyEvent && !acknowledgeDormantDesktop && (
          resumeAutonomousWorkAfterAck
          || normalizedPayload.autonomous_active === true
          || (preservePendingConfirmation && previousTask?.backgroundState === "active")
          || (observation.passiveActivity && previousTask?.backgroundState === "active")
        ) ? "active" : "clean_empty",
        dormantSinceMs: resumeAutonomousWorkAfterAck ? undefined : preserveViewedDesktop
          ? previousTask?.dormantSinceMs
          : retainIdle
          ? (previousTask?.dormantSinceMs ?? Date.now())
          : dormantAfterView || desktopDormancyEvent || acknowledgeDormantDesktop || acknowledgeActiveDesktop
          ? Date.now() : undefined,
        orchestratorAgent: previousTask?.delegationReleased
          ? undefined
          : (orchestratorAgent ?? previousTask?.orchestratorAgent),
        delegationOrigin: previousTask?.delegationReleased
          ? undefined
          : (delegationOrigin ?? previousTask?.delegationOrigin),
      });
      if (!taskUpsert.accepted) {
        return { ok: false, error: CURRENT_TASK_CAPACITY_ERROR };
      }
      if (!observation.presenceOnly) observation.onStored?.(incomingChildKey, facts);
      stateChanged = observation.presenceOnly ? !observation.knownPresence : taskUpsert.changed;
    }
    if (state.delegations.signature() !== delegationSigBefore) {
      stateChanged = true;
    }

    observation.onAccepted?.(facts);
    stateChanged = applySessionFacts(facts) || stateChanged;
    if (!observation.presenceOnly) stateChanged = updateCurrentAcknowledgement(normalizedPayload, status, previousTask) || stateChanged;
    // Dismissal can suppress a UI update without undoing the accepted observation.
    context.applied = true;
    const updatedTask = state.get(incomingChildKey);
    const presenceTask = updatedTask
      ? isProviderPresenceTask(updatedTask)
      : previousTask
        ? isProviderPresenceTask(previousTask)
        : false;
    const lifecycleChanged = !orchestratorAgent && !previousTask?.delegationOrigin && toolGroupLifecycle.observeTaskEvent({
      agent: normalizedPayload.agent,
      taskId: normalizedPayload.task_id,
      status,
      isPresence: observation.presenceOnly || presenceTask,
      isRemoval: terminal,
    });
    if (toolGroupLifecycle.isDismissed(normalizedPayload.agent)) {
      stateChanged = false;
    } else if (lifecycleChanged) {
      stateChanged = true;
    }
    if (observation.replay) {
      // Re-evaluate the pending event against the newly stored turn. A stale
      // follow-up must not replace the accepted identity in missed-task tracking.
      const child: EventContext = {pruned: false, onSettled: context.onSettled};
      const replay = applyEvent(observation.replay, child);
      context.pruned ||= child.pruned;
      if (replay.ok) return {...replay, stateChanged: replay.stateChanged || stateChanged};
      if (replay.error === CURRENT_TASK_CAPACITY_ERROR) {
        context.identity = child.identity ?? observation.replay;
        return replay;
      }
    }
    const completionDelivered = taskCompleted && stateChanged
      && !(context.onSettled && updatedTask && observation.settle?.(updatedTask, context.onSettled));
    return eventDecision(normalizedPayload, projectName, message, {status, stateChanged, taskCompleted: completionDelivered});
  }

  return processEvent;
}
