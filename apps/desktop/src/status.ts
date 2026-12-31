import type { SignalColor } from "./generated/protocol.ts";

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

export function isCompletionStatus(status: string): boolean {
  return COMPLETION_STATUSES.includes(status.toLowerCase());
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
