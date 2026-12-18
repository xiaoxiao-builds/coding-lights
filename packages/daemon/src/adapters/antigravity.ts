import type { JumpPlanner } from "../jump.js";
import path from "node:path";
import { terminalProcesses, type ProcessRow, type TerminalApp } from "./terminal.js";
import { isAntigravityConversationJumpId } from "@coding-lights/shared";
import { ANTIGRAVITY_HOOK_SOURCE_SET, ANTIGRAVITY_STOP, ANTIGRAVITY_WATCHER } from "./sources.js";
import { CONVERSATION_UUID } from "./presentation.js";
import { type ObservationContext, type ObservationResult, type TurnObservation } from "../observation.js";
import {
  CURRENT_TASK_LIMIT, GENERATION_PATTERN,
  GENERIC_EVENT_SOURCE,
  type NormalizedEvent,
  eventDecision,
  type ProcessEventPayload,
  STALE_WATCHER_RECONCILIATION_ERROR,
  isCompletionStatus,
  parseTimestampMs,
} from "../event-contract.js";
import { setBoundedValue } from "../event-policy.js";
import { type TaskView, taskKey } from "../state/store.js";
import { type ExecutionOrder } from "../state/turn-table.js";
import {
  ANTIGRAVITY_APP_PROJECT_ID,
  ANTIGRAVITY_APP_TASK_ID,
  ANTIGRAVITY_DB_LAG_MS,
  ANTIGRAVITY_DESKTOP_UNREAD_SOURCE,
  ANTIGRAVITY_METADATA_SOURCE,
  ANTIGRAVITY_RUNNING_SETTLE_MS,
  ANTIGRAVITY_UNLINKED_PROJECT_ID,
  isAntigravityConversationId,
  isRunningStatus,
} from "@coding-lights/shared";

