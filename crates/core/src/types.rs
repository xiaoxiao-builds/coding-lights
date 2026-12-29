use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

pub const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const CURRENT_STATE_LIVENESS_TIMEOUT_MS: i64 = 30 * 60 * 1000;
pub const DESKTOP_DORMANT_RETENTION_MS: i64 = 2 * 60 * 60 * 1000;
pub const CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS: i64 = 3 * 60 * 1000;
pub const QUOTA_RED_MUTE_AFTER_MS: i64 = 5 * 60 * 1000;
pub const QUOTA_RECOVERY_BLUE_TTL_MS: i64 = 30 * 60 * 1000;

pub const CURRENT_TASK_CAPACITY_ERROR: &str = "Current task capacity reached";
pub const CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR: &str = "Current acknowledgement capacity reached";
pub const CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR: &str = "Current conversation metadata capacity reached";
pub const STALE_WATCHER_RECONCILIATION_ERROR: &str = "Stale watcher reconciliation";
pub const STALE_ACKNOWLEDGEMENT_ERROR: &str = "Stale acknowledgement";
pub const STALE_AUTHORITATIVE_TERMINATION_ERROR: &str = "Stale authoritative termination";

pub const ANTIGRAVITY_APP_PROJECT_ID: &str = "antigravity-app";
pub const ANTIGRAVITY_RUNNING_SETTLE_MS: i64 = 3000;
pub const ANTIGRAVITY_DB_LAG_MS: i64 = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalColor {
    Green,
    Yellow,
    Red,
}

impl SignalColor {
    pub const fn priority(self) -> u8 {
        match self {
            Self::Green => 1,
            Self::Yellow => 2,
            Self::Red => 3,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Green => "green",
            Self::Yellow => "yellow",
            Self::Red => "red",
        }
    }
}

pub fn aggregate_colors<I: IntoIterator<Item = SignalColor>>(colors: I) -> SignalColor {
    let mut best = SignalColor::Green;
    for color in colors {
        if color.priority() > best.priority() {
            best = color;
        }
    }
    best
}

pub fn is_running_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "running" | "working" | "generating" | "applying_changes" | "in_progress" | "processing"
    )
}

pub fn is_failure_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "error"
            | "failed"
            | "blocked"
            | "test_failed"
            | "build_failed"
            | "hook_failed"
            | "adapter_failed"
            | "connection_failed"
    )
}

pub fn is_completion_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "completed" | "done" | "success" | "waiting_confirm"
    )
}

pub fn is_actionable_attention_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "waiting_approval" | "waiting_input" | "needs_attention" | "permission_required"
    )
}

pub fn is_idle_status(status: &str) -> bool {
    matches!(status.to_ascii_lowercase().as_str(), "idle" | "recent")
}

pub fn is_quota_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "quota_limited" | "quota_blocked" | "rate_limited"
    )
}

pub fn is_generic_lifecycle_status(status: &str) -> bool {
    matches!(
        status,
        "presence" | "idle" | "running" | "waiting_approval" | "waiting_input" | "waiting_confirm" | "failed" | "inactive"
    )
}

pub fn status_to_color(status: &str) -> SignalColor {
    let lower = status.to_ascii_lowercase();
    if is_failure_status(&lower) || matches!(lower.as_str(), "quota_blocked" | "rate_limit_blocked") {
        SignalColor::Red
    } else if is_actionable_attention_status(&lower)
        || is_completion_status(&lower)
        || matches!(lower.as_str(), "paused_by_user" | "quota_limited" | "rate_limited")
    {
        SignalColor::Yellow
    } else {
        SignalColor::Green
    }
}

/// Doubled integer rank matching JS `statusOrder` (4->8, 3->6, 2->4, 1.5->3, 1->2, 0->0).
pub fn status_order_rank(status: &str) -> u8 {
    if is_running_status(status) {
        return 4;
    }
    let lower = status.to_ascii_lowercase();
    if is_actionable_attention_status(&lower) {
        8
    } else if is_completion_status(&lower) {
        6
    } else if lower == "confirmed" {
        3
    } else if lower == "idle" || lower == "recent" {
        2
    } else {
        0
    }
}

