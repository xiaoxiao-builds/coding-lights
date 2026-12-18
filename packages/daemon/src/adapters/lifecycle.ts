import { ANTIGRAVITY_HOOK_SOURCE_SET, ANTIGRAVITY_STOP, ANTIGRAVITY_WATCHER,
  CLAUDE_PROCESS_TASK_ID_PATTERN, CLAUDE_SEMANTIC_TASK_SOURCES, GROK_BUILD_SEMANTIC_TASK_SOURCES } from "./sources.js";
import { isGrokBuildAgent } from "./grok-build.js";
import { GENERIC_EVENT_SOURCE, COMPLETION_TRANSITION_MAX_AGE_MS, type ProcessEventPayload, isIdleStatus,
  isNotifiableActiveStatus, CURRENT_GROK_BUILD_WORKSPACE_LIVENESS_TIMEOUT_MS, CURRENT_STATE_LIVENESS_TIMEOUT_MS,
  CLAUDE_UNLINKED_PROJECT_ID, GROK_BUILD_WORKSPACE_WATCHER_LEASE_PATTERN, type CurrentStateWatcherLease } from "../event-contract.js";
import type { TaskView } from "../state/store.js";
import { taskKey } from "../state/session-table.js";
import type { Acknowledgement, ExecutionOrder, TurnOrder } from "../state/turn-table.js";
import { ANTIGRAVITY_APP_PROJECT_ID, ANTIGRAVITY_DESKTOP_UNREAD_SOURCE, CODEX_HOOK_SOURCES,
  isRunningStatus, resolveToolDescriptor } from "@coding-lights/shared";

export function shouldInferCompletionFromIdle(
  agent: string,
  status: string,
  previousTask?: TaskView,
): boolean {
  const normalizedAgent = agent.toLowerCase();
  if (normalizedAgent === "codex-desktop" || normalizedAgent === "antigravity" || isGrokBuildAgent(normalizedAgent)) return false;
  if (!isIdleStatus(status) || !previousTask) return false;
  return isNotifiableActiveStatus(previousTask.current_status)
    && Date.now() - previousTask.observedAtMs <= COMPLETION_TRANSITION_MAX_AGE_MS;
}

export function isNewUserTurnSource(source: string): boolean {
  const normalized = source.toLowerCase();
  return normalized === "claude_code_user_prompt_submit_hook"
    || normalized === "codex_hook_user_prompt_submit" || normalized === "grok_build_hook_user_prompt_submit";
}

export function authoritativeTerminationIsStale(
  payload: ProcessEventPayload,
  previousTask: TaskView | undefined,
  previousAcknowledgement: Acknowledgement | undefined,
  platform: "macos" | "windows",
): boolean {
  if (payload.status.toLowerCase() !== "inactive") return false;
  const source = payload.source;
  let taskSources: ReadonlySet<string>;
  let acknowledgementSources: ReadonlySet<string>;
  if (source === "claude_code_session_end_hook") {
    if (
      payload.task_id === "unknown"
      || /^claude-(?:cli|desktop)-process-/u.test(payload.task_id)
    ) return true;
    taskSources = CLAUDE_SEMANTIC_TASK_SOURCES;
    acknowledgementSources = new Set(["ui_user_ack"]);
  } else if (source === "grok_build_hook_session_end") {
    if (!/^grok-build-hook-\S+$/u.test(payload.task_id)) return true;
    taskSources = GROK_BUILD_SEMANTIC_TASK_SOURCES;
    acknowledgementSources = new Set(["ui_user_ack"]);
  } else {
    return false;
  }
  if (
    previousTask
    && (
      previousTask.project_id !== payload.project_id
      || previousTask.platform !== platform
      || (!taskSources.has(previousTask.ownerSource)
        && !(source === "claude_code_session_end_hook"
          && previousTask.ownerSource === "claude_code_session_end_hook"
          && previousTask.clientSurface === "desktop"
          && previousTask.platform === "macos"
          && previousTask.dormantSinceMs !== undefined
          && Boolean(previousTask.desktopHostId)
          && !previousTask.terminal_tty)
        && !(previousTask.ownerSource === "ui_user_ack"
          && previousTask.current_status === "confirmed"
          && (previousTask.clientSurface === "desktop"
            || (source === "grok_build_hook_session_end"
              && /^grok-build-hook-\S+$/u.test(previousTask.task_id)))))
    )
  ) return true;
  return Boolean(
    previousAcknowledgement
    && (
      previousAcknowledgement.platform !== platform
      || !acknowledgementSources.has(previousAcknowledgement.ownerSource)
    )
  );
}

// A process binding belongs to its watcher. Connector IDs are local to
// their tool, even when they happen to match a native process identifier.
export function boundProcessKey(processTaskId: string): string {
  return taskKey(CLAUDE_UNLINKED_PROJECT_ID, processTaskId, "claude-code");
}

export function ownsProcessBinding(task: TaskView): boolean {
  return task.agent === "claude-code" && task.ownerSource === "claude_code_watcher"
    && CLAUDE_PROCESS_TASK_ID_PATTERN.test(task.task_id);
}

export function isWorkspaceWatcherLease(lease: CurrentStateWatcherLease): boolean {
  return GROK_BUILD_WORKSPACE_WATCHER_LEASE_PATTERN.test(lease);
}

export function currentWatcherLeaseForTask(
  task: TaskView,
): CurrentStateWatcherLease | undefined {
  if (task.ownerSource === "grok_build_workspace_watcher") return undefined;
  if (task.platform === "windows") return "windows";
  if (task.platform && task.platform !== "macos") return undefined;
  const agent = resolveToolDescriptor(task.agent)?.id;
  if (agent === "antigravity") return "antigravity-macos";
  if (agent === "grok-build") return "grok-build-macos";
  if (agent === "claude-code") {
    return "claude-macos";
  }
  if (agent === "codex-desktop") {
    return "codex-macos";
  }
  return undefined;
}

export function currentStateLivenessTimeoutMs(task: TaskView): number {
  return task.ownerSource === "grok_build_workspace_watcher" || task.ownerSource === ANTIGRAVITY_WATCHER
    ? CURRENT_GROK_BUILD_WORKSPACE_LIVENESS_TIMEOUT_MS
    : CURRENT_STATE_LIVENESS_TIMEOUT_MS;
}

export function replacesSurface(source: string): boolean {
  return source === GENERIC_EVENT_SOURCE || CODEX_HOOK_SOURCES.includes(source) || ANTIGRAVITY_HOOK_SOURCE_SET.has(source)
    || source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE
    || source === "codex-desktop-adapter"
    || source === "codex_desktop_unread";
}

export function changedHostTurn(existing: TaskView, source: string, turn?: TurnOrder, execution?: ExecutionOrder) {
  return (source === "antigravity_hook_pre_invocation" && existing.executionOrder?.timestamp !== execution?.timestamp)
    || (source === "codex_hook_user_prompt_submit" && existing.turnOrder?.timestamp !== turn?.timestamp)
    || (source === ANTIGRAVITY_STOP && existing.executionOrder?.executionNum !== execution?.executionNum);
}

export function releasesChildren(source: string, status: string) {
  return (source === ANTIGRAVITY_STOP && !isRunningStatus(status)) || (isNewUserTurnSource(source) && isRunningStatus(status));
}

export function canOwnDelegation(projectId: string) {
  return !projectId.endsWith("-unlinked") && !projectId.endsWith("-presence") && projectId !== ANTIGRAVITY_APP_PROJECT_ID;
}