export function isAntigravityEventEnvelope(payload: ProcessEventPayload, source: string): boolean {
  const { status, agent, project_id: project, task_id: task, client_surface: surface,
    antigravity_execution_num: num, antigravity_continuation_active: continuation,
    antigravity_user_initiated: userInitiated, antigravity_project_id: sidebarProject } = payload;
  if (source !== ANTIGRAVITY_STOP && (num !== undefined || continuation !== undefined)) return false;
  if (!ANTIGRAVITY_HOOK_SOURCE_SET.has(source) && userInitiated !== undefined) return false;
  if (source !== ANTIGRAVITY_METADATA_SOURCE && sidebarProject !== undefined
    && (typeof sidebarProject !== "string" || !CONVERSATION_UUID.test(sidebarProject))) return false;
  if (source === ANTIGRAVITY_WATCHER) {
    if (project !== ANTIGRAVITY_APP_PROJECT_ID) {
      if (agent !== "antigravity" || payload.platform !== "macos"
        || !isAntigravityConversationId(task)) return false;
      if (status === "inactive") {
        return sidebarProject === undefined && !payload.cwd && GENERATION_PATTERN.test(payload.expected_generation ?? "")
          && ((surface === undefined && !payload.terminal_tty)
            || (surface === "terminal" && /^tty[A-Za-z0-9]+$/u.test(payload.terminal_tty ?? "")));
      }
      if (payload.terminal_tty) return false;
      if (status === "running" && payload.expected_generation === undefined) {
        return surface === "desktop" && (project === ANTIGRAVITY_UNLINKED_PROJECT_ID
          ? !payload.cwd : /^\/(?!\/)[^\u0000-\u001f\u007f]+$/u.test(payload.cwd ?? ""));
      }
      if (status === "idle" || status === "running") {
        return surface === "desktop" && !payload.cwd
          && GENERATION_PATTERN.test(payload.expected_generation ?? "");
      }
      if (status === "waiting_approval" || status === "waiting_input") {
        const validCwd = project === ANTIGRAVITY_UNLINKED_PROJECT_ID
          ? !payload.cwd
          : (!payload.cwd || /^\/(?!\/)[^\u0000-\u001f\u007f]+$/u.test(payload.cwd));
        return surface === "desktop" && validCwd
          && (payload.expected_generation === undefined
            || GENERATION_PATTERN.test(payload.expected_generation));
      }
      return false;
    }
    return sidebarProject === undefined && (status !== "idle" || payload.expected_generation === undefined) && ANTIGRAVITY_APP_TASK_ID.test(task)
      && !payload.cwd && !payload.terminal_tty
      && ((status === "idle" && surface === "desktop") || (status === "inactive" && surface === undefined));
  }
  if (source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE) {
    if (agent !== "antigravity" || payload.platform !== "macos"
      || project === ANTIGRAVITY_APP_PROJECT_ID || !isAntigravityConversationId(task) || payload.terminal_tty) return false;
    if (status === "inactive") return sidebarProject === undefined && surface === undefined && !payload.cwd && !payload.completion_id
      && !payload.timestamp && GENERATION_PATTERN.test(payload.expected_generation ?? "");
    const timestamp = payload.timestamp ?? "";
    const timestampMs = parseTimestampMs(timestamp);
    return status === "waiting_confirm" && surface === "desktop"
      && (project === ANTIGRAVITY_UNLINKED_PROJECT_ID ? !payload.cwd : /^\/(?!\/)[^\u0000-\u001f\u007f]+$/u.test(payload.cwd ?? ""))
      && /^[0-9a-f]{64}$/u.test(payload.completion_id ?? "")
      && (payload.expected_generation === undefined || GENERATION_PATTERN.test(payload.expected_generation))
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(timestamp)
      && timestampMs > 0 && timestampMs <= Date.now() + 5000;
  }
  if (source === ANTIGRAVITY_METADATA_SOURCE) return status === "metadata";
  if (sidebarProject !== undefined) return false;
  if (!ANTIGRAVITY_HOOK_SOURCE_SET.has(source)) {
    return (status !== "presence" || source === GENERIC_EVENT_SOURCE) && (agent !== "antigravity" || source === "ui_user_ack");
  }
  const timestamp = payload.timestamp ?? "";
  const timestampMs = parseTimestampMs(timestamp.replace(/(\.\d{3})\d{6}Z$/u, "$1Z"));
  const delegatedFailure = surface === "unknown" && source === ANTIGRAVITY_STOP && status === "failed"
    && agent === "antigravity" && payload.platform === "macos"
    && payload.orchestrator_agent !== undefined && payload.delegation_origin === "agent_executor";
  if (project === ANTIGRAVITY_APP_PROJECT_ID || (project === ANTIGRAVITY_UNLINKED_PROJECT_ID && Boolean(payload.cwd))
    || !isAntigravityConversationId(task)
    || (!delegatedFailure && !["desktop", "terminal"].includes(surface ?? ""))
    || (surface === "terminal" ? !/^tty[A-Za-z0-9]+$/u.test(payload.terminal_tty ?? "") : Boolean(payload.terminal_tty))
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.(?:\d{3}|\d{9})Z$/u.test(timestamp)
    || timestampMs <= 0 || timestampMs > Date.now() + 5000
    || (userInitiated !== undefined && typeof userInitiated !== "boolean")) return false;
  if (source === "antigravity_hook_session_start") {
    return project === "antigravity-unlinked" ? status === "presence" : status === "idle";
  }
  if (source !== ANTIGRAVITY_STOP) return status === "running";
  return ["running", "waiting_confirm", "idle", "failed"].includes(status)
    && payload.autonomous_active === undefined
    && (num === undefined || Number.isInteger(num) && num >= 0 && num <= 2147483647)
    && (continuation === undefined || typeof continuation === "boolean");
}

export function isAntigravityWatcherConversation(event: NormalizedEvent): boolean {
  return event.source === ANTIGRAVITY_WATCHER && event.project_id !== ANTIGRAVITY_APP_PROJECT_ID;
}

const antigravityBundle = "com.google.antigravity";

export function antigravityTerminalApp(tty: string, rows: readonly ProcessRow[]): TerminalApp | null {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const matches = new Set<TerminalApp>();
  for (const row of rows) {
    if (row.tty !== tty || /^[ZX]/iu.test(row.state ?? "") || !row.command.startsWith("/")
      || path.posix.basename(row.command) !== "agy") continue;
    let ancestor = byPid.get(row.ppid);
    for (let i = 0; ancestor && i < 16; i += 1) {
      const executable = ancestor.command;
      if (executable.endsWith("/Terminal.app/Contents/MacOS/Terminal")) {
        matches.add("terminal");
        break;
      }
      if (/\/iTerm2?\.app\/Contents\/(?:MacOS\/iTerm2|[^/]+\/iTermServer[^/]*)$/u.test(executable)) {
        matches.add("iterm2");
        break;
      }
      ancestor = byPid.get(ancestor.ppid);
    }
  }
  return matches.size === 1 ? [...matches][0] : null;
}

