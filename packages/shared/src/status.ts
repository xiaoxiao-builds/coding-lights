import type { SignalColor, Task } from "./types.js";

export const RUNNING_STATUSES = [
  "running",
  "working",
  "generating",
  "applying_changes",
  "in_progress",
  "processing",
] as const;

const RUNNING_STATUS_SET = new Set<string>(RUNNING_STATUSES);

export function isRunningStatus(status: unknown): boolean {
  return typeof status === "string"
    && RUNNING_STATUS_SET.has(status.toLowerCase());
}

const FAILURE_STATUSES = [
  "error", "failed", "blocked", "test_failed",
  "build_failed", "hook_failed", "adapter_failed", "connection_failed",
];
const COMPLETION_STATUSES = ["completed", "done", "success", "waiting_confirm"];
const ACTION_STATUSES = ["waiting_approval", "waiting_input", "needs_attention", "permission_required"];

export function isFailureStatus(status: string): boolean {
  return FAILURE_STATUSES.includes(status.toLowerCase());
}

export function isCompletionStatus(status: string): boolean {
  return COMPLETION_STATUSES.includes(status.toLowerCase());
}

export const lifecycleStatuses = Object.freeze(["presence", "idle", "running", "waiting_approval", "waiting_input", "waiting_confirm", "failed", "inactive"]);

export function isGenericLifecycleStatus(status: string): boolean {
  return lifecycleStatuses.includes(status);
}

// A host establishes that the reply was seen. Bind its receipt to that snapshot only.
export function viewedReply(generation: string | undefined, completionId?: string) {
  if (!generation || !/^[0-9a-f]{32}$/u.test(generation)) throw new Error("Viewed task is missing a valid generation");
  return {
    source: "ui_user_ack", status: "confirmed", expected_generation: generation,
    ...(completionId ? { completion_id: completionId } : {}),
  } as const;
}

type TerminalTask = Pick<Task, "project_id" | "agent" | "task_id" | "terminal_tty" | "platform" | "current_status">;

// A foreground tab identifies a reply only while no other active task shares it.
// Both the UI and the daemon use this rule. Passive process rows are not turns.
export function isCompetingTerminalTask(selected: TerminalTask, other: TerminalTask): boolean {
  const tty = selected.terminal_tty?.trim().replace(/^\/dev\//u, "");
  return Boolean(tty) && other.platform === selected.platform
    && other.terminal_tty?.trim().replace(/^\/dev\//u, "") === tty
    && (other.task_id !== selected.task_id || other.project_id !== selected.project_id || other.agent !== selected.agent)
    && !["idle", "presence", "inactive", "confirmed"].includes(other.current_status.toLowerCase());
}

export function isActionableAttentionStatus(status: string): boolean {
  return ACTION_STATUSES.includes(status.toLowerCase());
}

const RED_STATUSES = [...FAILURE_STATUSES, "quota_blocked", "rate_limit_blocked"];
const YELLOW_STATUSES = [
  ...ACTION_STATUSES, ...COMPLETION_STATUSES, "paused_by_user", "quota_limited", "rate_limited",
];

export function statusToColor(status: string): SignalColor {
  const normalized = status.toLowerCase();
  if (RED_STATUSES.includes(normalized)) return "red";
  if (YELLOW_STATUSES.includes(normalized)) return "yellow";
  return "green";
}

export function colorPriority(color: SignalColor): number {
  if (color === "red") return 3;
  if (color === "yellow") return 2;
  return 1;
}

export function aggregateColors(colors: SignalColor[]): SignalColor {
  if (colors.includes("red")) return "red";
  if (colors.includes("yellow")) return "yellow";
  return "green";
}

export function generateEventId(): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const time = now.getTime().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `evt_${date}_${time}_${rand}`;
}

const STATUS_DISPLAY: Record<string, string> = {
  idle: "Idle", presence: "Open", running: "Running", confirmed: "Seen", inactive: "Inactive",
  completed: "New reply", done: "New reply", success: "New reply", waiting_confirm: "New reply",
  waiting_approval: "Approval", waiting_input: "Needs input", needs_attention: "Attention",
  paused_by_user: "Paused", permission_required: "Permission", quota_limited: "Low quota",
  quota_blocked: "No quota", rate_limited: "Rate limit", rate_limit_blocked: "Rate limit",
  error: "Failed", failed: "Failed", blocked: "Blocked", test_failed: "Test failed",
  build_failed: "Build failed", hook_failed: "Hook failed", adapter_failed: "Status error",
  connection_failed: "Offline",
};

export function statusDisplayText(status: string): string {
  if (isRunningStatus(status)) return "Running";
  return STATUS_DISPLAY[status.toLowerCase()] || status;
}
