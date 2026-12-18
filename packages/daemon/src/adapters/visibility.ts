import { ANTIGRAVITY_WATCHER, CLAUDE_PROCESS_TASK_ID_PATTERN, isClaudeCodeAgent } from "./sources.js";
import { canDelegateStatus as isDelegatableChildStatus } from "../state/delegation-table.js";
import { GENERIC_EVENT_SOURCE, SUPPORTED_EVENT_STATUSES, isCompletionStatus, isFailureStatus, isIdleStatus } from "../event-contract.js";
import { type TaskView } from "../state/store.js";
import {
  ANTIGRAVITY_APP_PROJECT_ID, ANTIGRAVITY_APP_TASK_ID, ANTIGRAVITY_UNLINKED_PROJECT_ID,
  CODEX_UNREAD_UNAVAILABLE, CODEX_UNREAD_GUIDANCE, CODEX_ACCESS_GUIDANCE,
  isExtensionTool, isRunningStatus, resolveToolDescriptor, statusDisplayText,
} from "@coding-lights/shared";
import type { DesktopTask } from "@coding-lights/shared";

export function isProviderPresenceTask(
  task: Pick<
    TaskView,
    | "agent"
    | "project_id"
    | "ownerSource"
    | "platform"
    | "task_id"
    | "current_status"
    | "current_color"
    | "cwd"
    | "terminal_tty"
    | "clientSurface"
  >,
): boolean {
  const status = task.current_status.toLowerCase();
  if (task.ownerSource === GENERIC_EVENT_SOURCE && status === "presence") return true;
  if (task.current_color !== "green") return false;
  if (task.agent === "claude-code" && task.platform === "macos" && status === "idle") {
    if (
      task.ownerSource === "claude_desktop_watcher"
      && task.project_id === "claude-desktop"
      && /^claude-desktop-process-[1-9][0-9]*-[0-9a-f]{32}$/u.test(task.task_id)
      && !(task.cwd || "").trim()
      && !(task.terminal_tty || "").trim()
    ) return true;
    if (
      task.ownerSource === "claude_code_watcher"
      && CLAUDE_PROCESS_TASK_ID_PATTERN.test(task.task_id)
    ) return true;
  }
  if (task.agent === "grok-build" && task.platform === "macos" && status === "idle") {
    if (
      task.ownerSource === "grok_build_macos_watcher"
      && /^grok-build-macos-process-[1-9][0-9]*-[0-9a-f]{32}$/u.test(task.task_id)
    ) return true;
    if (
      task.ownerSource === "grok_build_workspace_watcher"
      && /^grok-build-workspace-[0-9a-f]{32}$/u.test(task.task_id)
    ) return true;
  }
  if (
    ["codex", "codex-cli", "codex-desktop", "openai-codex"].includes(task.agent.toLowerCase())
    && task.platform === "macos"
    && status === "idle"
  ) {
    if (
      task.ownerSource === "codex-desktop-adapter"
      && task.project_id === "codex-desktop-presence"
      && /^codex-desktop-process-[1-9][0-9]*-[0-9a-f]{16}$/u.test(task.task_id)
    ) return true;
    if (
      task.ownerSource === "codex-cli-adapter"
      && (/^codex-cli-tty-[a-z0-9_-]+-[0-9a-f]{16}$/u.test(task.task_id)
        || /^codex-cli-process-[1-9][0-9]*-[0-9a-f]{16}$/u.test(task.task_id))
    ) return true;
  }
  if (task.agent === "antigravity" && task.platform === "macos") {
    if (
      task.ownerSource === "antigravity_watcher"
      && task.project_id === ANTIGRAVITY_APP_PROJECT_ID
      && ANTIGRAVITY_APP_TASK_ID.test(task.task_id)
      && status === "idle"
    ) return true;
    if (
      task.ownerSource === "antigravity_hook_session_start"
      && task.project_id === ANTIGRAVITY_UNLINKED_PROJECT_ID
      && status === "presence"
    ) return true;
  }
  if (task.platform === "windows" && task.ownerSource === "windows_platform_watcher" && status === "idle") {
    return /^(?:grok-build|claude|codex)-windows-process-[1-9][0-9]*-[0-9]{14,21}$/u.test(task.task_id);
  }
  return false;
}

