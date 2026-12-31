/// Deterministic single-source TypeScript protocol contract emitted from `crates/core`.
/// Verified in `cargo test` against `apps/desktop/src/generated/protocol.ts` so Rust <-> TS
/// wire types never drift.
pub fn render_typescript_protocol() -> &'static str {
    r#"// GENERATED FROM crates/core/src/protocol_ts.rs — DO NOT EDIT MANUALLY.
// Verified by `cargo test -p coding-lights-core` against Rust wire definitions.

export type BuiltinHostLane = "claude" | "codex" | "grok-build" | "antigravity";

export type SignalColor = "green" | "yellow" | "red";

export type EventPlatform = "macos" | "windows";

export type EventVia = "hook" | "watcher" | "metadata" | "desktop" | "connector";

export type ClientSurface = "terminal" | "desktop" | "unknown";

export type RowKind = "session" | "host_presence" | "project_presence";

export type ConversationRelation = "side_session" | "fork" | "handoff" | "branch";

export type QuotaStatus = "unknown" | "normal" | "quota_limited" | "quota_blocked";

export type QuotaPhase = "quota_muted" | "quota_recovered";

export type MonitorSource =
  | { kind: "host_poll"; lane: BuiltinHostLane }
  | { kind: "antigravity_attention" }
  | { kind: "external_collector"; lane: string };

export type FailureStage = "runtime" | "process" | "lifecycle" | "delivery" | "publisher";

export type FailureCause = "failed" | "timeout" | "incomplete";

export interface CollectorFailure {
  stage: FailureStage;
  cause: FailureCause;
}

export type SampleCoverage = "complete" | "partial" | "failed";

export type CapacitySubReason =
  | "missed_tasks"
  | "replay_book_full"
  | "background_evidence_full"
  | "incomplete_background_session"
  | "process_switch_limit"
  | "session_overflow_or_stale_pending_turn";

export type MonitoringIssue =
  | { code: "capacity_limit" }
  | { code: "awaiting_sample"; source: MonitorSource }
  | { code: "collector_stalled"; source: MonitorSource }
  | { code: "collector_error"; source: MonitorSource; failure: CollectorFailure };

export interface SnapshotVersion {
  engine_epoch: string;
  revision: number;
  revocation_epoch?: number;
}

export type DurationBucket =
  | "under1s"
  | "from1_to5s"
  | "from5_to12s"
  | "from12_to60s"
  | "over60s";

export type CountBucket =
  | "zero"
  | "from1_to5"
  | "from6_to25"
  | "from26_to100"
  | "over100";

export type RelativeAgeBucket =
  | "just_now"
  | "under1m"
  | "from1_to5m"
  | "from5_to15m"
  | "from15_to30m";

export type DiagnosticHint =
  | "none"
  | "wait_initial_samples"
  | "check_host_permissions"
  | "reduce_active_sessions"
  | "restart_desktop_engine";

export interface RedactedTransition {
  age: RelativeAgeBucket;
  issues: MonitoringIssue[];
  capacity_sub_reasons: CapacitySubReason[];
  sample_duration?: DurationBucket;
}

export interface RedactedDiagnostics {
  schema_version: number;
  engine_available: boolean;
  server_ready: boolean;
  monitoring_ready: boolean;
  enabled_capability_categories: string[];
  active_issues: MonitoringIssue[];
  capacity_sub_reasons: CapacitySubReason[];
  live_task_bucket: CountBucket;
  recent_transitions: RedactedTransition[];
  next_step: DiagnosticHint;
}

export interface DelegatedModel {
  agent: string;
  model: string;
}

export interface ConversationPresentation {
  id: string;
  title?: string;
  parent_id?: string;
  parent_title?: string;
  relation?: ConversationRelation;
}

export type DiagnosticCode =
  | "unread_unavailable"
  | "access_unavailable"
  | "session_switch_capacity"
  | "autonomous_capacity";

export interface ToolDescriptor {
  readonly id: string;
  readonly display_name: string;
  readonly short_label: string;
  readonly rail_label: string;
  readonly delegation_label: string;
  readonly thread_kind: "session" | "thread" | "conversation";
  readonly aliases: readonly string[];
  readonly capabilities: readonly string[];
}

export interface RemainingWindow {
  key: string;
  remaining_percent: number;
  reset_at?: number;
}

export interface PlatformQuota {
  platform: string;
  status: QuotaStatus;
  windows: RemainingWindow[];
  blocked?: boolean;
  additional_limited?: boolean;
}

export interface ToolGroupState {
  agent: string;
  dismissed?: boolean;
  quota_phase?: QuotaPhase;
}

export interface DesktopTask {
  row_kind: RowKind;
  opaque_jump_handle: string;
  group_label?: string;
  conversation?: ConversationPresentation;
  task_id: string;
  project_id: string;
  agent: string;
  source: EventVia;
  platform: EventPlatform;
  current_status: string;
  current_color: SignalColor;
  last_message: string;
  diagnostic_code?: DiagnosticCode;
  cwd?: string;
  terminal_tty?: string;
  client_surface?: ClientSurface;
  reply_origin_surface?: ClientSurface;
  reply_origin_tty?: string;
  completion_id?: string;
  generation: string;
  delegated_agents?: string[];
  delegated_models?: DelegatedModel[];
  updated_at: string;
}

export interface ProjectSnapshot {
  project_id: string;
  project_name: string;
  repo_path?: string;
  current_status: string;
  current_color: SignalColor;
  last_message: string;
  updated_at: string;
  tasks: DesktopTask[];
}

export type MainRailItem =
  | { kind: "attention"; label: string; count: number }
  | { kind: "quota_recovered"; label: string }
  | { kind: "quota_blocked"; label: string }
  | { kind: "quota_limited"; label: string }
  | { kind: "quota_percent"; label: string; percent: string };

export interface MainWindowView {
  version: SnapshotVersion;
  global_color: SignalColor;
  active_colors: SignalColor[];
  monitoring_issues: MonitoringIssue[];
  monitoring_incomplete: boolean;
  monitoring_ready: boolean;
  attention_project_count: number;
  red_count: number;
  yellow_count: number;
  green_count: number;
  running_count: number;
  approval_count: number;
  completed_count: number;
  rail_items: MainRailItem[];
  rail_recovered_blue: boolean;
  has_active_attention: boolean;
  red_issue_keys: string[];
}

export interface PanelWindowView {
  version: SnapshotVersion;
  tools: ToolDescriptor[];
  projects: ProjectSnapshot[];
  quotas: PlatformQuota[];
  tool_states: ToolGroupState[];
  global_color: SignalColor;
  monitoring_issues: MonitoringIssue[];
}

export interface SetupHostSignal {
  lane: BuiltinHostLane;
  ready: boolean;
  observed: boolean;
  active_count: number;
  attention_count: number;
  color?: SignalColor;
  degraded: boolean;
}

export interface SetupWindowView {
  version: SnapshotVersion;
  tools: ToolDescriptor[];
  monitoring_issues: MonitoringIssue[];
  server_ready: boolean;
  monitoring_ready: boolean;
  global_color: SignalColor;
  host_signals: SetupHostSignal[];
}

export interface BreakWindowView {
  version: SnapshotVersion;
  global_color: SignalColor;
  has_pending_attention: boolean;
  all_green_running: boolean;
  has_active_tool: boolean;
}
"#
}
