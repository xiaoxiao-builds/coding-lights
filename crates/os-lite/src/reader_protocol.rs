use coding_lights_core::health::SampleCoverage;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const MAX_READER_REQUEST_BYTES: usize = 256 * 1024;
pub const MAX_READER_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ReaderRequest {
    AntigravityAttention(AntigravityAttentionRequest),
    CodexStateDb(CodexStateDbRequest),
    CodexGlobalState(CodexGlobalStateRequest),
    GrokBuildMetadata(GrokBuildMetadataRequest),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ReaderResponse {
    AntigravityAttention(Box<AntigravityAttentionResponse>),
    CodexStateDb(CodexStateDbResponse),
    CodexGlobalState(CodexGlobalStateResponse),
    GrokBuildMetadata(GrokBuildMetadataResponse),
    Error { code: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityTrackedTask {
    pub task_id: String,
    pub status: String,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub backfill: bool,
    #[serde(default)]
    pub has_active_delegation: bool,
    #[serde(default)]
    pub current_title: Option<String>,
    #[serde(default)]
    pub current_sidebar_project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityAttentionRequest {
    pub database_path: String,
    pub desktop_open: bool,
    pub now_ms: i64,
    #[serde(default)]
    pub tracked_tasks: Vec<AntigravityTrackedTask>,
    #[serde(default)]
    pub include_titles: bool,
    #[serde(default)]
    pub include_receipts: bool,
    #[serde(default)]
    pub include_workspace_metadata: bool,
    /// Optional test hook: when set, inspects after sleeping `test_delay_ms` (capped in debug/test only).
    #[serde(default)]
    pub batch_overflow: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AntigravityAttentionKind {
    WaitingApproval,
    WaitingInput,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AntigravityAttentionFinding {
    pub conversation_id: String,
    pub attention: AntigravityAttentionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_project_id: Option<String>,
    pub from_descendant: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AntigravityNewRunning {
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_project_id: Option<String>,
    pub requires_delegation: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AntigravityUnreadItem {
    pub conversation_id: String,
    pub completion_id: String,
    pub modified_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AntigravityPartialReasons {
    pub active_rows_overflow: bool,
    pub summary_truncated: bool,
    pub descendant_overflow: bool,
    pub unknown_waiting_field: bool,
    pub missing_lifecycle_column: bool,
    pub batch_overflow: bool,
}

impl AntigravityPartialReasons {
    pub fn any(&self) -> bool {
        self.active_rows_overflow
            || self.summary_truncated
            || self.descendant_overflow
            || self.unknown_waiting_field
            || self.missing_lifecycle_column
            || self.batch_overflow
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AntigravityAttentionResponse {
    pub coverage: SampleCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub partial_reasons: AntigravityPartialReasons,
    pub attention_findings: Vec<AntigravityAttentionFinding>,
    /// Waiting tasks confirmed clear of attention (MUST ONLY be acted upon when `coverage == Complete`!).
    pub cleared_waiting_ids: Vec<String>,
    pub resumed_running_ids: Vec<String>,
    pub idle_ids: Vec<String>,
    pub retired_ids: Vec<String>,
    pub archived_ids: Vec<String>,
    pub viewed_ids: Vec<String>,
    pub new_running: Vec<AntigravityNewRunning>,
    pub unread: Vec<AntigravityUnreadItem>,
    pub titles: BTreeMap<String, Option<String>>,
    pub sidebar_projects: BTreeMap<String, Option<String>>,
    pub workspace_assignments: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexStateDbRequest {
    pub database_path: String,
    pub expected_identity_key: String,
    #[serde(default)]
    pub receipt_thread_ids: Vec<String>,
    #[serde(default)]
    pub tracked_desktop_thread_ids: Vec<String>,
    #[serde(default)]
    pub include_cold_boot_unread: bool,
    #[serde(default)]
    pub title_thread_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CodexTurnReadReceipt {
    Read {
        last_published_turn_hash: String,
        revision: String,
    },
    Unread {
        last_published_turn_hash: String,
        revision: String,
    },
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexColdBootUnread {
    pub thread_id: String,
    pub last_published_turn_hash: String,
    pub revision: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexPresentationRow {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexStateDbResponse {
    pub loaded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub receipts_table_available: bool,
    pub cold_boot_available: bool,
    pub receipts_by_thread: BTreeMap<String, CodexTurnReadReceipt>,
    #[serde(default)]
    pub non_interactive_thread_ids: Vec<String>,
    pub cold_boot_unread: Vec<CodexColdBootUnread>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presentations: Option<BTreeMap<String, Option<CodexPresentationRow>>>,
    #[serde(default)]
    pub presentations_failed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexGlobalStateRequest {
    pub database_path: String,
    pub requested_thread_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexGlobalStateResponse {
    pub loaded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub local_projects_loaded: bool,
    pub thread_project_assignments_loaded: bool,
    pub thread_project_mappings_complete: bool,
    pub project_roots_by_id: BTreeMap<String, Vec<String>>,
    pub thread_project_ids: BTreeMap<String, String>,
    pub projectless_thread_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrokBuildMetadataRequest {
    pub home_dir: String,
    #[serde(default)]
    pub view_ids: Vec<String>,
    #[serde(default)]
    pub presentation_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrokBuildViewState {
    pub has_unread_messages: Option<i64>,
    pub last_updated_at_ms: Option<i64>,
    pub is_archived: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marks_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrokBuildPresentationRow {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrokBuildMetadataResponse {
    pub selected_agent_id: Option<String>,
    pub states: BTreeMap<String, GrokBuildViewState>,
    pub presentations: BTreeMap<String, Option<GrokBuildPresentationRow>>,
    /// Session IDs where a modern `session.sqlite` existed on disk (even if corrupt/unbounded),
    /// confirming legacy `state.vscdb` fallback was strictly forbidden for those IDs.
    pub modern_session_ids: Vec<String>,
}