export function isHeadlessProcessRow(task: TaskView): boolean {
  return (task.clientSurface === "unknown" && (task.delegationOrigin === "agent_executor" || task.delegationReleased === true)
    && isDelegatableChildStatus(task.current_status))
    || (task.ownerSource === "codex-cli-adapter" && task.task_id.startsWith("codex-cli-process-") && !task.terminal_tty)
    || (task.ownerSource === "claude_code_watcher" && task.task_id.startsWith("claude-cli-process-") && !task.terminal_tty)
    || (task.ownerSource === "grok_build_macos_watcher" && task.task_id.startsWith("grok-build-macos-process-")
      && task.clientSurface === "unknown");
}

export function desktopVisibility(task: TaskView): "visible" | "hidden" | "requires_open_tool" {
  if (isHeadlessProcessRow(task)) return "hidden";
  const executor = task.delegationOrigin || task.delegationReleased;
  // Explicit hook failures with a proven parent remain actionable under the existing wire contract.
  if (executor && task.current_status === "failed" && !isExtensionTool(task.agent)) return "visible";
  if (executor && (isExtensionTool(task.agent) || task.agent === "antigravity" || task.clientSurface === "unknown")) {
    return isDelegatableChildStatus(task.current_status) ? "hidden" : "requires_open_tool";
  }
  if (isClaudeCodeAgent(task.agent) && isIdleStatus(task.current_status) && !task.terminal_tty
    && task.dormantSinceMs === undefined && !isProviderPresenceTask(task)) return "hidden";
  return "visible";
}

export function safeEventMessage(
  agent: string,
  status: string,
  source: string,
  input?: string,
): string {
  const label = safeAgentLabel(agent);
  const normalizedStatus = status.toLowerCase();
  if (normalizedStatus === "adapter_failed" && source === "codex-desktop-adapter") {
    return input === CODEX_UNREAD_UNAVAILABLE ? CODEX_UNREAD_GUIDANCE : CODEX_ACCESS_GUIDANCE;
  }
  if (label === "Antigravity") {
    if (normalizedStatus === "confirmed" || normalizedStatus === "waiting_confirm") return statusDisplayText(normalizedStatus);
    if (normalizedStatus === "failed") return "Antigravity task ended unexpectedly";
    if (source === ANTIGRAVITY_WATCHER && normalizedStatus === "running") return "Antigravity is running";
    if (source === ANTIGRAVITY_WATCHER || normalizedStatus === "presence") return "Antigravity is open";
  }
  if (label === "Grok Build") {
    if (normalizedStatus === "needs_attention") return "Grok Build needs plan approval";
    if (isCompletionStatus(normalizedStatus)) return "New reply from Grok Build";
    if (normalizedStatus === "rate_limit_blocked") return "Grok Build rate limit reached";
    if (isFailureStatus(normalizedStatus)) return "Grok Build failed";
    if (normalizedStatus === "running" && source === "grok_build_hook_user_prompt_submit") {
      return "Grok Build started processing the request";
    }
  }
  if (isRunningStatus(normalizedStatus)) return `${label} is running`;
  if (isIdleStatus(normalizedStatus)) return `${label} is idle`;
  if (normalizedStatus === "inactive") return `${label} session ended`;
  if (isCompletionStatus(normalizedStatus)) return "New reply";
  if (normalizedStatus === "confirmed") return "Seen";
  if (normalizedStatus === "waiting_input") return `${label} needs input`;
  if (["waiting_approval", "permission_required"].includes(normalizedStatus)) return `${label} needs approval`;
  if (normalizedStatus === "needs_attention") return `${label} needs attention`;
  return SUPPORTED_EVENT_STATUSES.has(normalizedStatus)
    ? `${label} ${statusDisplayText(normalizedStatus).toLowerCase()}`
    : `${label} status updated`;
}

function safeAgentLabel(agent: string): string {
  if (agent?.toLowerCase() === "claude-desktop") return "Claude Desktop";
  return resolveToolDescriptor(agent)?.display_name ?? "Coding Lights";
}

export function rowKind(task: TaskView): DesktopTask["row_kind"] {
  if (!isProviderPresenceTask(task)) return "session";
  if (task.ownerSource === GENERIC_EVENT_SOURCE || task.platform === "windows" || task.ownerSource === "codex-cli-adapter"
    || (task.ownerSource === "grok_build_macos_watcher" && task.clientSurface !== "desktop")) {
    return task.cwd ? "project_presence" : "host_presence";
  }
  return "host_presence";
}

export function taskGroupLabel(task: TaskView) {
  return task.agent === "grok-build" && task.ownerSource === "grok_build_macos_watcher" && task.clientSurface === "terminal"
    ? {group_label: "Grok Build CLI"} : {};
}