export const planAntigravityJump: JumpPlanner = async (target, exact, window) => {
  if (!target.terminalTty && target.clientSurface === "desktop") {
    if (isAntigravityConversationJumpId(target.taskId)) {
      const unlinked = target.projectId === ANTIGRAVITY_UNLINKED_PROJECT_ID;
      const workspaceName = !unlinked && target.cwd && path.posix.isAbsolute(target.cwd)
        ? path.posix.basename(target.cwd) : "";
      return { ok: true, data: {
        ...exact, kind: "ax_focus", bundle_id: antigravityBundle, detail: target.taskId,
        ...(unlinked ? { unlinked: true } : {}),
        ...(target.sidebarProjectId ? { sidebarProjectId: target.sidebarProjectId } : {}),
        ...(workspaceName && ![target.projectName, "Antigravity", "Unlinked project"].includes(workspaceName) ? { workspaceName } : {}),
        ...(!unlinked && target.projectName ? { projectName: target.projectName } : {}),
      } };
    }
    if (target.taskId === ANTIGRAVITY_APP_PROJECT_ID || ANTIGRAVITY_APP_TASK_ID.test(target.taskId)
      || isAntigravityConversationId(target.taskId)) {
      return { ok: true, data: { ...window, kind: "app_window", bundle_id: antigravityBundle,
        planned_precision: isAntigravityConversationId(target.taskId) && target.taskId !== ANTIGRAVITY_APP_PROJECT_ID ? "exact_session" : "window" } };
    }
    return { ok: false, error: "No exact Antigravity desktop task" };
  }
  const tty = target.terminalTty;
  if (!tty || !/^tty[A-Za-z0-9]+$/u.test(tty)) {
    return { ok: false, error: "No exact Antigravity terminal session" };
  }
  const terminalApp = antigravityTerminalApp(tty, await terminalProcesses());
  return terminalApp
    ? { ok: true, data: { ...exact, kind: "terminal_tty", detail: tty, terminalApp } }
    : { ok: false, error: "No live Antigravity terminal session" };
};


