use crate::hosts::{BuiltinHostSpec, OrderKind};
use crate::types::{
    AttentionKind, BackgroundActivityKind, BackgroundHint, ClientSurface, ConversationPresentation,
    DelegationOrigin, EventPlatform, EventVia, FailureCode, FailureKind, InteractionHint,
    PresenceScope, ReadReceiptSurface, RowKind, SessionOp, SessionStartMode, TurnOp, WorkspaceOp,
};
use std::collections::{BTreeMap, BTreeSet};

pub type SessionKey = String;

pub fn session_key(agent: &str, task_id: &str, project_id: &str) -> SessionKey {
    if task_id == "unknown" {
        serde_json::to_string(&(project_id, task_id, agent)).expect("tuple serializes")
    } else {
        serde_json::to_string(&(task_id, agent)).expect("tuple serializes")
    }
}

pub fn session_key_agent(key: &str) -> Option<String> {
    let arr: Vec<String> = serde_json::from_str(key).ok()?;
    match arr.len() {
        2 | 3 => arr.into_iter().last(),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct BgSessionKey {
    pub task_id: String,
    pub agent: String,
    pub platform: EventPlatform,
}

pub fn bg_session_id(task_id: &str, agent: &str, platform: EventPlatform) -> BgSessionKey {
    BgSessionKey {
        task_id: task_id.to_owned(),
        agent: agent.to_owned(),
        platform,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ColdActivityKey {
    pub task_id: String,
    pub agent: String,
    pub platform: EventPlatform,
    pub activity_id: String,
    pub process_id: String,
    pub process_instance: String,
    pub host_session_id: String,
    pub tty: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ExactRequestKey {
    pub scope: String,
    pub kind: Option<AttentionKind>,
    pub blocking: bool,
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct UncertainRequestKey {
    pub scope: String,
    pub kind: AttentionKind,
    pub blocking: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct UnboundRetiredKey {
    pub platform: EventPlatform,
    pub agent: String,
    pub task_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct RetiredInteractionsKey {
    pub platform: EventPlatform,
    pub agent: String,
    pub task_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionLocation {
    pub project_id: String,
    pub project_name: String,
    pub cwd: String,
    pub authoritative: bool,
    pub sidebar_project_id: Option<String>,
    pub presentation_host: Option<String>,
    pub nav_host_revoked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionOwner {
    pub epoch: u64,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
    pub host_session_id: Option<String>,
    pub process_id: Option<String>,
    pub displayed_process_id: Option<String>,
    pub process_instance: Option<String>,
    pub origin_process_id: Option<String>,
    pub origin_process_instance: Option<String>,
    pub migrated_at_ts: Option<String>,
    pub retired_tags: Vec<String>,
    pub retired_overflow: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplyOrigin {
    pub owner_epoch: u64,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
    pub host_session_id: Option<String>,
    pub process_id: Option<String>,
    pub process_instance: Option<String>,
    pub platform: EventPlatform,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplyFact {
    pub completion_id: Option<String>,
    pub turn_id: Option<String>,
    pub reliable_stamp: bool,
    pub raw_scope: Option<(String, String)>,
    pub occurred_at: String,
    pub origin: ReplyOrigin,
    pub visible_after_ms: i64,
    pub notified: bool,
    pub viewed_at_ms: Option<i64>,
    pub backfill: bool,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExactRequestFact {
    pub scope: Option<String>,
    pub kind: Option<AttentionKind>,
    pub key: String,
    pub blocking: bool,
    pub opened_ts: Option<String>,
    pub resolved_ts: Option<String>,
    pub companion_ts: Option<String>,
    pub visible_after_ms: Option<i64>,
    pub owner_epoch: Option<u64>,
    pub seq: u64,
    pub from_watcher: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UncertainRequestFact {
    pub scope: Option<String>,
    pub kind: AttentionKind,
    pub blocking: bool,
    pub tool_key: Option<String>,
    pub ambiguous: bool,
    pub opened_ts: Option<String>,
    pub visible_after_ms: Option<i64>,
    pub owner_epoch: Option<u64>,
    pub seq: u64,
    pub from_watcher: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RequestState {
    pub exact: BTreeMap<ExactRequestKey, ExactRequestFact>,
    pub uncertain: BTreeMap<UncertainRequestKey, UncertainRequestFact>,
    pub overflow: bool,
    pub hook_overflow: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailureFact {
    pub kind: FailureKind,
    pub code: Option<FailureCode>,
    pub ts: String,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdleFact {
    pub ts: String,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingTurnEntry {
    pub turn: Turn,
    pub first_seen_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SequenceFence {
    pub ts: String,
    pub seq: Option<u32>,
    pub unfinished_stop: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Turn {
    pub id: Option<String>,
    pub began_at: Option<String>,
    pub resumed_at: Option<String>,
    pub failed: Option<FailureFact>,
    pub idle: Option<IdleFact>,
    pub reply: Option<ReplyFact>,
    pub requests: RequestState,
    pub latest_ts: Option<String>,
    /// Authoritative non-Watcher/non-backfill `latest_ts` watermark so DB-backfill timestamps
    /// can never survive Hook reply upgrade or DB revocation as a phantom ordering barrier.
    pub hook_latest_ts: Option<String>,
    pub overflow: bool,
    pub next_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionState {
    pub current: Turn,
    pub pending: BTreeMap<String, PendingTurnEntry>,
    pub retired_turns: Vec<String>,
    pub overflowed_turns: Vec<String>,
    pub pending_overflow: bool,
    pub boundary_ts: Option<String>,
    pub sequence_fence: Option<SequenceFence>,
    pub turn_op: Option<TurnOp>,
    pub owner_via: EventVia,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackgroundActivityFact {
    pub session_task_id: String,
    pub agent: String,
    pub platform: EventPlatform,
    pub activity_id: String,
    pub kind: BackgroundActivityKind,
    pub active: bool,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
    pub host_session_id: Option<String>,
    pub process_id: Option<String>,
    pub process_instance: Option<String>,
    pub owner_epoch: Option<u64>,
    pub updated_at_ts: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BackgroundState {
    pub activities: BTreeMap<String, BackgroundActivityFact>,
    pub still_running: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub key: SessionKey,
    pub agent: String,
    pub task_id: String,
    pub platform: EventPlatform,
    pub generation: String,
    pub session_generation: String,
    pub location: SessionLocation,
    pub owner: ExecutionOwner,
    pub execution: ExecutionState,
    pub background: BackgroundState,
    pub has_lifecycle_hook: bool,
    /// Explicit non-unlinked workspace `(project_id, project_name, cwd)` provided directly by a
    /// real Hook (`EventVia::Hook`). Never written by Watcher/DB events or unlinked Hooks, so
    /// DB-access revocation restores the true Hook workspace or re-homes back to host unlinked.
    pub hook_workspace: Option<(String, String, String)>,
    /// Non-inherited explicit `project_name` supplied directly by the session's own events
    /// (never copied from `store.projects`), so shared-project recomputation never re-absorbs
    /// a revoked DB name via an extension or surviving session.
    pub explicit_project_name: Option<String>,
    pub group_label: Option<String>,
    pub observed_at_ms: i64,
    pub changed_at_ms: i64,
    pub representative_at_ms: i64,
    pub representative_seq: u64,
    pub dormant_since_ms: Option<i64>,
    pub watcher_lease: Option<String>,
    pub supports_background: bool,
    pub hides_unbound_idle_non_terminal: bool,
    pub is_extension: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Presence {
    pub key: SessionKey,
    pub agent: String,
    pub task_id: String,
    pub platform: EventPlatform,
    pub row_kind: RowKind,
    pub owner_via: EventVia,
    pub project_id: String,
    pub project_name: String,
    /// Non-inherited explicit `project_name` supplied directly by this presence's own event
    /// (never copied from `store.projects`), preventing a cwd-only presence or nameless
    /// extension presence from re-injecting a revoked DB project name on recomputation.
    pub explicit_project_name: Option<String>,
    pub cwd: String,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
    pub group_label: Option<String>,
    pub generation: String,
    pub observed_at_ms: i64,
    pub changed_at_ms: i64,
    pub watcher_lease: Option<String>,
    pub sequence_fence: Option<SequenceFence>,
    pub is_process_presence: bool,
    pub hides_unbound_idle_non_terminal: bool,
    pub exact_desktop_app_presence: bool,
    pub windows_process_presence: bool,
    pub is_extension: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetiredProcessOwner {
    pub agent: String,
    pub session_task_id: String,
    pub tty: String,
    pub platform: EventPlatform,
    pub observed_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessBinding {
    pub process_id: String,
    pub agent: String,
    pub session_key: SessionKey,
    pub session_task_id: String,
    pub project_id: String,
    pub project_name: String,
    pub cwd: String,
    pub tty: String,
    pub platform: EventPlatform,
    pub observed_at_ms: i64,
    pub switch_capacity_reached: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetiredUnboundSession {
    pub agent: String,
    pub task_id: String,
    pub platform: EventPlatform,
    pub tty: Option<String>,
    pub host_session_id: Option<String>,
    pub retired_at_ts: Option<String>,
    pub resumed_at_ts: Option<String>,
    pub observed_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegationLink {
    pub child_key: SessionKey,
    pub child_agent: String,
    pub parent_agent: String,
    pub origin: DelegationOrigin,
    pub parent_key: Option<SessionKey>,
    pub parent_generation: Option<String>,
    pub released: bool,
    pub ambiguous: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresentationEntry {
    pub session_generation: String,
    pub host: String,
    pub value: ConversationPresentation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectEntry {
    pub project_id: String,
    pub project_name: String,
    pub repo_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcileMeta {
    pub project_id: String,
    pub source: EventVia,
    pub generation: String,
    pub completion_observed_at_ms: Option<i64>,
    pub hook_completion: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceiptRecord {
    pub platform: EventPlatform,
    pub agent: String,
    pub task_id: String,
    pub completion_id: Option<String>,
    pub turn_id: Option<String>,
    pub acknowledged_at_ms: i64,
    pub expires_at_ms: i64,
    pub watcher_lease: Option<String>,
    pub reconcile: Option<ReconcileMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewProof {
    ExactResult { completion_id: String },
    ObservedSurface {
        surface: Option<ReadReceiptSurface>,
        tty: Option<String>,
        host_session_id: Option<String>,
        process_id: Option<String>,
        process_instance: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostPolicyFacts {
    pub spec: Option<&'static BuiltinHostSpec>,
    pub replaces_surface: bool,
    pub is_process_presence_task: bool,
    pub watcher_lease: Option<&'static str>,
    pub exact_desktop_app_presence: bool,
    pub windows_process_presence: bool,
}

impl HostPolicyFacts {
    pub const fn is_extension(&self) -> bool {
        self.spec.is_none()
    }

    pub const fn unlinked_project_id(&self) -> Option<&'static str> {
        match self.spec {
            Some(c) => Some(c.unlinked_project_id),
            None => None,
        }
    }

    pub const fn order_mode(&self) -> OrderKind {
        match self.spec {
            Some(c) => c.order_kind,
            None => OrderKind::None,
        }
    }

    pub const fn reply_settle_ms(&self) -> i64 {
        match self.spec {
            Some(c) => c.reply_settle_ms,
            None => 0,
        }
    }

    pub const fn approval_settle_ms(&self) -> i64 {
        match self.spec {
            Some(c) => c.approval_settle_ms,
            None => 0,
        }
    }

    pub const fn supports_process_binding(&self) -> bool {
        matches!(self.spec, Some(c) if c.supports_process_binding)
    }

    pub const fn supports_background(&self) -> bool {
        matches!(self.spec, Some(c) if c.supports_background_activities)
    }

    pub const fn supports_authoritative_workspace(&self) -> bool {
        matches!(self.spec, Some(c) if c.supports_authoritative_workspace)
    }

    pub const fn supports_cold_boot_backfill(&self) -> bool {
        matches!(self.spec, Some(c) if c.supports_cold_boot_watcher_backfill)
    }

    pub const fn authoritative_watcher(&self) -> bool {
        matches!(self.spec, Some(c) if c.allows_authoritative_watcher_backfill)
    }

    pub const fn watcher_running_settle_ms(&self) -> Option<i64> {
        match self.spec {
            Some(c) => c.watcher_running_settle_ms,
            None => None,
        }
    }

    pub const fn watcher_db_lag_ms(&self) -> Option<i64> {
        match self.spec {
            Some(c) => c.watcher_db_lag_ms,
            None => None,
        }
    }

    pub const fn requires_completion_id_for_ack(&self) -> bool {
        matches!(self.spec, Some(c) if c.requires_completion_id_for_ack)
    }

    pub const fn watcher_end_verifies_surface(&self) -> bool {
        matches!(self.spec, Some(c) if c.watcher_end_verifies_surface)
    }

    pub const fn title_only_presentation(&self) -> bool {
        matches!(self.spec, Some(c) if c.title_only_presentation)
    }

    pub const fn hides_unbound_idle_non_terminal(&self) -> bool {
        matches!(self.spec, Some(c) if c.hides_unbound_idle_non_terminal)
    }

    pub const fn desktop_read_receipt_via_watcher(&self) -> bool {
        matches!(self.spec, Some(c) if c.desktop_read_receipt_via_watcher)
    }

    pub const fn hook_unlinked_opens_as_presence(&self) -> bool {
        matches!(self.spec, Some(c) if c.hook_unlinked_opens_as_presence)
    }

    pub const fn hook_task_id_prefix(&self) -> Option<&'static str> {
        match self.spec {
            Some(c) => c.hook_task_id_prefix,
            None => None,
        }
    }

    pub const fn requires_explicit_host_session_id(&self) -> bool {
        matches!(self.spec, Some(c) if c.requires_explicit_host_session_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaseObservation {
    pub agent: String,
    pub task_id: String,
    pub project_id: String,
    pub platform: EventPlatform,
    pub via: EventVia,
    pub timestamp: Option<String>,
    pub nano_ts: String,
    pub policy: HostPolicyFacts,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionObservation {
    pub base: BaseObservation,
    pub op: SessionOp,
    pub scope: Option<PresenceScope>,
    pub mode: Option<SessionStartMode>,
    pub require_existing: bool,
    pub backfill: bool,
    pub expected_generation: Option<String>,
    pub project_name: Option<String>,
    pub cwd: String,
    pub authoritative_workspace: bool,
    pub sidebar_project_id: Option<Option<String>>,
    pub surface: Option<ClientSurface>,
    pub tty: String,
    pub host_session_id: Option<String>,
    pub process_id: Option<String>,
    pub process_instance: Option<String>,
    pub group_label: Option<String>,
    pub delegation: Option<(String, DelegationOrigin)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceObservation {
    pub base: BaseObservation,
    pub op: WorkspaceOp,
    pub target_project_id: Option<String>,
    pub project_name: Option<String>,
    pub cwd: String,
    pub surface: Option<ClientSurface>,
    pub tty: String,
    pub host_session_id: Option<String>,
    pub process_id: Option<String>,
    pub process_instance: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnObservation {
    pub base: BaseObservation,
    pub op: TurnOp,
    pub attention: Option<AttentionKind>,
    pub interaction: Option<InteractionHint>,
    pub failure: Option<FailureKind>,
    pub failure_code: Option<FailureCode>,
    pub passive: bool,
    pub require_existing: bool,
    pub backfill: bool,
    pub completion_id: Option<String>,
    pub expected_generation: Option<String>,
    pub turn_id: Option<String>,
    pub execution_seq: Option<u32>,
    pub unfinished: bool,
    pub readonly_order: bool,
    pub background: Option<BackgroundHint>,
    pub project_name: Option<String>,
    pub cwd: String,
    pub authoritative_workspace: bool,
    pub sidebar_project_id: Option<Option<String>>,
    pub surface: Option<ClientSurface>,
    pub tty: String,
    pub host_session_id: Option<String>,
    pub process_id: Option<String>,
    pub process_instance: Option<String>,
    pub group_label: Option<String>,
    pub delegation: Option<(String, DelegationOrigin)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadReceiptObservation {
    pub base: BaseObservation,
    pub expected_generation: String,
    pub completion_id: Option<String>,
    pub surface: Option<ReadReceiptSurface>,
    pub tty: String,
    pub host_session_id: Option<String>,
    pub project_name: Option<String>,
    pub proof: ViewProof,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceMetadataObservation {
    pub base: BaseObservation,
    pub expected_generation: String,
    pub target_workspace: Option<(String, String, String)>,
    pub sidebar_project_id: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresentationObservation {
    pub base: BaseObservation,
    pub op: crate::types::PresentationOp,
    pub expected_generation: String,
    pub host_session_id: Option<String>,
    pub conversation: Option<ConversationPresentation>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventObservation {
    Session(Box<SessionObservation>),
    Workspace(Box<WorkspaceObservation>),
    WorkspaceMetadata(Box<WorkspaceMetadataObservation>),
    Turn(Box<TurnObservation>),
    ReadReceipt(Box<ReadReceiptObservation>),
    Presentation(Box<PresentationObservation>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventDecision {
    pub ok: bool,
    pub error: Option<String>,
    pub project_id: String,
    pub project_name: String,
    pub owner_project_id: Option<String>,
    pub status: String,
    pub message: String,
    pub state_changed: bool,
    pub task_completed: bool,
}

impl EventDecision {
    pub fn ok(
        project_id: impl Into<String>,
        project_name: impl Into<String>,
        message: impl Into<String>,
        status: impl Into<String>,
        state_changed: bool,
        task_completed: bool,
        owner_project_id: Option<String>,
    ) -> Self {
        Self {
            ok: true,
            error: None,
            project_id: project_id.into(),
            project_name: project_name.into(),
            owner_project_id,
            status: status.into(),
            message: message.into(),
            state_changed,
            task_completed,
        }
    }

    pub fn err(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(error.into()),
            project_id: String::new(),
            project_name: String::new(),
            owner_project_id: None,
            status: String::new(),
            message: String::new(),
            state_changed: false,
            task_completed: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LifecycleHint {
    pub agent: String,
    pub task_id: String,
    pub status: String,
    pub is_presence: bool,
    pub is_removal: bool,
    pub delegated: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ToolInfoMap(pub BTreeMap<String, (String, String, String)>);

impl ToolInfoMap {
    pub fn display_name(&self, agent: &str) -> &str {
        self.0.get(agent).map_or("Coding Lights", |v| v.1.as_str())
    }

    pub fn short_label(&self, agent: &str) -> &str {
        self.0.get(agent).map_or("Coding Lights", |v| v.2.as_str())
    }

    pub fn canonical_id<'a>(&'a self, agent: &'a str) -> &'a str {
        self.0.get(agent).map_or(agent, |v| v.0.as_str())
    }
}

#[derive(Debug, Clone, Default)]
pub struct RecordReceiptInput {
    pub platform: EventPlatform,
    pub agent: String,
    pub task_id: String,
    pub completion_id: Option<String>,
    pub turn_id: Option<String>,
    pub reply_stamp: Option<String>,
    pub raw_scope: Option<(String, String)>,
    pub project_id: Option<String>,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
    pub watcher_lease: Option<String>,
    pub reconcile: Option<ReconcileMeta>,
}


#[derive(Debug, Clone, Default)]
pub struct StateChanges {
    pub upsert_sessions: Vec<Session>,
    pub remove_sessions: Vec<SessionKey>,
    pub upsert_presences: Vec<Presence>,
    pub remove_presences: Vec<SessionKey>,
    pub upsert_bindings: Vec<ProcessBinding>,
    pub remove_bindings: Vec<String>,
    pub retire_process_owners: Vec<(String, RetiredProcessOwner)>,
    pub unretire_process_owners: Vec<(String, String, EventPlatform, String, Option<String>)>,
    pub remove_retired_owners: Vec<String>,
    pub set_retired_owners: Vec<(String, Vec<RetiredProcessOwner>)>,
    pub retire_unbound: Vec<RetiredUnboundSession>,
    pub resume_unbound: Vec<(EventPlatform, String, String, String)>,
    pub prune_retired_unbound: Vec<UnboundRetiredKey>,
    pub remember_retired_interactions: Vec<(RetiredInteractionsKey, BTreeMap<ExactRequestKey, ExactRequestFact>, i64)>,
    pub clear_retired_interactions_for: Vec<(EventPlatform, String, String)>,
    pub prune_retired_interactions: Vec<RetiredInteractionsKey>,
    pub set_ended_session: Option<(String, String)>,
    pub set_suppressed_stop: Option<(SessionKey, SequenceFence)>,
    pub clear_suppressed_stop: Option<SessionKey>,
    pub upsert_cold_background: Vec<(ColdActivityKey, BackgroundActivityFact)>,
    pub remove_cold_background: Vec<ColdActivityKey>,
    pub add_incomplete_bg_session: Option<BgSessionKey>,
    pub remove_incomplete_bg_sessions: Vec<BgSessionKey>,
    pub set_bg_capacity_reached: bool,
    pub upsert_delegations: Vec<DelegationLink>,
    pub remove_delegations: Vec<SessionKey>,
    pub release_delegated_models_for: Vec<SessionKey>,
    pub set_presentation: Option<(SessionKey, Option<PresentationEntry>)>,
    pub upsert_projects: Vec<ProjectEntry>,
    pub record_receipts: Vec<RecordReceiptInput>,
    pub clear_reconcile_receipts: Vec<SessionKey>,
    pub update_reconcile_project: Option<(SessionKey, String)>,
    pub prune_receipts: bool,
    pub remove_expired_leases: Vec<String>,
    pub observe_watcher_lease: Option<(String, i64)>,
    pub new_turn_for_delegation: Option<SessionKey>,
}

impl StateChanges {
    pub fn merge(mut self, other: Self) -> Self {
        self.upsert_sessions.extend(other.upsert_sessions);
        self.remove_sessions.extend(other.remove_sessions);
        self.upsert_presences.extend(other.upsert_presences);
        self.remove_presences.extend(other.remove_presences);
        self.upsert_bindings.extend(other.upsert_bindings);
        self.remove_bindings.extend(other.remove_bindings);
        self.retire_process_owners.extend(other.retire_process_owners);
        self.unretire_process_owners.extend(other.unretire_process_owners);
        self.remove_retired_owners.extend(other.remove_retired_owners);
        self.set_retired_owners.extend(other.set_retired_owners);
        self.retire_unbound.extend(other.retire_unbound);
        self.resume_unbound.extend(other.resume_unbound);
        self.prune_retired_unbound.extend(other.prune_retired_unbound);
        self.remember_retired_interactions.extend(other.remember_retired_interactions);
        self.clear_retired_interactions_for.extend(other.clear_retired_interactions_for);
        self.prune_retired_interactions.extend(other.prune_retired_interactions);
        if other.set_ended_session.is_some() {
            self.set_ended_session = other.set_ended_session;
        }
        if other.set_suppressed_stop.is_some() {
            self.set_suppressed_stop = other.set_suppressed_stop;
        }
        if other.clear_suppressed_stop.is_some() {
            self.clear_suppressed_stop = other.clear_suppressed_stop;
        }
        self.upsert_cold_background.extend(other.upsert_cold_background);
        self.remove_cold_background.extend(other.remove_cold_background);
        if other.add_incomplete_bg_session.is_some() {
            self.add_incomplete_bg_session = other.add_incomplete_bg_session;
        }
        self.remove_incomplete_bg_sessions.extend(other.remove_incomplete_bg_sessions);
        self.set_bg_capacity_reached |= other.set_bg_capacity_reached;
        self.upsert_delegations.extend(other.upsert_delegations);
        self.remove_delegations.extend(other.remove_delegations);
        self.release_delegated_models_for.extend(other.release_delegated_models_for);
        if other.set_presentation.is_some() {
            self.set_presentation = other.set_presentation;
        }
        self.upsert_projects.extend(other.upsert_projects);
        self.record_receipts.extend(other.record_receipts);
        self.clear_reconcile_receipts.extend(other.clear_reconcile_receipts);
        if other.update_reconcile_project.is_some() {
            self.update_reconcile_project = other.update_reconcile_project;
        }
        self.prune_receipts |= other.prune_receipts;
        self.remove_expired_leases.extend(other.remove_expired_leases);
        if other.observe_watcher_lease.is_some() {
            self.observe_watcher_lease = other.observe_watcher_lease;
        }
        if other.new_turn_for_delegation.is_some() {
            self.new_turn_for_delegation = other.new_turn_for_delegation;
        }
        self
    }
}

#[derive(Debug, Clone)]
pub enum Decision {
    Ignore {
        outcome: EventDecision,
    },
    Reject {
        error: String,
        capacity_missed: bool,
    },
    Apply {
        changes: Box<StateChanges>,
        outcome: EventDecision,
        lifecycle: Option<LifecycleHint>,
    },
}

pub type AgentSet = BTreeSet<String>;
