import { safeEventMessage } from "./visibility.js";
import type { JumpPlanner } from "../jump.js";
import { planTerminal } from "./terminal.js";
import {
  CURRENT_TASK_LIMIT,
  type NormalizedEvent,
  eventDecision,
  type ProcessEventPayload,
  STALE_AUTHORITATIVE_TERMINATION_ERROR,
  STALE_WATCHER_RECONCILIATION_ERROR,
  isAcknowledgementEventSource,
  isCompletionStatus,
} from "../event-contract.js";
import { setBoundedValue } from "../event-policy.js";
import { type TaskView, taskKey } from "../state/store.js";
import { type ObservationContext, type ObservationResult, type TurnObservation } from "../observation.js";
import { CONVERSATION_UUID } from "./presentation.js";
import { CODEX_DESKTOP_UNLINKED_PROJECT_ID, CODEX_HOOK_SOURCES, CODEX_HOOK_STATUSES } from "@coding-lights/shared";
import { createHash } from "node:crypto";

export function isCodexHookEnvelope(payload: ProcessEventPayload, source: string): boolean {
  if (!CODEX_HOOK_SOURCES.includes(source)) return payload.codex_turn_id === undefined && payload.codex_process_instance === undefined;
  const ts = payload.timestamp ?? "";
  const time = Date.parse(ts);
  if (payload.agent !== "codex-desktop" || payload.platform !== "macos" || !CONVERSATION_UUID.test(payload.task_id)
    || CODEX_HOOK_STATUSES[source as keyof typeof CODEX_HOOK_STATUSES] !== payload.status
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/u.test(ts)
    || !Number.isFinite(time) || time > Date.now() + 5000
    || (source === "codex_hook_pre_model_request" && !payload.codex_turn_id)
    || (payload.codex_turn_id !== undefined && !/^[a-f0-9]{64}$/u.test(payload.codex_turn_id))) return false;
  if (payload.client_surface === "terminal") return /^tty[a-zA-Z0-9]+$/u.test(payload.terminal_tty ?? "")
    && /^[1-9]\d{0,9}:[1-9]\d{12}$/u.test(payload.codex_process_instance ?? "") && !payload.orchestrator_agent;
  return !payload.terminal_tty && !payload.codex_process_instance && (
    (payload.client_surface === "desktop" && !payload.orchestrator_agent)
    || (payload.client_surface === "unknown" && Boolean(payload.orchestrator_agent) && payload.delegation_origin === "agent_executor")
  );
}

export function getCodexThreadId(value?: string): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed) ? trimmed : null;
}

export const planCodexJump: JumpPlanner = async (target, exact) => {
  const threadId = getCodexThreadId(target.taskId);
  if (!target.terminalTty && threadId) {
    return { ok: true, data: { ...exact, kind: "deep_link_uri", uri: `codex://threads/${threadId}` } };
  }

  return planTerminal("codex", target, exact);
};