pub fn compare_signals(a_color: SignalColor, a_status: &str, b_color: SignalColor, b_status: &str) -> Ordering {
    b_color
        .priority()
        .cmp(&a_color.priority())
        .then_with(|| status_order_rank(b_status).cmp(&status_order_rank(a_status)))
}

pub fn status_display_text(status: &str) -> String {
    if is_running_status(status) {
        return "Running".to_owned();
    }
    match status.to_ascii_lowercase().as_str() {
        "idle" => "Idle",
        "presence" => "Open",
        "running" => "Running",
        "confirmed" => "Seen",
        "inactive" => "Inactive",
        "completed" | "done" | "success" | "waiting_confirm" => "New reply",
        "waiting_approval" => "Approval",
        "waiting_input" => "Needs input",
        "needs_attention" => "Attention",
        "paused_by_user" => "Paused",
        "permission_required" => "Permission",
        "quota_limited" => "Low quota",
        "quota_blocked" => "No quota",
        "rate_limited" | "rate_limit_blocked" => "Rate limit",
        "error" | "failed" => "Failed",
        "blocked" => "Blocked",
        "test_failed" => "Test failed",
        "build_failed" => "Build failed",
        "hook_failed" => "Hook failed",
        "adapter_failed" => "Status error",
        "connection_failed" => "Offline",
        _ => return status.to_owned(),
    }
    .to_owned()
}

