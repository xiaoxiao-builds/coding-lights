export type SignalColor = "green" | "yellow" | "red";
export type QuotaStatus = "quota_limited" | "quota_blocked";
export type ClaudeSessionStartSource = "startup" | "resume" | "clear" | "compact";
export type OrchestratorAgent = string;
export type DelegationOrigin = "agent_executor";

export interface DelegatedModel {
  agent: OrchestratorAgent;
  model: string;
}

export function isModelId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128
    && value.split("/").every(part => /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/u.test(part));
}

export interface ConversationPresentation {
  id: string;
  title?: string;
  parent_id?: string;
  parent_title?: string;
  relation?: "side_session" | "fork" | "handoff" | "branch";
}

export const CODEX_HOOK_STATUSES = {
  codex_hook_session_start: "idle",
  codex_hook_user_prompt_submit: "running",
  codex_hook_pre_model_request: "running",
  codex_hook_pre_tool_use: "waiting_input",
  codex_hook_post_tool_use: "running",
  codex_hook_stop: "waiting_confirm",
  codex_hook_interrupt: "idle",
  codex_hook_session_end: "inactive",
} as const;
export const CODEX_HOOK_SOURCES = Object.keys(CODEX_HOOK_STATUSES);

export const ANTIGRAVITY_HOOK_SOURCES = [
  "antigravity_hook_session_start", "antigravity_hook_pre_invocation",
  "antigravity_hook_post_tool_use", "antigravity_hook_post_invocation", "antigravity_hook_stop",
] as const;
export const ANTIGRAVITY_APP_PROJECT_ID = "antigravity-app";
export const ANTIGRAVITY_UNLINKED_PROJECT_ID = "antigravity-unlinked";
export const ANTIGRAVITY_DESKTOP_UNREAD_SOURCE = "antigravity_desktop_unread";
export const ANTIGRAVITY_RUNNING_SETTLE_MS = 3000;
export const ANTIGRAVITY_DB_LAG_MS = 2000;
export const ANTIGRAVITY_METADATA_SOURCE = "antigravity_metadata";
export const ANTIGRAVITY_APP_TASK_ID = /^antigravity-app-process-[1-9][0-9]*-[A-Za-z]{3} [A-Za-z]{3} [1-9][0-9]? [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$/u;

export function isAntigravityConversationId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value === value.trim() && value !== "unknown" && !value.startsWith("antigravity-app-process-")
    && !/\p{Cc}/u.test(value);
}

export function isAntigravityConversationJumpId(value: unknown): value is string {
  return isAntigravityConversationId(value) && value !== ANTIGRAVITY_APP_PROJECT_ID
    && value !== "." && !value.includes("..") && /^[A-Za-z0-9._-]+$/u.test(value);
}

export interface PostEventPayload {
  project_id: string;
  project_name?: string;
  agent: string;
  task_id: string;
  status: string;
  message?: string;
  cwd?: string;
  terminal_tty?: string;
  client_surface?: "terminal" | "desktop" | "unknown";
  claude_desktop_session_id?: string;
  conversation?: ConversationPresentation | null;
  linked_process_task_id?: string;
  codex_turn_id?: string;
  codex_process_instance?: string;
  claude_session_start_source?: ClaudeSessionStartSource;
  autonomous_id?: string;
  autonomous_count?: number;
  autonomous_active?: boolean;
  antigravity_execution_num?: number;
  antigravity_continuation_active?: boolean;
  antigravity_user_initiated?: boolean;
  antigravity_project_id?: string | null;
  source: string;
  platform?: "macos" | "windows";
  timestamp?: string;
  completion_id?: string;
  expected_generation?: string;
  orchestrator_agent?: OrchestratorAgent;
  delegation_origin?: DelegationOrigin;
}

export interface Project {
  project_id: string;
  project_name: string;
  repo_path?: string;
  current_status: string;
  current_color: SignalColor;
  last_message?: string;
  updated_at?: string;
  tasks: DesktopTask[];
}

export interface DesktopTask {
  row_kind: "host_presence" | "project_presence" | "session";
  group_label?: string;
  opaque_jump_handle: string;
  task_id: string;
  project_id: string;
  agent: string;
  source?: string;
  platform?: string;
  current_status: string;
  current_color: SignalColor;
  last_message?: string;
  cwd?: string;
  terminal_tty?: string;
  client_surface?: "terminal" | "desktop" | "unknown";
  conversation?: ConversationPresentation;
  linked_process_task_id?: string;
  completion_id?: string;
  generation?: string;
  delegated_agents?: OrchestratorAgent[];
  delegated_models?: DelegatedModel[];
  updated_at?: string;
}

export type Task = DesktopTask;

export interface ReconcileTask extends Omit<DesktopTask, "row_kind" | "group_label" | "opaque_jump_handle"> {
  claude_desktop_session_id?: string;
  antigravity_project_id?: string;
  codex_process_instance?: string;
  codex_hook_session?: true;
  orchestrator_agent?: OrchestratorAgent;
  delegation_origin?: DelegationOrigin;
}

export interface ReconcileProject extends Omit<Project, "tasks"> {
  tasks: ReconcileTask[];
}

export interface SnapshotVersion {
  daemon_epoch: string;
  revision: number;
}

export type MonitoringReason = "capacity" | "monitor" | (string & {});

export interface DesktopSnapshot extends Partial<SnapshotVersion> {
  monitoring_incomplete?: true;
  monitoring_reasons?: MonitoringReason[];
  global_color: SignalColor;
  tools: import("./tool-descriptor.js").ToolDescriptor[];
  quotas?: import("./platform-quota.js").PlatformQuota[];
  tool_states?: import("./platform-quota.js").ToolGroupState[];
  projects: Project[];
}

export type WsMessage =
  | ({ type: "snapshot_stale" } & SnapshotVersion)
  | {
    type: "project_status_updated";
    project: {
      project_id: string;
      project_name: string;
      color: SignalColor;
      status: string;
      message?: string;
      completed: true;
    };
  }
  | {
    type: "global_status_updated";
    global_color: SignalColor;
  }
  | ({ type: "projects_snapshot" } & DesktopSnapshot)
  | {
    type: "health_updated";
    status: "running" | "degraded";
    state_store: "memory";
  };

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  code?: string;
}


export type JumpPrecision = "exact_session" | "window";

export type ResolvedJumpTarget = {
  handle: string;
  target_label: string;
} & (
  | { kind: "terminal_tty"; planned_precision: "exact_session"; detail: string; terminalApp: "terminal" | "iterm2"; workspace_fallback?: true }
  | { kind: "deep_link_uri"; planned_precision: "exact_session"; uri: string }
  | { kind: "ax_focus"; planned_precision: "exact_session"; bundle_id: string; detail: string;
      projectName?: string; workspaceName?: string; sidebarProjectId?: string; conversationTitle?: string; unlinked?: boolean }
  | { kind: "app_window"; planned_precision: JumpPrecision; bundle_id: string; workspaceName?: string }
);

export interface NativeJumpResult {
  actual_precision: JumpPrecision | "accessibility_required" | "requested";
  action: string;
  detail: string | null;
  handle: string;
}