export function createAntigravityAdapter({ state, acknowledgementForTask }: ObservationContext) {
  const currentAntigravitySuppressedStops = new Map<string, ExecutionOrder>();

  function normalizeAntigravityObservation(
    normalizedPayload: NormalizedEvent,
    previousTask: TaskView | undefined,
    projectName: string,
    terminalTty: string,
    sourceTimestampMs: number,
    completionId: string | undefined,
  ) {
    const {source, platform, client_surface: clientSurface, orchestrator_agent: orchestratorAgent} = normalizedPayload;
    const watcher = isAntigravityWatcherConversation(normalizedPayload);
    const antigravityWatcherIdle = watcher && normalizedPayload.status === "idle";
    const antigravityWatcherRunning = watcher && normalizedPayload.status === "running";
    const antigravityWatcherAttention = watcher && ["waiting_approval", "waiting_input"].includes(normalizedPayload.status);
    const antigravityHook = ANTIGRAVITY_HOOK_SOURCE_SET.has(source);
    const antigravityUnread = source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE && normalizedPayload.status === "waiting_confirm";
    if (source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE && normalizedPayload.status === "inactive"
      && previousTask?.ownerSource !== ANTIGRAVITY_DESKTOP_UNREAD_SOURCE) {
      return { ok: false as const, error: STALE_WATCHER_RECONCILIATION_ERROR };
    }
    const antigravityPassiveResume = source === "antigravity_hook_session_start"
      && (previousTask?.ownerSource === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE
        || (previousTask?.clientSurface === "desktop" && !previousTask.terminal_tty
          && (isCompletionStatus(previousTask.current_status) || previousTask.current_status === "confirmed")));
    const settledRunning = previousTask?.current_status === "running"
      && Date.now() - previousTask.changedAtMs >= ANTIGRAVITY_RUNNING_SETTLE_MS;
    const hasActiveDelegation = Boolean(previousTask && state.delegations.badges(previousTask));
    const wasAntigravityAttention = previousTask !== undefined
      && ["waiting_approval", "waiting_input"].includes(previousTask.current_status);
    const wasAntigravityDormant = previousTask !== undefined
      && (previousTask.current_status === "idle" || previousTask.current_status === "confirmed");
    const validAntigravityDesktopTask = previousTask !== undefined
      && previousTask.clientSurface === "desktop"
      && !previousTask.terminal_tty
      && previousTask.platform === platform
      && previousTask.generation === normalizedPayload.expected_generation;
    const validAntigravityDesktopOwner = validAntigravityDesktopTask
      && previousTask.project_id === normalizedPayload.project_id;
    if (
      (antigravityWatcherIdle && (!(settledRunning || wasAntigravityAttention) || !validAntigravityDesktopOwner
        || (previousTask?.current_status === "running" && hasActiveDelegation)))
      || (antigravityWatcherRunning && (normalizedPayload.expected_generation === undefined
        ? previousTask !== undefined
        : !(wasAntigravityAttention || wasAntigravityDormant) || !validAntigravityDesktopOwner))
      || (antigravityWatcherAttention && (normalizedPayload.expected_generation !== undefined
        ? !validAntigravityDesktopOwner
        : previousTask !== undefined))
      || (antigravityUnread && normalizedPayload.expected_generation !== undefined && !validAntigravityDesktopTask)
      || (watcher && normalizedPayload.status === "inactive"
        && (clientSurface === "terminal"
          ? previousTask?.clientSurface !== "terminal" || previousTask.terminal_tty !== terminalTty
          : previousTask !== undefined && (previousTask.clientSurface !== "desktop" || Boolean(previousTask.terminal_tty))))
    ) {
      return { ok: false as const, error: STALE_WATCHER_RECONCILIATION_ERROR };
    }
    const trailingPostInvocation = source === "antigravity_hook_post_invocation"
      && (!previousTask || !isRunningStatus(previousTask.current_status));
    const antigravityProtectedTask = previousTask && (previousTask.platform !== platform
      || previousTask.clientSurface !== "desktop" || previousTask.terminal_tty
      || ((previousTask.current_status === "running" || wasAntigravityAttention) && hasActiveDelegation)
      || (!["idle", "recent", "presence", "confirmed"].includes(previousTask.current_status)
        && !(validAntigravityDesktopTask
          && (wasAntigravityAttention
            || (settledRunning && sourceTimestampMs >= previousTask.changedAtMs - ANTIGRAVITY_DB_LAG_MS)))));
    const antigravityOlderCompletion = previousTask?.current_status === "confirmed"
      && (previousTask.completionId === completionId || sourceTimestampMs <= previousTask.changedAtMs
        || (previousTask.executionOrder !== undefined
          && sourceTimestampMs <= Date.parse(previousTask.executionOrder.timestamp) + ANTIGRAVITY_DB_LAG_MS));
    if (trailingPostInvocation || antigravityPassiveResume || (antigravityUnread && (
      acknowledgementForTask(normalizedPayload)?.acknowledgedCompletionId === completionId
      || antigravityProtectedTask || antigravityOlderCompletion
    ))) {
      return eventDecision(normalizedPayload, projectName, "Passive Antigravity event ignored", {
        status: previousTask?.current_status ?? (trailingPostInvocation ? "idle" : normalizedPayload.status),
        ownerProjectId: previousTask?.project_id,
      });
    }
    const antigravityKey = taskKey(normalizedPayload.project_id, normalizedPayload.task_id, normalizedPayload.agent);
    const delegatedHeadlessFailure = source === ANTIGRAVITY_STOP && clientSurface === "unknown";
    // A CLI failure without user input is actionable when the daemon can identify its parent.
    const monitoredFailure = delegatedHeadlessFailure && orchestratorAgent && (
      state.delegations.active(antigravityKey)?.parentAgent === orchestratorAgent
      || state.delegations.uniqueParent(orchestratorAgent, normalizedPayload.project_id)
    );
    if ((delegatedHeadlessFailure && !monitoredFailure)
      || (antigravityHook && normalizedPayload.antigravity_user_initiated === false && !previousTask && !monitoredFailure)) {
      return eventDecision(normalizedPayload, projectName, "Antigravity subagent or uninitiated conversation ignored");
    }
    const executionOrder = previousTask?.executionOrder
      ?? (antigravityHook ? currentAntigravitySuppressedStops.get(antigravityKey) : undefined);
    const executionNum = normalizedPayload.antigravity_execution_num;
    const antigravityTimestamp = antigravityHook || antigravityUnread ? normalizedPayload.timestamp!
      .replace(/\.(\d{3})Z$/u, (_, millis: string) => `.${millis}000000Z`) : "";
    const unnumberedStopReplay = source === ANTIGRAVITY_STOP && executionNum === undefined
      && previousTask !== undefined && ["waiting_confirm", "confirmed"].includes(previousTask.current_status);
    if (antigravityHook && executionOrder && (
      antigravityTimestamp <= executionOrder.timestamp
      || unnumberedStopReplay
      || (executionNum !== undefined && executionOrder.executionNum !== undefined
        && (executionNum < executionOrder.executionNum
          || (executionNum === executionOrder.executionNum && !executionOrder.unfinishedStop)))
    )) {
      return eventDecision(normalizedPayload, projectName, "Stale Antigravity event ignored", {
        status: previousTask?.current_status, ownerProjectId: previousTask?.project_id,
      });
    }
    if (source === ANTIGRAVITY_STOP && platform === "macos" && clientSurface === "desktop" && !terminalTty
      && normalizedPayload.status === "running"
      && !(previousTask?.platform === platform && previousTask.clientSurface === "desktop" && !previousTask.terminal_tty
        && (previousTask.current_status === "running" || wasAntigravityAttention))
      && !state.delegations.active(antigravityKey)) {
      return eventDecision(normalizedPayload, projectName, "Antigravity Stop without an active turn ignored", {
        status: previousTask?.current_status ?? "idle",
      });
    }
    const hookOrder = antigravityHook ? {
      timestamp: antigravityTimestamp,
      executionNum: executionNum ?? executionOrder?.executionNum,
      unfinishedStop: source === ANTIGRAVITY_STOP
        ? normalizedPayload.status === "running"
        : source !== "antigravity_hook_session_start" && executionOrder?.unfinishedStop === true,
    } : undefined;
    // PostInvocation and SQLite unread backfill must not advance Stop ordering.
    const nextOrder = source === "antigravity_hook_post_invocation" ? executionOrder : hookOrder ?? executionOrder;
    return {antigravityUnread, antigravityWatcherIdle, hookOrder, nextOrder};
  }

  function observeAntigravityTurn(base: TurnObservation, sourceTimestampMs: number): ObservationResult {
    const {normalizedPayload, previousTask, projectName, terminalTty, completionId} = base;
    const result = normalizeAntigravityObservation(normalizedPayload, previousTask, projectName, terminalTty,
      sourceTimestampMs, completionId);
    if (result.ok !== undefined) return result;
    const {antigravityUnread, antigravityWatcherIdle, hookOrder, nextOrder} = result;
    const effectiveDesktop = normalizedPayload.client_surface === "desktop"
      || (normalizedPayload.client_surface === undefined && previousTask?.clientSurface === "desktop");
    const sidebarProjectId = effectiveDesktop
      ? (typeof normalizedPayload.antigravity_project_id === "string"
        ? normalizedPayload.antigravity_project_id
        : previousTask?.clientSurface === "desktop" && previousTask.project_id === normalizedPayload.project_id
          ? previousTask.sidebarProjectId : undefined)
      : undefined;
    return {
      ...base, executionOrder: nextOrder, changedAtMs: antigravityUnread ? sourceTimestampMs : undefined,
      sidebarProjectId,
      keepViewed: normalizedPayload.source === "ui_user_ack" && previousTask?.agent === "antigravity",
      retainIdle: normalizedPayload.project_id !== ANTIGRAVITY_APP_PROJECT_ID,
      message: antigravityWatcherIdle ? "Antigravity session is idle" : undefined,
      onSuppressed(key) {
        if (hookOrder) setBoundedValue(currentAntigravitySuppressedStops, key, {...hookOrder, unfinishedStop: false}, CURRENT_TASK_LIMIT);
      },
      onStored(key) {
        if (hookOrder) currentAntigravitySuppressedStops.delete(key);
      },
    };
  }

  return observeAntigravityTurn;
}