pub fn event_conflict_code(error: Option<&str>) -> Option<&'static str> {
    match error? {
        STALE_WATCHER_RECONCILIATION_ERROR => Some("stale_generation"),
        STALE_ACKNOWLEDGEMENT_ERROR => Some("stale_acknowledgement"),
        STALE_AUTHORITATIVE_TERMINATION_ERROR => Some("stale_authoritative_termination"),
        CURRENT_TASK_CAPACITY_ERROR => Some("task_capacity_reached"),
        CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR => Some("acknowledgement_capacity_reached"),
        CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR => Some("conversation_metadata_capacity_reached"),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventPlatform {
    #[default]
    Macos,
    Windows,
}

impl EventPlatform {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Macos => "macos",
            Self::Windows => "windows",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventVia {
    Hook,
    Watcher,
    Metadata,
    Desktop,
    Connector,
}

impl EventVia {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hook => "hook",
            Self::Watcher => "watcher",
            Self::Metadata => "metadata",
            Self::Desktop => "desktop",
            Self::Connector => "connector",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientSurface {
    Terminal,
    Desktop,
    Unknown,
}

impl ClientSurface {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Terminal => "terminal",
            Self::Desktop => "desktop",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RowKind {
    Session,
    HostPresence,
    ProjectPresence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionKind {
    Approval,
    Input,
}

impl AttentionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Approval => "approval",
            Self::Input => "input",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureKind {
    Failed,
    RateLimit,
    AdapterFailed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCode {
    UnreadUnavailable,
    AccessUnavailable,
}

impl FailureCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnreadUnavailable => "unread_unavailable",
            Self::AccessUnavailable => "access_unavailable",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionOp {
    Presence,
    Open,
    Refresh,
    End,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStartMode {
    Startup,
    Resume,
    Clear,
    Compact,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresenceScope {
    Host,
    Project,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceOp {
    Assign,
    Unlink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnOp {
    Begin,
    Progress,
    Resume,
    Attention,
    Reply,
    Idle,
    Fail,
    Background,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InteractionOp {
    Open,
    Resolve,
    Snapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundActivityKind {
    Subagent,
    Teammate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationOrigin {
    AgentExecutor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationRelation {
    SideSession,
    Fork,
    Handoff,
    Branch,
}

impl ConversationRelation {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "side_session" => Some(Self::SideSession),
            "fork" => Some(Self::Fork),
            "handoff" => Some(Self::Handoff),
            "branch" => Some(Self::Branch),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresentationOp {
    Update,
    Clear,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadReceiptSurface {
    Desktop,
    Terminal,
}

impl ReadReceiptSurface {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "desktop" => Some(Self::Desktop),
            "terminal" => Some(Self::Terminal),
            _ => None,
        }
    }
}

impl From<ReadReceiptSurface> for ClientSurface {
    fn from(value: ReadReceiptSurface) -> Self {
        match value {
            ReadReceiptSurface::Desktop => ClientSurface::Desktop,
            ReadReceiptSurface::Terminal => ClientSurface::Terminal,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InteractionHint {
    pub op: InteractionOp,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<AttentionKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provisional: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reusable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackgroundHint {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_kind: Option<BackgroundActivityKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub still_running: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_teammates: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationHint {
    pub orchestrator_agent: String,
    pub origin: DelegationOrigin,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct DelegatedModel {
    pub agent: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConversationPresentation {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation: Option<ConversationRelation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolDescriptor {
    pub id: String,
    pub display_name: String,
    pub short_label: String,
    pub rail_label: String,
    pub delegation_label: String,
    pub thread_kind: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaStatus {
    Unknown,
    Normal,
    QuotaLimited,
    QuotaBlocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaPhase {
    QuotaMuted,
    QuotaRecovered,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RemainingWindow {
    pub key: String,
    pub remaining_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaSample {
    pub windows: Vec<RemainingWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additional_limited: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlatformQuota {
    pub platform: String,
    pub status: QuotaStatus,
    pub windows: Vec<RemainingWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additional_limited: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaObservation {
    pub platform: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample: Option<QuotaSample>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_use: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clear: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_generation: Option<String>,
}

#[allow(clippy::too_many_arguments)]
pub fn is_competing_terminal_task(
    selected_project_id: &str,
    selected_agent: &str,
    selected_task_id: &str,
    selected_tty: Option<&str>,
    selected_platform: EventPlatform,
    other_project_id: &str,
    other_agent: &str,
    other_task_id: &str,
    other_tty: Option<&str>,
    other_platform: EventPlatform,
    other_status: &str,
) -> bool {
    fn norm(t: Option<&str>) -> Option<&str> {
        let s = t?.trim();
        let stripped = s.strip_prefix("/dev/").unwrap_or(s);
        (!stripped.is_empty()).then_some(stripped)
    }
    let Some(tty) = norm(selected_tty) else {
        return false;
    };
    other_platform == selected_platform
        && norm(other_tty) == Some(tty)
        && (other_task_id != selected_task_id
            || other_project_id != selected_project_id
            || other_agent != selected_agent)
        && !matches!(
            other_status.to_ascii_lowercase().as_str(),
            "idle" | "presence" | "inactive" | "confirmed"
        )
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolGroupState {
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dismissed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_phase: Option<QuotaPhase>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DesktopTask {
    pub row_kind: RowKind,
    pub opaque_jump_handle: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation: Option<ConversationPresentation>,
    pub task_id: String,
    pub project_id: String,
    pub agent: String,
    pub source: EventVia,
    pub platform: EventPlatform,
    pub current_status: String,
    pub current_color: SignalColor,
    pub last_message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_tty: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_surface: Option<ClientSurface>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_origin_surface: Option<ClientSurface>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_origin_tty: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_id: Option<String>,
    pub generation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegated_agents: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegated_models: Option<Vec<DelegatedModel>>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectSnapshot {
    pub project_id: String,
    pub project_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_path: Option<String>,
    pub current_status: String,
    pub current_color: SignalColor,
    pub last_message: String,
    pub updated_at: String,
    pub tasks: Vec<DesktopTask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotVersion {
    pub engine_epoch: String,
    pub revision: u64,
    #[serde(default)]
    pub revocation_epoch: u64,
}

impl SnapshotVersion {
    pub fn is_js_safe(&self) -> bool {
        self.revision <= MAX_JS_SAFE_INTEGER
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivitySummary {
    pub has_pending_attention: bool,
    pub all_green_running: bool,
    pub has_active_tool: bool,
}
