pub mod delegated_models;
pub mod hook_transport;
pub mod http_server;
mod foreground;
mod handle;

pub use handle::{system_now_ms, EngineHandle};

use axum::http::StatusCode;
use coding_lights_core::deadlines::next_memory_deadline_ms;
use coding_lights_core::diagnostics::{DiagnosticsRing, DurationBucket, RedactedDiagnostics};
use coding_lights_core::health::{MonitorHealth, MonitorSource, MonitoringIssue, SampleReport};
use coding_lights_core::hosts::{
    builtin_host_by_id, builtin_host_by_lane, sha256_hex, BuiltinHostLane, ToolRegistry,
};
use coding_lights_core::ingress::validate_incoming_event;
use coding_lights_core::internal_event::InternalEvent;
use coding_lights_core::lifecycle::{reduce_dismiss_agent, reduce_tick};
use coding_lights_core::model::{Decision, EventDecision, EventObservation};
use coding_lights_core::projections::{
    activity_summary, build_desktop_projects, filter_consented_tool_states, live_rows,
    project_signals_global_color, reconcile_summaries_from_rows, BreakWindowView,
    MainWindowView, PanelWindowView, SetupWindowView, UiSnapshot,
};
use coding_lights_core::quota::{PlatformQuotaStore, QuotaConsent};
use coding_lights_core::reduce::reduce_event;
use coding_lights_core::store::CoreStore;
use coding_lights_core::tool_group::ToolGroupLifecycleStore;
use coding_lights_core::types::{
    ClientSurface, EventPlatform, PlatformQuota, QuotaObservation, SignalColor, ToolGroupState,
    CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS,
};
use coding_lights_os_lite::private_files::RuntimeConfigObservation;
use coding_lights_os_lite::process::{NativeProcessEnumerator, ProcessEnumerator};
use delegated_models::{validate_delegated_model_observation, DelegatedModelStore};
use hook_transport::{GrokBuildHookTransport, GrokBuildHookTransportPhase};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub const STALE_AUTHORIZATION_EPOCH_ERROR: &str = "Stale authorization epoch";
pub const STALE_COLLECTOR_RUN_ERROR: &str = "Stale collector run";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomConnectorSpec {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AuthorizationSnapshot {
    pub enabled_lanes: BTreeSet<BuiltinHostLane>,
    pub custom_connectors: Vec<CustomConnectorSpec>,
    pub quota_consent: QuotaConsent,
    /// Enabled lanes whose metadata/title consent is currently revoked (cleared immediately upon
    /// `commit_authorization` and rejected on subsequent `Presentation` writes).
    pub metadata_revoked_lanes: BTreeSet<BuiltinHostLane>,
    /// Enabled lanes whose underlying local-database read consent is currently revoked (watcher-
    /// recovered sessions retired immediately upon `commit_authorization` and new backfill/DB
    /// events rejected, while preserving genuine Hook sessions).
    pub data_access_revoked_lanes: BTreeSet<BuiltinHostLane>,
    pub antigravity_attention_expected: bool,
}

/// Monotonic per-lane optional-consent revocation generations, strictly separated between
/// metadata/title consent and underlying local-database read consent so revoking titles alone
/// never wipes Codex account ownership or cold-boot tracking.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LaneConsentResetGen {
    pub metadata: u64,
    pub data_access: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CollectionPlan {
    pub authorization_epoch: u64,
    /// Monotonic revocation epoch so plan publishers never let an older plan within the same
    /// `authorization_epoch` overwrite a newer per-host `sync_host_disk_consent` revocation.
    pub revocation_epoch: u64,
    pub enabled_lanes: BTreeSet<BuiltinHostLane>,
    pub expected_sources: BTreeSet<MonitorSource>,
    pub quota_consent: QuotaConsent,
    pub custom_connector_ids: Vec<String>,
    /// Monotonic per-lane revocation generations incremented by consent scope so retained
    /// collectors invalidate only the affected local caches even across rapid OFF -> ON toggles.
    pub consent_reset_gen: BTreeMap<BuiltinHostLane, LaneConsentResetGen>,
    pub metadata_revoked_lanes: BTreeSet<BuiltinHostLane>,
    pub data_access_revoked_lanes: BTreeSet<BuiltinHostLane>,
}

/// Single authoritative mapping from on-disk private `runtime.json` inspection to per-host
/// quota, metadata/title, and underlying local-database read consent (fail-closed when absent,
/// unsafe, or corrupt). Shared by `EmbeddedRuntime` and `CollectorSupervisor` disk watchers.
pub fn apply_runtime_config_consent(
    auth: &mut AuthorizationSnapshot,
    obs: &RuntimeConfigObservation,
) {
    auth.quota_consent = if obs.ok {
        QuotaConsent {
            claude_status_line: obs.config.claude_status_line_quota_access_enabled,
            codex_network: obs.config.codex_quota_network_access_enabled,
            antigravity_cli_status_line: obs
                .config
                .antigravity_cli_status_line_quota_access_enabled,
        }
    } else {
        QuotaConsent::default()
    };
    auth.metadata_revoked_lanes.clear();
    auth.data_access_revoked_lanes.clear();
    for &lane in &auth.enabled_lanes {
        let metadata_allowed = obs.ok
            && match lane {
                BuiltinHostLane::Claude => obs.config.claude_conversation_metadata_access_enabled,
                BuiltinHostLane::Codex => {
                    obs.config.codex_session_access_enabled
                        && obs.config.codex_conversation_metadata_access_enabled
                }
                BuiltinHostLane::GrokBuild => {
                    obs.config.grok_build_conversation_metadata_access_enabled
                }
                BuiltinHostLane::Antigravity => {
                    obs.config.antigravity_hook_access_enabled
                        && obs.config.antigravity_conversation_metadata_access_enabled
                }
            };
        if !metadata_allowed {
            auth.metadata_revoked_lanes.insert(lane);
        }
        let data_access_allowed = match lane {
            BuiltinHostLane::Codex => obs.ok && obs.config.codex_session_access_enabled,
            BuiltinHostLane::Antigravity => obs.ok && obs.config.antigravity_hook_access_enabled,
            BuiltinHostLane::Claude | BuiltinHostLane::GrokBuild => true,
        };
        if !data_access_allowed {
            auth.data_access_revoked_lanes.insert(lane);
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProcessEventOutput {
    pub decision: EventDecision,
    pub snapshot: Arc<UiSnapshot>,
    pub completed_project_id: Option<String>,
    pub validation_rejected: bool,
}

#[derive(Debug, Clone)]
pub struct TickResult {
    pub snapshot: Arc<UiSnapshot>,
    pub settled_notification_projects: Vec<String>,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedJumpTarget {
    pub engine_epoch: String,
    pub authorization_epoch: u64,
    pub project_id: String,
    pub project_name: String,
    pub task_id: String,
    pub agent: String,
    pub target_label: String,
    pub current_status: String,
    pub platform: EventPlatform,
    pub cwd: Option<String>,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
    pub reply_origin_surface: Option<ClientSurface>,
    pub reply_origin_tty: Option<String>,
    pub host_session_id: Option<String>,
    pub sidebar_project_id: Option<String>,
    pub generation: String,
    pub completion_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForegroundCandidateKind {
    Terminal { tty: String },
    ChatTab { conversation_id: String },
}

/// Snapshot of an unread completion captured *before* native foreground observation so
/// stale observations can NEVER be bound to a newer reply or generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForegroundCandidate {
    pub project_id: String,
    pub task_id: String,
    pub agent: String,
    pub generation: String,
    pub completion_id: Option<String>,
    pub kind: ForegroundCandidateKind,
}

/// Single state writer coordinating all 4 orthogonal epochs:
/// 1. `engine_epoch` + `revision` (UI snapshot ordering)
/// 2. `authorization_epoch` (revocation gate blocking stale collector/quota submits)
/// 3. `collector_run` + `seq` (per-source monotonic sampling in `MonitorHealth`)
/// 4. `session_generation` + `completion_id` (per-session CAS & replay protection in `CoreStore`)
pub struct Engine {
    engine_epoch: String,
    revocation_epoch: u64,
    authorization_epoch: u64,
    jump_secret: [u8; 32],
    server_ready: bool,
    authorization: AuthorizationSnapshot,
    consent_reset_gen: BTreeMap<BuiltinHostLane, LaneConsentResetGen>,
    store: CoreStore,
    registry: ToolRegistry,
    quotas: PlatformQuotaStore,
    tool_group: ToolGroupLifecycleStore,
    monitor_health: MonitorHealth,
    diagnostics: DiagnosticsRing,
    delegated_models: DelegatedModelStore,
    grok_transport: GrokBuildHookTransport,
    external_collectors: BTreeSet<String>,
    collector_runs: BTreeMap<MonitorSource, u64>,
    committed_quotas: Vec<PlatformQuota>,
    committed_tool_states: Vec<ToolGroupState>,
    cached_snapshot: Arc<UiSnapshot>,
    snapshot_signature: String,
    seed_seq: u64,
}

impl Engine {
    pub fn new(initial_now_ms: i64) -> Self {
        Self::with_seed("engine-epoch-default", [0x5au8; 32], initial_now_ms)
    }

    pub fn with_seed(engine_epoch: impl Into<String>, jump_secret: [u8; 32], initial_now_ms: i64) -> Self {
        let engine_epoch = engine_epoch.into();
        let store = CoreStore::default();
        let registry = ToolRegistry::new();
        let initial_snap = Arc::new(UiSnapshot {
            engine_epoch: engine_epoch.clone(),
            revision: 0,
            revocation_epoch: 0,
            tools: registry.list(),
            projects: Vec::new(),
            quotas: Vec::new(),
            tool_states: Vec::new(),
            global_color: SignalColor::Green,
            monitoring_issues: Vec::new(),
            monitoring_incomplete: false,
            capacity_sub_reasons: Vec::new(),
        });
        let mut engine = Self {
            engine_epoch,
            revocation_epoch: 0,
            authorization_epoch: 0,
            jump_secret,
            server_ready: false,
            authorization: AuthorizationSnapshot::default(),
            consent_reset_gen: BTreeMap::new(),
            store,
            registry,
            quotas: PlatformQuotaStore::new(),
            tool_group: ToolGroupLifecycleStore::new(),
            monitor_health: MonitorHealth::new(),
            diagnostics: DiagnosticsRing::new(),
            delegated_models: DelegatedModelStore::new(),
            grok_transport: GrokBuildHookTransport::new(),
            external_collectors: BTreeSet::new(),
            collector_runs: BTreeMap::new(),
            committed_quotas: Vec::new(),
            committed_tool_states: Vec::new(),
            cached_snapshot: initial_snap,
            snapshot_signature: String::new(),
            seed_seq: 0,
        };
        engine.commit_snapshot(initial_now_ms, None);
        engine
    }

    pub fn engine_epoch(&self) -> &str {
        &self.engine_epoch
    }

    pub fn authorization_epoch(&self) -> u64 {
        self.authorization_epoch
    }

    pub fn revocation_epoch(&self) -> u64 {
        self.revocation_epoch
    }

    pub fn server_ready(&self) -> bool {
        self.server_ready
    }

    pub fn set_server_ready(&mut self, ready: bool) {
        self.server_ready = ready;
    }

    pub fn set_can_defer_settle(&mut self, can_defer: bool) {
        self.store.can_defer_settle = can_defer;
    }

    pub fn set_missed_tasks_incomplete(&mut self, incomplete: bool, now_ms: i64) {
        self.store.missed_tasks_incomplete = incomplete;
        self.commit_snapshot(now_ms, None);
    }

    pub fn register_extension_for_tests(&mut self, id: &str, display_name: &str, now_ms: i64) {
        self.registry.register_extension(id, display_name);
        self.store.sync_tool_info(&self.registry);
        self.commit_snapshot(now_ms, None);
    }

    pub fn set_quota_consent(&mut self, consent: QuotaConsent, now_ms: i64) {
        self.authorization.quota_consent = consent;
        self.commit_snapshot(now_ms, None);
    }

    pub fn observe_watcher_lease(&mut self, lease: impl Into<String>, now_ms: i64) {
        self.store.observe_watcher_lease(lease, now_ms);
    }

    fn is_stale_collector_run(&self, source: &MonitorSource, run: u64) -> bool {
        let seen_event = self.collector_runs.get(source).copied().unwrap_or(0);
        let seen_health = self.monitor_health.last_run(source).unwrap_or(0);
        run < seen_event.max(seen_health)
    }

    /// Collector-originated watcher lease observation gated by BOTH `authorization_epoch` and
    /// monotonic per-source `collector_run` (unified with `MonitorHealth.last_run`).
    pub fn observe_collector_watcher_lease(
        &mut self,
        auth_epoch: u64,
        source: &MonitorSource,
        run: u64,
        lease: impl Into<String>,
        now_ms: i64,
    ) -> bool {
        if auth_epoch != self.authorization_epoch {
            return false;
        }
        if !self.monitor_health.expected_sources().contains(source) {
            return false;
        }
        if self.is_stale_collector_run(source, run) {
            return false;
        }
        self.collector_runs.insert(source.clone(), run);
        self.store.observe_watcher_lease(lease, now_ms);
        true
    }

    fn bump_revocation_epoch(&mut self) {
        self.revocation_epoch = self.revocation_epoch.saturating_add(1);
    }

    fn builtin_lane_for_agent(&self, agent: &str) -> Option<BuiltinHostLane> {
        let canonical = self
            .registry
            .resolve(agent)
            .map(|d| d.id)
            .unwrap_or_else(|| agent.to_owned());
        builtin_host_by_id(&canonical).map(|spec| spec.lane)
    }

    pub fn monitor_health_mut(&mut self) -> &mut MonitorHealth {
        &mut self.monitor_health
    }

    pub fn store(&self) -> &CoreStore {
        &self.store
    }

    /// Atomically commit a new authorization snapshot:
    /// - Bumps `authorization_epoch` so late submissions from revoked collectors are rejected.
    /// - Purges state/quotas/tool-group records of revoked hosts without touching healthy hosts.
    /// - Updates expected `MonitorHealth` sources (preserving healthy heartbeats of retained lanes).
    pub fn commit_authorization(
        &mut self,
        next: AuthorizationSnapshot,
        now_ms: i64,
    ) -> CollectionPlan {
        self.authorization_epoch = self.authorization_epoch.saturating_add(1);
        self.advance_seed();

        // 1. Purge revoked built-in lanes without touching retained lanes.
        let prev_lanes = self.authorization.enabled_lanes.clone();
        let mut any_lane_removed = false;
        for lane in prev_lanes.difference(&next.enabled_lanes) {
            any_lane_removed = true;
            let host_id = builtin_host_by_lane(*lane).id;
            self.store.revoke_host_state(host_id);
            self.delegated_models.revoke_agent(&mut self.store, host_id, now_ms);
            self.tool_group.revoke_agent(host_id);
            self.quotas.revoke_platform(host_id, now_ms);
            if *lane == BuiltinHostLane::GrokBuild {
                self.grok_transport.clear();
            }
            self.collector_runs
                .remove(&MonitorSource::HostPoll { lane: *lane });
            if *lane == BuiltinHostLane::Antigravity {
                self.collector_runs
                    .remove(&MonitorSource::AntigravityAttention);
            }
            let entry = self.consent_reset_gen.entry(*lane).or_default();
            entry.metadata = entry.metadata.saturating_add(1);
            entry.data_access = entry.data_access.saturating_add(1);
        }

        // 1b. Immediately clear cached titles/lineage for any retained host whose metadata
        //     consent is revoked in this authorization snapshot.
        let mut presentations_cleared = false;
        for lane in &next.metadata_revoked_lanes {
            let host_id = builtin_host_by_lane(*lane).id;
            let cleared_here = self.store.clear_host_presentations(host_id);
            if cleared_here {
                presentations_cleared = true;
            }
            if cleared_here || !self.authorization.metadata_revoked_lanes.contains(lane) {
                let entry = self.consent_reset_gen.entry(*lane).or_default();
                entry.metadata = entry.metadata.saturating_add(1);
            }
        }

        // 1c. Immediately retire watcher/DB-recovered sessions for any retained host whose
        //     underlying local-database read consent is revoked
        //     while preserving genuine Hook-originated sessions.
        let mut watcher_sessions_retired = false;
        for lane in &next.data_access_revoked_lanes {
            let host_id = builtin_host_by_lane(*lane).id;
            let retired_here = self
                .store
                .retire_host_watcher_recovered_sessions(host_id, now_ms);
            if retired_here {
                watcher_sessions_retired = true;
            }
            if *lane == BuiltinHostLane::Antigravity {
                self.collector_runs
                    .remove(&MonitorSource::AntigravityAttention);
            }
            if retired_here || !self.authorization.data_access_revoked_lanes.contains(lane) {
                let entry = self.consent_reset_gen.entry(*lane).or_default();
                entry.data_access = entry.data_access.saturating_add(1);
            }
        }

        // 2. Purge revoked custom connectors.
        let next_ext_ids: BTreeSet<&str> = next
            .custom_connectors
            .iter()
            .map(|c| c.id.as_str())
            .collect();
        let prev_ext_ids: Vec<String> = self
            .authorization
            .custom_connectors
            .iter()
            .map(|c| c.id.clone())
            .collect();
        let mut any_ext_removed = false;
        for old_id in prev_ext_ids {
            if !next_ext_ids.contains(old_id.as_str()) {
                any_ext_removed = true;
                self.store.revoke_host_state(&old_id);
                self.tool_group.revoke_agent(&old_id);
            }
        }

        let any_quota_revoked = (self.authorization.quota_consent.claude_status_line
            && !next.quota_consent.claude_status_line)
            || (self.authorization.quota_consent.codex_network
                && !next.quota_consent.codex_network)
            || (self.authorization.quota_consent.antigravity_cli_status_line
                && !next.quota_consent.antigravity_cli_status_line);
        let any_metadata_newly_revoked = next
            .metadata_revoked_lanes
            .iter()
            .any(|l| !self.authorization.metadata_revoked_lanes.contains(l));
        let any_data_access_newly_revoked = next
            .data_access_revoked_lanes
            .iter()
            .any(|l| !self.authorization.data_access_revoked_lanes.contains(l));
        if any_lane_removed
            || any_ext_removed
            || any_quota_revoked
            || any_metadata_newly_revoked
            || any_data_access_newly_revoked
            || presentations_cleared
            || watcher_sessions_retired
        {
            // Bump `revocation_epoch` on any revocation/tightening (while preserving `engine_epoch`
            // for in-place engine identity) so desktop WebViews immediately invalidate cached
            // sensitive views and discard in-flight pre-revocation pulls.
            self.bump_revocation_epoch();
        }

        // 3. Rebuild extension registry and tool info map.
        self.registry.clear_extensions();
        for conn in &next.custom_connectors {
            self.registry
                .register_extension(conn.id.clone(), conn.display_name.clone());
        }
        self.store.sync_tool_info(&self.registry);

        // 4. Recompute expected monitoring sources (preserving explicitly registered external lanes
        //    and surviving Antigravity dynamic attention expectation across re-checks!).
        let prev_antigravity_attention = prev_lanes.contains(&BuiltinHostLane::Antigravity)
            && self
                .monitor_health
                .expected_sources()
                .contains(&MonitorSource::AntigravityAttention);
        let mut expected = BTreeSet::new();
        for &lane in &next.enabled_lanes {
            expected.insert(MonitorSource::HostPoll { lane });
        }
        let keep_antigravity_attention = next.enabled_lanes.contains(&BuiltinHostLane::Antigravity)
            && !next
                .data_access_revoked_lanes
                .contains(&BuiltinHostLane::Antigravity)
            && (next.antigravity_attention_expected || prev_antigravity_attention);
        if keep_antigravity_attention {
            expected.insert(MonitorSource::AntigravityAttention);
        }
        for ext_lane in &self.external_collectors {
            expected.insert(MonitorSource::ExternalCollector {
                lane: ext_lane.clone(),
            });
        }
        self.monitor_health.set_expected_sources(expected, now_ms);

        let mut stored_auth = next;
        stored_auth.antigravity_attention_expected = keep_antigravity_attention;
        self.authorization = stored_auth;
        self.commit_snapshot(now_ms, None);
        self.collection_plan()
    }

    pub fn collection_plan(&self) -> CollectionPlan {
        CollectionPlan {
            authorization_epoch: self.authorization_epoch,
            revocation_epoch: self.revocation_epoch,
            enabled_lanes: self.authorization.enabled_lanes.clone(),
            expected_sources: self.monitor_health.expected_sources().clone(),
            quota_consent: self.authorization.quota_consent.clone(),
            custom_connector_ids: self
                .authorization
                .custom_connectors
                .iter()
                .map(|c| c.id.clone())
                .collect(),
            consent_reset_gen: self.consent_reset_gen.clone(),
            metadata_revoked_lanes: self.authorization.metadata_revoked_lanes.clone(),
            data_access_revoked_lanes: self.authorization.data_access_revoked_lanes.clone(),
        }
    }

    /// Reconcile optional quota/metadata/data-access consent from an on-disk `runtime.json`
    /// observation without disturbing enabled hosts. Returns `Some(plan)` iff consent changed,
    /// atomically purging newly-revoked state and bumping `revocation_epoch` on any revocation edge.
    pub fn reconcile_runtime_config_consent(
        &mut self,
        obs: &RuntimeConfigObservation,
        now_ms: i64,
    ) -> Option<CollectionPlan> {
        let mut next = self.authorization.clone();
        apply_runtime_config_consent(&mut next, obs);
        if next.quota_consent == self.authorization.quota_consent
            && next.metadata_revoked_lanes == self.authorization.metadata_revoked_lanes
            && next.data_access_revoked_lanes == self.authorization.data_access_revoked_lanes
        {
            return None;
        }
        Some(self.commit_authorization(next, now_ms))
    }

    fn advance_seed(&mut self) {
        self.seed_seq = self.seed_seq.saturating_add(1);
        let seed = sha256_hex(format!("{}:{}", self.engine_epoch, self.seed_seq).as_bytes());
        self.store.advance_commit_seed(&seed[..32]);
    }

    pub fn process_authorized_event(
        &mut self,
        auth_epoch: u64,
        raw: &Value,
        now_ms: i64,
    ) -> Result<ProcessEventOutput, &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        Ok(self.process_raw_event(raw, now_ms))
    }

    pub fn process_authorized_internal_event(
        &mut self,
        auth_epoch: u64,
        event: InternalEvent,
        now_ms: i64,
    ) -> Result<ProcessEventOutput, &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        Ok(self.process_internal_event(event, now_ms))
    }

    /// Collector-originated business event gated by BOTH `authorization_epoch` AND monotonic
    /// per-source `collector_run`, ensuring stale collector runs can never mutate `CoreStore`.
    pub fn process_collector_event(
        &mut self,
        auth_epoch: u64,
        source: &MonitorSource,
        run: u64,
        event: InternalEvent,
        now_ms: i64,
    ) -> Result<ProcessEventOutput, &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        if !self.monitor_health.expected_sources().contains(source) {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        if self.is_stale_collector_run(source, run) {
            return Err(STALE_COLLECTOR_RUN_ERROR);
        }
        if *source == MonitorSource::AntigravityAttention
            && self
                .authorization
                .data_access_revoked_lanes
                .contains(&BuiltinHostLane::Antigravity)
        {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        self.collector_runs.insert(source.clone(), run);
        Ok(self.process_internal_event(event, now_ms))
    }

    /// Atomic HTTP `POST /event` authorization check + state reduction + Grok receipt delivery.
    pub fn process_http_event(
        &mut self,
        raw: &Value,
        attempt_id: Option<&str>,
        enforce_auth: bool,
        now_ms: i64,
    ) -> Result<ProcessEventOutput, (StatusCode, &'static str)> {
        if let Some(raw_agent) = raw.get("agent").and_then(Value::as_str) {
            let canonical = self.registry.resolve(raw_agent).map(|d| d.id);
            if enforce_auth
                && let Some(ref cid) = canonical
                && !self.is_agent_authorized(cid)
            {
                return Err((StatusCode::FORBIDDEN, "Host is not authorized"));
            }
            if enforce_auth
                && let Some(raw_orch) = raw
                    .get("delegation")
                    .and_then(|d| d.get("orchestrator_agent"))
                    .and_then(Value::as_str)
                && let Some(ocid) = self.registry.resolve(raw_orch).map(|d| d.id)
                && !self.is_agent_authorized(&ocid)
            {
                return Err((StatusCode::FORBIDDEN, "Host is not authorized"));
            }
            if attempt_id.is_some() {
                let via = raw.get("via").and_then(Value::as_str);
                if canonical.as_deref() != Some("grok-build") || via != Some("hook") {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        "Invalid Grok Build hook transport source",
                    ));
                }
            }
        }
        let out = self.process_raw_event(raw, now_ms);
        if out.decision.ok
            && let Some(attempt) = attempt_id
        {
            self.grok_transport
                .observe(attempt, GrokBuildHookTransportPhase::Delivered, now_ms);
        }
        Ok(out)
    }

    /// Atomic HTTP `POST /quota` authorization check + quota observation.
    pub fn observe_http_quota(
        &mut self,
        obs: &QuotaObservation,
        enforce_auth: bool,
        now_ms: i64,
    ) -> Result<bool, StatusCode> {
        if enforce_auth && !self.is_agent_authorized(&obs.platform) {
            return Err(StatusCode::FORBIDDEN);
        }
        self.observe_quota(None, obs, now_ms)
            .map_err(|_| StatusCode::FORBIDDEN)
    }

    pub fn process_raw_event(&mut self, raw: &Value, now_ms: i64) -> ProcessEventOutput {
        self.advance_seed();
        self.store.dismissed_agents = self.tool_group.dismissed_agents();

        let default_platform = if cfg!(target_os = "windows") {
            EventPlatform::Windows
        } else {
            EventPlatform::Macos
        };
        let obs = match validate_incoming_event(raw, &self.registry, default_platform, now_ms) {
            Ok(obs) => obs,
            Err(err) => {
                return ProcessEventOutput {
                    decision: EventDecision::err(err),
                    snapshot: self.cached_snapshot.clone(),
                    completed_project_id: None,
                    validation_rejected: true,
                };
            }
        };
        self.process_observation(&obs, now_ms)
    }

    pub fn process_internal_event(
        &mut self,
        event: InternalEvent,
        now_ms: i64,
    ) -> ProcessEventOutput {
        // Persistent engine-side enforcement of revoked optional consents:
        // even with a current `auth_epoch`, never admit non-empty presentations or DB backfills
        // for a lane whose consent is revoked in the committed `AuthorizationSnapshot`.
        match &event {
            InternalEvent::Presentation(p)
                if p.conversation.is_some()
                    && self
                        .builtin_lane_for_agent(&p.agent)
                        .is_some_and(|lane| {
                            self.authorization.metadata_revoked_lanes.contains(&lane)
                        }) =>
            {
                return ProcessEventOutput {
                    decision: EventDecision::err("Metadata consent revoked"),
                    snapshot: self.cached_snapshot.clone(),
                    completed_project_id: None,
                    validation_rejected: true,
                };
            }
            InternalEvent::TurnReplyBackfill(b)
                if self.builtin_lane_for_agent(&b.agent).is_some_and(|lane| {
                    self.authorization.data_access_revoked_lanes.contains(&lane)
                }) =>
            {
                return ProcessEventOutput {
                    decision: EventDecision::err("Host data access consent revoked"),
                    snapshot: self.cached_snapshot.clone(),
                    completed_project_id: None,
                    validation_rejected: true,
                };
            }
            InternalEvent::WorkspaceMetadata(w)
                if self.builtin_lane_for_agent(&w.agent).is_some_and(|lane| {
                    self.authorization.data_access_revoked_lanes.contains(&lane)
                }) =>
            {
                return ProcessEventOutput {
                    decision: EventDecision::err("Host data access consent revoked"),
                    snapshot: self.cached_snapshot.clone(),
                    completed_project_id: None,
                    validation_rejected: true,
                };
            }
            _ => {}
        }

        self.advance_seed();
        self.store.dismissed_agents = self.tool_group.dismissed_agents();

        let obs = match event.into_observation(&self.registry, now_ms) {
            Ok(obs) => obs,
            Err(err) => {
                return ProcessEventOutput {
                    decision: EventDecision::err(err),
                    snapshot: self.cached_snapshot.clone(),
                    completed_project_id: None,
                    validation_rejected: true,
                };
            }
        };
        self.process_observation(&obs, now_ms)
    }

    fn process_observation(
        &mut self,
        obs: &EventObservation,
        now_ms: i64,
    ) -> ProcessEventOutput {
        if !matches!(
            obs,
            EventObservation::Presentation(_) | EventObservation::WorkspaceMetadata(_)
        ) {
            let pre_tick = reduce_tick(&self.store, now_ms);
            if pre_tick.has_changes {
                self.store.apply_changes(pre_tick.changes, now_ms);
            }
        }

        let decision = reduce_event(&self.store, obs, now_ms);
        match decision {
            Decision::Reject {
                error,
                capacity_missed,
            } => {
                if capacity_missed {
                    self.store.missed_tasks_incomplete = true;
                    self.commit_snapshot(now_ms, None);
                }
                ProcessEventOutput {
                    decision: EventDecision::err(error),
                    snapshot: self.cached_snapshot.clone(),
                    completed_project_id: None,
                    validation_rejected: false,
                }
            }
            Decision::Ignore { outcome } => ProcessEventOutput {
                decision: outcome,
                snapshot: self.cached_snapshot.clone(),
                completed_project_id: None,
                validation_rejected: false,
            },
            Decision::Apply {
                changes,
                outcome,
                lifecycle,
            } => {
                let released = self.store.apply_changes(*changes, now_ms);
                self.delegated_models.release_owners(&released);
                self.delegated_models.sync_to_store(&mut self.store, now_ms);
                if let Some(lc) = lifecycle
                    && !lc.delegated
                {
                    self.tool_group.observe_task_event(
                        &self.registry,
                        &lc.agent,
                        &lc.task_id,
                        &lc.status,
                        lc.is_presence,
                        lc.is_removal,
                        now_ms,
                    );
                }
                let completed_project_id =
                    (outcome.ok && outcome.task_completed).then(|| outcome.project_id.clone());
                self.commit_snapshot(now_ms, None);
                ProcessEventOutput {
                    decision: outcome,
                    snapshot: self.cached_snapshot.clone(),
                    completed_project_id,
                    validation_rejected: false,
                }
            }
        }
    }

    /// Synchronize a single built-in host's on-disk optional consents (metadata & DB data access)
    /// against `Engine` authorization state. Bumps `revocation_epoch` EXACTLY ONCE on any
    /// `allowed -> revoked` edge (even if a prior `SessionEnd` already emptied `CoreStore` so
    /// `changed == false`) and never spuriously bumps on repeated polls while revoked.
    pub fn sync_host_disk_consent(
        &mut self,
        auth_epoch: u64,
        lane: BuiltinHostLane,
        metadata_allowed: bool,
        data_access_allowed: bool,
        now_ms: i64,
    ) -> Result<bool, &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        let host_id = builtin_host_by_lane(lane).id;
        let mut newly_revoked = false;
        let mut changed = false;

        if metadata_allowed {
            self.authorization.metadata_revoked_lanes.remove(&lane);
        } else {
            if self.authorization.metadata_revoked_lanes.insert(lane) {
                newly_revoked = true;
                let entry = self.consent_reset_gen.entry(lane).or_default();
                entry.metadata = entry.metadata.saturating_add(1);
            }
            if self.store.clear_host_presentations(host_id) {
                changed = true;
            }
        }

        if data_access_allowed {
            self.authorization.data_access_revoked_lanes.remove(&lane);
        } else {
            if self.authorization.data_access_revoked_lanes.insert(lane) {
                newly_revoked = true;
                let entry = self.consent_reset_gen.entry(lane).or_default();
                entry.data_access = entry.data_access.saturating_add(1);
            }
            if lane == BuiltinHostLane::Antigravity
                && self.authorization.antigravity_attention_expected
            {
                self.authorization.antigravity_attention_expected = false;
                let mut sources = self.monitor_health.expected_sources().clone();
                sources.remove(&MonitorSource::AntigravityAttention);
                self.collector_runs
                    .remove(&MonitorSource::AntigravityAttention);
                self.monitor_health.set_expected_sources(sources, now_ms);
                changed = true;
            }
            self.advance_seed();
            if self
                .store
                .retire_host_watcher_recovered_sessions(host_id, now_ms)
            {
                changed = true;
            }
        }

        if newly_revoked || changed {
            self.bump_revocation_epoch();
            self.commit_snapshot(now_ms, None);
        }
        Ok(newly_revoked || changed)
    }

    pub fn clear_host_presentations(
        &mut self,
        auth_epoch: u64,
        canonical_agent: &str,
        now_ms: i64,
    ) -> Result<bool, &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        let newly_revoked = if let Some(lane) = self.builtin_lane_for_agent(canonical_agent)
            && self.authorization.metadata_revoked_lanes.insert(lane)
        {
            let entry = self.consent_reset_gen.entry(lane).or_default();
            entry.metadata = entry.metadata.saturating_add(1);
            true
        } else {
            false
        };
        let changed = self.store.clear_host_presentations(canonical_agent);
        if newly_revoked || changed {
            self.bump_revocation_epoch();
            self.commit_snapshot(now_ms, None);
        }
        Ok(newly_revoked || changed)
    }

    pub fn retire_host_watcher_recovered_sessions(
        &mut self,
        auth_epoch: u64,
        canonical_agent: &str,
        now_ms: i64,
    ) -> Result<bool, &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        let mut newly_revoked = false;
        let mut extra_changed = false;
        if let Some(lane) = self.builtin_lane_for_agent(canonical_agent) {
            if self.authorization.data_access_revoked_lanes.insert(lane) {
                newly_revoked = true;
                let entry = self.consent_reset_gen.entry(lane).or_default();
                entry.data_access = entry.data_access.saturating_add(1);
            }
            if lane == BuiltinHostLane::Antigravity
                && self.authorization.antigravity_attention_expected
            {
                self.authorization.antigravity_attention_expected = false;
                let mut sources = self.monitor_health.expected_sources().clone();
                sources.remove(&MonitorSource::AntigravityAttention);
                self.collector_runs
                    .remove(&MonitorSource::AntigravityAttention);
                self.monitor_health.set_expected_sources(sources, now_ms);
                extra_changed = true;
            }
        }
        self.advance_seed();
        let changed = self
            .store
            .retire_host_watcher_recovered_sessions(canonical_agent, now_ms)
            || extra_changed;
        if newly_revoked || changed {
            self.bump_revocation_epoch();
            self.commit_snapshot(now_ms, None);
        }
        Ok(newly_revoked || changed)
    }

    pub fn submit_sample(
        &mut self,
        auth_epoch: u64,
        report: SampleReport,
        duration_ms: Option<i64>,
        now_ms: i64,
    ) -> Result<bool, &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        let source = report.source.clone();
        // Enforce unified monotonic run guard across events, leases, and health reports
        // BEFORE mutating `MonitorHealth` (blocks `run 1 Failed -> run 2 lease -> run 1 Complete`).
        if self.is_stale_collector_run(&source, report.run) {
            return Err(STALE_COLLECTOR_RUN_ERROR);
        }
        let changed = self.monitor_health.observe_report(report, now_ms);
        // Always sync monotonic collector_run from MonitorHealth even when health issue
        // state did not change (e.g. consecutive healthy samples from run 1 -> run 2).
        if let Some(accepted_run) = self.monitor_health.last_run(&source)
            && accepted_run > 0
        {
            self.collector_runs
                .entry(source)
                .and_modify(|cur| {
                    if accepted_run > *cur {
                        *cur = accepted_run;
                    }
                })
                .or_insert(accepted_run);
        }
        self.commit_snapshot(now_ms, duration_ms.map(DurationBucket::from_ms));
        Ok(changed)
    }

    pub fn observe_quota(
        &mut self,
        auth_epoch: Option<u64>,
        obs: &QuotaObservation,
        now_ms: i64,
    ) -> Result<bool, &'static str> {
        if let Some(ep) = auth_epoch
            && ep != self.authorization_epoch
        {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        let (changed, cleared) =
            self.quotas
                .observe(obs, &self.authorization.quota_consent, now_ms);
        if let Some(platform) = cleared {
            self.tool_group.clear_platform_quota_tracking(&platform);
        }
        if changed {
            self.commit_snapshot(now_ms, None);
        }
        Ok(changed)
    }

    pub fn dismiss_agent_group(&mut self, agent: &str, now_ms: i64) -> (bool, Arc<UiSnapshot>) {
        let Some(canonical) = ToolGroupLifecycleStore::canonical_agent(&self.registry, agent) else {
            return (false, self.cached_snapshot.clone());
        };
        self.advance_seed();
        let pre_tick = reduce_tick(&self.store, now_ms);
        if pre_tick.has_changes {
            self.store.apply_changes(pre_tick.changes, now_ms);
        }
        let (changes, presence_task_ids, removed_any) =
            reduce_dismiss_agent(&self.store, &canonical, now_ms);
        self.store.apply_changes(changes, now_ms);
        let dismissed_changed = self.tool_group.dismiss(&canonical, &presence_task_ids);
        let changed = removed_any || dismissed_changed;
        self.commit_snapshot(now_ms, None);
        (changed, self.cached_snapshot.clone())
    }

    pub fn ack_agent_group_recovery(&mut self, agent: &str, now_ms: i64) -> (bool, Arc<UiSnapshot>) {
        let Some(canonical) = ToolGroupLifecycleStore::canonical_agent(&self.registry, agent) else {
            return (false, self.cached_snapshot.clone());
        };
        let changed = self.tool_group.ack_recovery(&canonical);
        if changed {
            self.commit_snapshot(now_ms, None);
        }
        (changed, self.cached_snapshot.clone())
    }

    pub fn note_system_wake(&mut self, now_ms: i64) -> bool {
        let granted = self.monitor_health.note_system_wake(now_ms);
        if granted {
            self.commit_snapshot(now_ms, None);
        }
        granted
    }

    pub fn tick(&mut self, now_ms: i64) -> TickResult {
        self.advance_seed();
        self.monitor_health.observe_clock(now_ms);
        let prev_rev = self.cached_snapshot.revision;
        let mut pruned_delegations = false;
        if !self.delegated_models.is_empty() {
            let enumerator = NativeProcessEnumerator;
            pruned_delegations = self.delegated_models.prune_dead(
                &mut self.store,
                |pid| enumerator.is_pid_alive(pid),
                now_ms,
            );
        }
        let outcome = reduce_tick(&self.store, now_ms);
        if outcome.has_changes {
            let released = self.store.apply_changes(outcome.changes, now_ms);
            self.delegated_models.release_owners(&released);
            self.delegated_models.sync_to_store(&mut self.store, now_ms);
        }
        self.commit_snapshot(now_ms, None);
        TickResult {
            snapshot: self.cached_snapshot.clone(),
            settled_notification_projects: outcome.settled_notification_projects,
            changed: self.cached_snapshot.revision != prev_rev
                || outcome.has_changes
                || pruned_delegations,
        }
    }

    pub fn next_deadline_ms(&self, now_ms: i64) -> Option<i64> {
        let candidates = [
            next_memory_deadline_ms(&self.store, now_ms),
            self.monitor_health.next_deadline_ms(now_ms),
            self.quotas.next_expiry_ms(now_ms),
            self.tool_group.next_deadline_ms(now_ms),
        ];
        candidates.into_iter().flatten().min()
    }

    pub fn snapshot(&self) -> Arc<UiSnapshot> {
        self.cached_snapshot.clone()
    }

    pub fn main_window_view(&self) -> MainWindowView {
        self.cached_snapshot.main_window_view()
    }

    pub fn panel_window_view(&self) -> PanelWindowView {
        self.cached_snapshot.panel_window_view()
    }

    pub fn setup_window_view(&self) -> SetupWindowView {
        self.cached_snapshot.setup_window_view(self.server_ready)
    }

    pub fn break_window_view(&self, now_ms: i64) -> BreakWindowView {
        let summary = activity_summary(&self.store, self.cached_snapshot.monitoring_incomplete, now_ms);
        BreakWindowView {
            version: self.cached_snapshot.version(),
            global_color: self.cached_snapshot.global_color,
            has_pending_attention: summary.has_pending_attention,
            all_green_running: summary.all_green_running,
            has_active_tool: summary.has_active_tool,
        }
    }

    pub fn monitoring_ready(&self, now_ms: i64) -> bool {
        let cap = self.store.capacity_sub_reasons(now_ms);
        self.monitor_health.is_monitoring_ready(&cap, now_ms)
    }

    /// Authoritative external color for `/global-color` and hardware output:
    /// - Real Red / Yellow alerts (including real-time deadline breaches) always surface immediately.
    /// - While any expected monitoring source is still `AwaitingSample` (`!monitoring_ready`),
    ///   returns `None` (mapped to `"offline"`), so hardware NEVER shows a false green light before
    ///   the first Complete sample!
    /// - Pure custom connectors and zero-host configurations have `monitoring_ready == true` and
    ///   lawfully output `Green`.
    pub fn effective_external_color(&self, now_ms: i64) -> Option<SignalColor> {
        let cap = self.store.capacity_sub_reasons(now_ms);
        let issues = self.monitor_health.issues(&cap, now_ms);
        if issues.iter().any(|i| i.is_red_gap()) {
            return Some(SignalColor::Red);
        }
        let cached = self.cached_snapshot.global_color;
        if cached == SignalColor::Red || cached == SignalColor::Yellow {
            return Some(cached);
        }
        if !self.monitor_health.is_monitoring_ready(&cap, now_ms) {
            return None;
        }
        Some(SignalColor::Green)
    }

    pub fn is_degraded_at(&self, now_ms: i64) -> bool {
        let cap = self.store.capacity_sub_reasons(now_ms);
        self.monitor_health
            .issues(&cap, now_ms)
            .iter()
            .any(|i| i.is_red_gap())
    }

    pub fn redacted_diagnostics(&self, now_ms: i64) -> RedactedDiagnostics {
        let cap = self.store.capacity_sub_reasons(now_ms);
        let issues = self.monitor_health.issues(&cap, now_ms);
        let mut categories: Vec<String> = self
            .authorization
            .enabled_lanes
            .iter()
            .map(|l| l.as_str().to_owned())
            .collect();
        if !self.authorization.custom_connectors.is_empty() {
            categories.push("custom_connectors".to_owned());
        }
        self.diagnostics.summary(
            now_ms,
            self.server_ready,
            categories,
            issues,
            cap,
            self.store.live_count(),
        )
    }

    fn commit_snapshot(&mut self, now_ms: i64, sample_duration: Option<DurationBucket>) {
        let (all_quotas, cleared_platforms) =
            self.quotas.snapshot(&self.authorization.quota_consent, now_ms);
        for plat in cleared_platforms {
            self.tool_group.clear_platform_quota_tracking(&plat);
        }
        let desktop_rows = live_rows(&self.store, now_ms, false, None);
        let summaries = reconcile_summaries_from_rows(&desktop_rows);
        let raw_tool_states = self
            .tool_group
            .reconcile(&self.registry, &summaries, &all_quotas, now_ms);
        let dismissed_raw: BTreeSet<String> = raw_tool_states
            .iter()
            .filter(|t| t.dismissed == Some(true))
            .map(|t| t.agent.clone())
            .collect();
        let projects = build_desktop_projects(
            &self.store,
            &self.registry,
            &desktop_rows,
            &dismissed_raw,
            &self.jump_secret,
        );
        let tool_states = filter_consented_tool_states(
            &self.registry,
            raw_tool_states,
            &projects,
            &self.authorization.quota_consent,
        );
        self.committed_quotas = all_quotas.clone();
        self.committed_tool_states = tool_states.clone();
        self.store.dismissed_agents = self.tool_group.dismissed_agents();

        let dismissed_agents: BTreeSet<&str> = tool_states
            .iter()
            .filter(|t| t.dismissed == Some(true))
            .map(|t| t.agent.as_str())
            .collect();
        let visible_quotas: Vec<PlatformQuota> = all_quotas
            .into_iter()
            .filter(|q| !dismissed_agents.contains(q.platform.as_str()))
            .collect();

        let cap_reasons = self.store.capacity_sub_reasons(now_ms);
        let issues = self.monitor_health.issues(&cap_reasons, now_ms);
        let has_red_gap = issues.iter().any(MonitoringIssue::is_red_gap);
        self.diagnostics.record(
            now_ms,
            issues.clone(),
            cap_reasons.clone(),
            sample_duration,
        );

        let global_color = if has_red_gap {
            SignalColor::Red
        } else {
            project_signals_global_color(&self.registry, &projects, &visible_quotas, &tool_states)
        };
        let tools = self.registry.list();
        let sig_payload = serde_json::to_string(&(
            &tools,
            &projects,
            &visible_quotas,
            &tool_states,
            &issues,
            &cap_reasons,
            has_red_gap,
            global_color,
        ))
        .expect("snapshot signature serializes");

        if self.snapshot_signature != sig_payload
            || self.cached_snapshot.revocation_epoch != self.revocation_epoch
        {
            let next_rev = self.cached_snapshot.revision + 1;
            self.cached_snapshot = Arc::new(UiSnapshot {
                engine_epoch: self.engine_epoch.clone(),
                revision: next_rev,
                revocation_epoch: self.revocation_epoch,
                tools,
                projects,
                quotas: visible_quotas,
                tool_states,
                global_color,
                monitoring_issues: issues,
                monitoring_incomplete: has_red_gap,
                capacity_sub_reasons: cap_reasons,
            });
            self.snapshot_signature = sig_payload;
        }
    }

    pub fn export_project_map(&self) -> BTreeMap<String, String> {
        self.store
            .projects
            .iter()
            .map(|(k, v)| (k.clone(), v.project_name.clone()))
            .collect()
    }

    pub fn registry(&self) -> &ToolRegistry {
        &self.registry
    }

    pub fn authorization(&self) -> &AuthorizationSnapshot {
        &self.authorization
    }

    pub fn is_agent_authorized(&self, canonical_agent: &str) -> bool {
        if self.registry.is_extension(canonical_agent) {
            return true;
        }
        self.authorization
            .enabled_lanes
            .iter()
            .any(|&lane| builtin_host_by_lane(lane).id == canonical_agent)
    }

    pub fn can_probe_status_line_quota(&self, platform: &str) -> bool {
        match platform {
            "claude-code" => self.authorization.quota_consent.claude_status_line,
            "antigravity" => self.authorization.quota_consent.antigravity_cli_status_line,
            _ => false,
        }
    }

    pub fn observe_grok_receipt(
        &mut self,
        attempt_id: &str,
        phase: GrokBuildHookTransportPhase,
        now_ms: i64,
    ) {
        self.grok_transport.observe(attempt_id, phase, now_ms);
    }

    pub fn current_grok_transport_phase(&mut self, now_ms: i64) -> Option<GrokBuildHookTransportPhase> {
        self.grok_transport.current_phase(now_ms)
    }

    pub fn active_watcher_leases(&self, now_ms: i64) -> Vec<String> {
        self.store
            .watcher_leases
            .iter()
            .filter(|(_, at)| now_ms - **at >= 0 && now_ms - **at <= CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS)
            .map(|(k, _)| k.clone())
            .collect()
    }

    pub fn observe_delegation(
        &mut self,
        raw: &Value,
        enforce_auth: bool,
        is_alive: impl Fn(u32) -> bool,
        now_ms: i64,
    ) -> Result<bool, StatusCode> {
        let Some((obs, pid)) = validate_delegated_model_observation(raw, &self.registry, now_ms)
        else {
            return Err(StatusCode::BAD_REQUEST);
        };
        if enforce_auth
            && (!self.is_agent_authorized(&obs.agent)
                || !self.is_agent_authorized(&obs.orchestrator_agent))
        {
            return Err(StatusCode::FORBIDDEN);
        }
        let alive_or_done = obs.finished || is_alive(pid);
        let changed = alive_or_done
            && self
                .delegated_models
                .observe(&mut self.store, &obs, pid, now_ms);
        if changed {
            self.commit_snapshot(now_ms, None);
        }
        Ok(changed)
    }

    pub fn prune_dead_delegated_workers(
        &mut self,
        is_alive: impl Fn(u32) -> bool,
        now_ms: i64,
    ) -> bool {
        if self.delegated_models.is_empty() {
            return false;
        }
        let changed = self
            .delegated_models
            .prune_dead(&mut self.store, is_alive, now_ms);
        if changed {
            self.commit_snapshot(now_ms, None);
        }
        changed
    }

    /// Dynamically adjust whether `MonitorSource::AntigravityAttention` is expected
    /// (e.g. when Antigravity is not running, has no tracked desktop tasks, and DB does not exist).
    pub fn set_antigravity_attention_expected(&mut self, expected: bool, now_ms: i64) {
        let allowed = expected
            && self
                .authorization
                .enabled_lanes
                .contains(&BuiltinHostLane::Antigravity)
            && !self
                .authorization
                .data_access_revoked_lanes
                .contains(&BuiltinHostLane::Antigravity);
        if self.authorization.antigravity_attention_expected == allowed {
            return;
        }
        self.authorization.antigravity_attention_expected = allowed;
        let mut sources = self.monitor_health.expected_sources().clone();
        if allowed {
            sources.insert(MonitorSource::AntigravityAttention);
        } else {
            sources.remove(&MonitorSource::AntigravityAttention);
            self.collector_runs
                .remove(&MonitorSource::AntigravityAttention);
        }
        self.monitor_health.set_expected_sources(sources, now_ms);
        self.commit_snapshot(now_ms, None);
    }

    /// Collector-originated adjustment of `MonitorSource::AntigravityAttention`, strictly gated
    /// by BOTH `authorization_epoch` and monotonic `HostPoll { Antigravity }` collector run.
    pub fn set_antigravity_attention_expected_for_epoch(
        &mut self,
        auth_epoch: u64,
        run: u64,
        expected: bool,
        now_ms: i64,
    ) -> Result<(), &'static str> {
        if auth_epoch != self.authorization_epoch {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        let host_source = MonitorSource::HostPoll {
            lane: BuiltinHostLane::Antigravity,
        };
        if !self.monitor_health.expected_sources().contains(&host_source) {
            return Err(STALE_AUTHORIZATION_EPOCH_ERROR);
        }
        if self.is_stale_collector_run(&host_source, run) {
            return Err(STALE_COLLECTOR_RUN_ERROR);
        }
        self.collector_runs.insert(host_source, run);
        self.set_antigravity_attention_expected(expected, now_ms);
        Ok(())
    }

    /// Register or remove an external collector source (e.g. Windows external collector lane).
    pub fn set_external_collector_expected(&mut self, lane: &str, expected: bool, now_ms: i64) {
        let mut sources = self.monitor_health.expected_sources().clone();
        let src = MonitorSource::ExternalCollector {
            lane: lane.to_owned(),
        };
        if expected {
            self.external_collectors.insert(lane.to_owned());
            sources.insert(src);
        } else {
            self.external_collectors.remove(lane);
            self.collector_runs.remove(&src);
            sources.remove(&src);
        }
        self.monitor_health.set_expected_sources(sources, now_ms);
        self.commit_snapshot(now_ms, None);
    }
}