export function createCodexAdapter({ state, currentTaskForEvent, acknowledgementForTask }: ObservationContext) {
  const endedCodexSessions = new Map<string, string>();

  // Stop precedes the host's continuation decision. Coalesce a burst of Stop and
  // renewed activity without delaying the Hook response or the read-receipt path.
  const REPLY_SETTLE_MS = 750;
  const settling = new Map<string, {generation: string; timer: NodeJS.Timeout}>();

  function settleCodexReply(task: TaskView, notify: (projectId: string) => void): boolean {
    if (task.ownerSource !== "codex_hook_stop" || task.clientSurface !== "desktop"
      || !task.turnOrder?.turnId || !task.completionId) return false;
    const key = taskKey(task.project_id, task.task_id, task.agent);
    const prior = settling.get(key);
    if (prior) clearTimeout(prior.timer);
    else if (settling.size >= CURRENT_TASK_LIMIT) return false;
    const {generation, project_id} = task;
    const timer = setTimeout(() => {
      settling.delete(key);
      if (state.turns.get(key)?.generation === generation) notify(project_id);
    }, REPLY_SETTLE_MS);
    timer.unref();
    settling.set(key, {generation, timer});
    return true;
  }

  function clearSettlingCodexReplies() {
    for (const entry of settling.values()) clearTimeout(entry.timer);
    settling.clear();
  }

  function visibleCodexTask(task: TaskView): TaskView {
    if (!settling.size || task.ownerSource !== "codex_hook_stop"
      || settling.get(taskKey(task.project_id, task.task_id, task.agent))?.generation !== task.generation) return task;
    return {...task, current_status: "running", current_color: "green",
      last_message: safeEventMessage(task.agent, "running", task.ownerSource), completionId: undefined};
  }

  function normalizeCodexObservation(
    normalizedPayload: NormalizedEvent,
    previousTask: TaskView | undefined,
    projectName: string,
    terminalTty: string,
    sourceTimestampMs: number,
    completionId: string | undefined,
  ) {
    const {source, platform, client_surface: clientSurface} = normalizedPayload;
    const codexHook = CODEX_HOOK_SOURCES.includes(source);
    const submit = source === "codex_hook_user_prompt_submit";
    const modelRequest = source === "codex_hook_pre_model_request";
    const beginsTurn = submit || modelRequest;
    const turnOrder = previousTask?.turnOrder;
    const turnId = normalizedPayload.codex_turn_id;
    const codexTimestamp = normalizedPayload.timestamp ?? "";
    const ignoreCodex = () => eventDecision(normalizedPayload, projectName, "Codex lifecycle already superseded", {
      status: previousTask?.current_status, ownerProjectId: previousTask?.project_id,
    });
    if (codexHook) {
      const postTool = source === "codex_hook_post_tool_use";
      const sameSession = previousTask?.project_id === normalizedPayload.project_id
        && previousTask.clientSurface === clientSurface && clientSurface !== "unknown"
        && turnOrder?.processInstance === normalizedPayload.codex_process_instance;
      // A Stop can be followed by more sampling, without UserPromptSubmit. Only
      // reopen an observed conversation. A late tool result is weaker evidence:
      // it must identify a different, non-retired turn, never the finished one.
      const afterReply = previousTask && (isCompletionStatus(previousTask.current_status)
        || previousTask.current_status === "confirmed");
      const nextTurn = Boolean(turnId && turnOrder?.turnId && turnId !== turnOrder.turnId);
      const resume = sameSession && afterReply && Boolean(turnOrder?.turnId)
        && (modelRequest || (postTool && nextTurn));
      if (modelRequest && !resume && !(sameSession && nextTurn && previousTask.current_status === "running")) {
        return ignoreCodex();
      }
      if (source === "codex_hook_session_end" && previousTask && (
        previousTask.project_id !== normalizedPayload.project_id || previousTask.platform !== platform || (previousTask.clientSurface ?? "desktop") !== clientSurface
        || (clientSurface === "terminal" && (previousTask.terminal_tty !== terminalTty
          || turnOrder?.processInstance !== normalizedPayload.codex_process_instance))
      )) return { ok: false as const, error: STALE_AUTHORITATIVE_TERMINATION_ERROR };
      // A future turn's Stop can arrive before its prompt or first model request.
      if (turnOrder?.turnId && previousTask && !beginsTurn && turnId && turnId !== turnOrder.turnId
        && !["confirmed", "waiting_confirm", "idle"].includes(previousTask.current_status)
        && source !== "codex_hook_session_end" && previousTask.clientSurface === clientSurface
        && turnOrder.processInstance === normalizedPayload.codex_process_instance
        && previousTask.project_id === normalizedPayload.project_id) {
        if (!turnOrder.retiredTurns.includes(turnId) && codexTimestamp > turnOrder.timestamp) {
          const key = taskKey(previousTask.project_id, previousTask.task_id, previousTask.agent);
          return {...ignoreCodex(), evidence: {kind: "pending_turn" as const, key, generation: previousTask.generation,
            turn: {turnId, timestamp: codexTimestamp, source, status: normalizedPayload.status}}};
        }
        return ignoreCodex();
      }
      const sessionStartToSubmit = submit && previousTask?.ownerSource === "codex_hook_session_start"
        && !turnOrder?.turnId && Boolean(turnId);
      // A terminal event can race its last tool result, but it must still belong
      // to the current continuation, even after the tool changes ownerSource.
      const sameTurnTerminalAdvance = (source === "codex_hook_stop" || source === "codex_hook_interrupt")
        && Boolean(previousTask && turnId && turnOrder?.turnId === turnId && previousTask.clientSurface === clientSurface
          && !isCompletionStatus(previousTask.current_status) && previousTask.current_status !== "confirmed"
          && previousTask.ownerSource !== "codex_hook_interrupt"
          && (!turnOrder.resumedAt || codexTimestamp > turnOrder.resumedAt));
      const postToolUseWithoutActiveTurn = postTool && !resume
        && (!previousTask || !["running", "working", "waiting_approval", "waiting_input"].includes(previousTask.current_status.toLowerCase()));
      if (postToolUseWithoutActiveTurn
        || (previousTask && previousTask.ownerSource !== "codex_desktop_unread" && !CODEX_HOOK_SOURCES.includes(previousTask.ownerSource) && sourceTimestampMs < previousTask.changedAtMs
          && !(source === "codex_hook_stop" && isCompletionStatus(previousTask.current_status)))
        || codexTimestamp <= (endedCodexSessions.get(normalizedPayload.task_id) ?? "")
        || (turnId && turnOrder?.retiredTurns.includes(turnId))
        || (source === "codex_hook_session_start" && (Boolean(previousTask) || clientSurface === "desktop"))
        || (previousTask && !submit && source !== "codex_hook_session_end" && turnOrder
          && (previousTask.clientSurface !== clientSurface || turnOrder.processInstance !== normalizedPayload.codex_process_instance))
        || (previousTask && !submit && !resume && turnOrder && (CODEX_HOOK_SOURCES.includes(previousTask.ownerSource) || previousTask.current_status === "confirmed") && previousTask.clientSurface === clientSurface
          && (isCompletionStatus(previousTask.current_status) || previousTask.current_status === "confirmed"
            || previousTask.ownerSource === "codex_hook_interrupt")
          && source !== "codex_hook_session_end" && (!turnId || turnOrder.turnId === turnId))
        || (turnOrder && ((codexTimestamp <= turnOrder.timestamp && !sessionStartToSubmit && !sameTurnTerminalAdvance)
          || (submit && turnId && turnId === turnOrder.turnId && previousTask?.clientSurface === clientSurface)))
      ) return ignoreCodex();
      if (clientSurface === "unknown" && !["waiting_input", "waiting_approval", "inactive"].includes(normalizedPayload.status)) {
        // Delegated process presence drives the parent's badge. Retire a resolved actionable child.
        if (!previousTask || previousTask.clientSurface !== "unknown") return ignoreCodex();
        normalizedPayload = { ...normalizedPayload, status: "inactive" };
      }
      if (source === "codex_hook_stop") {
        if (previousTask?.current_status === "confirmed" && (!turnId || !turnOrder?.turnId || turnOrder.turnId === turnId)) return ignoreCodex();
        completionId = previousTask && isCompletionStatus(previousTask.current_status)
          && (!turnId || !turnOrder?.turnId || turnOrder.turnId === turnId) && previousTask.completionId
          || createHash("sha256").update(JSON.stringify([normalizedPayload.task_id, turnId ?? turnOrder?.turnId, codexTimestamp])).digest("hex");
        normalizedPayload = { ...normalizedPayload, completion_id: completionId };
      }
      if (source === "codex_hook_session_end") {
        if (!previousTask && acknowledgementForTask(normalizedPayload)) return ignoreCodex();
        setBoundedValue(endedCodexSessions, normalizedPayload.task_id, codexTimestamp, CURRENT_TASK_LIMIT);
      }
    }
    const codexWatcher = ["codex-desktop-adapter", "codex_desktop_unread"].includes(source)
      && CONVERSATION_UUID.test(normalizedPayload.task_id);
    if (codexWatcher && normalizedPayload.status !== "inactive") {
      if (normalizedPayload.expected_generation && normalizedPayload.expected_generation !== previousTask?.generation) {
        return { ok: false as const, error: STALE_WATCHER_RECONCILIATION_ERROR };
      }
      // A cold-start unread observation can only create a missing conversation.
      // Check again at ingress: a Hook can arrive after the watcher's GET.
      if (source !== "codex_desktop_unread" || normalizedPayload.status !== "waiting_confirm"
        || previousTask || endedCodexSessions.has(normalizedPayload.task_id)
        || acknowledgementForTask(normalizedPayload)) return ignoreCodex();
    }
    const codexDesktopCompletionAck = isAcknowledgementEventSource(source) && previousTask?.agent === "codex-desktop"
      && CONVERSATION_UUID.test(previousTask.task_id) && !previousTask.terminal_tty && previousTask.clientSurface !== "unknown"
      && previousTask.platform === "macos";
    let nextOrder = turnOrder;
    if (codexHook) {
      const normalizedCodexTimestamp = codexTimestamp.replace(/(\.\d{3})Z$/u, (_, ms: string) => ms + "000000Z");
      const monotonicTimestamp = turnOrder && turnOrder.timestamp > normalizedCodexTimestamp
        ? turnOrder.timestamp : normalizedCodexTimestamp;
      nextOrder = {
        timestamp: monotonicTimestamp,
        turnId: turnId ?? (submit ? undefined : turnOrder?.turnId),
        resumedAt: modelRequest ? codexTimestamp
          : !submit && (!turnId || turnId === turnOrder?.turnId) ? turnOrder?.resumedAt : undefined,
        retiredTurns: turnOrder?.turnId && (submit || turnId && turnId !== turnOrder.turnId)
          && turnOrder.turnId !== turnId ? [...turnOrder.retiredTurns.slice(-15), turnOrder.turnId] : turnOrder?.retiredTurns ?? [],
        pendingTurns: previousTask?.clientSurface === clientSurface && turnOrder?.processInstance === normalizedPayload.codex_process_instance
          ? (turnOrder?.pendingTurns ?? []).filter(item => item.turnId !== turnId && item.timestamp > monotonicTimestamp)
          : [],
        processInstance: normalizedPayload.codex_process_instance,
      };
    }
    return {codexHook, beginsTurn, turnOrder, turnId, codexTimestamp, codexWatcher, nextOrder, codexDesktopCompletionAck, normalizedPayload, completionId};
  }

  function resolveCodexProject(payload: ProcessEventPayload): Partial<ProcessEventPayload> {
    if (payload.client_surface === "desktop" && CODEX_HOOK_SOURCES.includes(payload.source ?? "")) {
      const task = currentTaskForEvent(payload.project_id, payload.task_id, payload.agent);
      // Tool hooks report the command's working directory, which can be outside the thread's workspace.
      const toolEvent = payload.source === "codex_hook_pre_tool_use" || payload.source === "codex_hook_post_tool_use";
      if (task && task.clientSurface !== "terminal" && task.clientSurface !== "unknown"
        && (toolEvent || task.project_id === CODEX_DESKTOP_UNLINKED_PROJECT_ID || !task.turnOrder)) {
        return {project_id: task.project_id, project_name: state.projects.get(task.project_id)?.project_name, cwd: task.cwd ?? ""};
      }
    }
    return {};
  }

  function observeCodexTurn(base: TurnObservation, sourceTimestampMs: number): ObservationResult {
    const {previousTask, projectName, terminalTty} = base;
    const codex = normalizeCodexObservation(base.normalizedPayload, previousTask, projectName,
      terminalTty, sourceTimestampMs, base.completionId);
    if (codex.ok !== undefined) return codex;
    const {codexHook, beginsTurn, turnOrder, turnId, codexTimestamp, codexWatcher,
      codexDesktopCompletionAck, normalizedPayload, completionId} = codex;
    const pending = turnOrder?.pendingTurns.find(item => item.turnId === turnId);
    const replay = beginsTurn && pending && pending.timestamp > codexTimestamp
      && previousTask?.clientSurface === normalizedPayload.client_surface
      && turnOrder?.processInstance === normalizedPayload.codex_process_instance
      ? {...normalizedPayload, source: pending.source, status: pending.status, timestamp: pending.timestamp} : undefined;
    return {
      ...base, normalizedPayload, completionId, replay, dormantAfterView: codexDesktopCompletionAck,
      repeatedCompletion: codexHook && normalizedPayload.source === "codex_hook_stop" && previousTask?.completionId === completionId,
      turnOrder: codex.nextOrder, settle: settleCodexReply,
      changedAtMs: codexHook || (codexWatcher && sourceTimestampMs > 0) ? sourceTimestampMs : undefined,
    };
  }

  return { clearSettlingCodexReplies, visibleCodexTask, resolveCodexProject, observeCodexTurn };
}
