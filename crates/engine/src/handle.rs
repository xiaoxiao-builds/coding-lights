//! Thread-safe shared `EngineHandle` with monotonic snapshot notifications and clock injection.

use crate::hook_transport::GrokBuildHookTransportPhase;
use crate::{
    AuthorizationSnapshot, CollectionPlan, Engine, ForegroundCandidate, ProcessEventOutput,
    ResolvedJumpTarget, TickResult,
};
use axum::http::StatusCode;
use coding_lights_core::diagnostics::RedactedDiagnostics;
use coding_lights_core::health::{MonitorSource, SampleReport};
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::internal_event::{InternalEvent, InternalReadReceiptEvent};
use coding_lights_core::projections::{
    BreakWindowView, MainWindowView, PanelWindowView, SetupWindowView, UiSnapshot,
};
use coding_lights_core::types::{
    EventVia, QuotaObservation, ReadReceiptSurface, SignalColor, SnapshotVersion,
};
use coding_lights_os_lite::private_files::RuntimeConfigObservation;
use coding_lights_os_lite::process::{NativeProcessEnumerator, ProcessEnumerator};
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Thread-safe shared handle around the single-writer `Engine`, exposing strictly monotonic
/// snapshot change notifications via `tokio::sync::watch` and deterministic clock injection.
pub struct EngineHandle {
    inner: Mutex<Engine>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    version_tx: watch::Sender<SnapshotVersion>,
    /// Retained internal receiver guarantees `send_replace` ALWAYS updates the stored version
    /// even when zero external UI subscribers are attached!
    _version_rx: watch::Receiver<SnapshotVersion>,
    deadline_tx: watch::Sender<Option<i64>>,
    _deadline_rx: watch::Receiver<Option<i64>>,
    completed_tx: watch::Sender<u64>,
    _completed_rx: watch::Receiver<u64>,
    completed_seq: std::sync::atomic::AtomicU64,
}

impl EngineHandle {
    pub fn new_live() -> Arc<Self> {
        let clock: Arc<dyn Fn() -> i64 + Send + Sync> = Arc::new(system_now_ms);
        let mut secret = [0u8; 32];
        let _ = getrandom::getrandom(&mut secret);
        let mut epoch_bytes = [0u8; 16];
        let _ = getrandom::getrandom(&mut epoch_bytes);
        let epoch = format!("engine-{:032x}", u128::from_be_bytes(epoch_bytes));
        let engine = Engine::with_seed(epoch, secret, clock());
        Self::from_engine(engine, clock)
    }

    pub fn from_engine(engine: Engine, clock: Arc<dyn Fn() -> i64 + Send + Sync>) -> Arc<Self> {
        let initial = engine.snapshot().version();
        let initial_deadline = engine.next_deadline_ms(clock());
        let (version_tx, version_rx) = watch::channel(initial);
        let (deadline_tx, deadline_rx) = watch::channel(initial_deadline);
        let (completed_tx, completed_rx) = watch::channel(0u64);
        Arc::new(Self {
            inner: Mutex::new(engine),
            clock,
            version_tx,
            _version_rx: version_rx,
            deadline_tx,
            _deadline_rx: deadline_rx,
            completed_tx,
            _completed_rx: completed_rx,
            completed_seq: std::sync::atomic::AtomicU64::new(0),
        })
    }

    pub fn now_ms(&self) -> i64 {
        (self.clock)()
    }

    pub fn engine_epoch(&self) -> String {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .engine_epoch
            .clone()
    }

    pub fn subscribe_version(&self) -> watch::Receiver<SnapshotVersion> {
        self.version_tx.subscribe()
    }

    pub fn subscribe_deadline(&self) -> watch::Receiver<Option<i64>> {
        self.deadline_tx.subscribe()
    }

    /// Monotonic payloadless completion pulse for `main` window bird celebration (zero
    /// project names or IDs ever cross into the `main` signal window).
    pub fn subscribe_task_completed(&self) -> watch::Receiver<u64> {
        self.completed_tx.subscribe()
    }

    fn bump_completed_pulse(&self) {
        let seq = self
            .completed_seq
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        self.completed_tx.send_replace(seq);
    }

    fn note_completed(&self, output: &ProcessEventOutput) {
        if output.completed_project_id.is_some() {
            self.bump_completed_pulse();
        }
    }

    pub fn with_engine<R>(&self, f: impl FnOnce(&mut Engine) -> R) -> R {
        let mut guard = self.inner.lock().expect("engine mutex poisoned");
        let res = f(&mut guard);
        let ver = guard.snapshot().version();
        let deadline = guard.next_deadline_ms((self.clock)());
        // Publish INSIDE the engine mutex so concurrent mutations can NEVER reorder version notifications!
        if *self.version_tx.borrow() != ver {
            self.version_tx.send_replace(ver);
        }
        if *self.deadline_tx.borrow() != deadline {
            self.deadline_tx.send_replace(deadline);
        }
        res
    }

    pub fn snapshot(&self) -> Arc<UiSnapshot> {
        self.inner.lock().expect("engine mutex poisoned").snapshot()
    }

    pub fn main_window_view(&self) -> MainWindowView {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .main_window_view()
    }

    pub fn panel_window_view(&self) -> PanelWindowView {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .panel_window_view()
    }

    pub fn setup_window_view(&self) -> SetupWindowView {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .setup_window_view()
    }

    pub fn collection_plan(&self) -> CollectionPlan {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .collection_plan()
    }

    pub fn break_window_view(&self) -> BreakWindowView {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .break_window_view(now)
    }

    pub fn dismiss_agent_group(&self, agent: &str) -> bool {
        let now = self.now_ms();
        self.with_engine(|e| e.dismiss_agent_group(agent, now).0)
    }

    pub fn ack_agent_group_recovery(&self, agent: &str) -> bool {
        let now = self.now_ms();
        self.with_engine(|e| e.ack_agent_group_recovery(agent, now).0)
    }

    pub fn resolve_jump_handle(&self, handle: &str) -> Option<ResolvedJumpTarget> {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .resolve_jump_handle(handle, now)
    }

    pub fn has_competing_terminal_task(&self, target: &ResolvedJumpTarget) -> bool {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .has_competing_terminal_task(target)
    }

    /// Re-verifies right before native jump execution that the engine epoch, authorization epoch,
    /// host authorization, and live jump handle have NOT been revoked or dismissed.
    pub fn verify_jump_context(&self, handle: &str, target: &ResolvedJumpTarget) -> bool {
        let now = self.now_ms();
        let guard = self.inner.lock().expect("engine mutex poisoned");
        if guard.engine_epoch != target.engine_epoch
            || guard.authorization_epoch != target.authorization_epoch
        {
            return false;
        }
        let canonical = guard
            .registry
            .resolve(&target.agent)
            .map(|d| d.id)
            .unwrap_or_else(|| target.agent.clone());
        if !guard.is_agent_authorized(&canonical) {
            return false;
        }
        guard.is_jump_target_current(
            &target.project_id,
            &target.task_id,
            &target.agent,
            handle,
            now,
        )
    }

    pub fn acknowledge_desktop_view(
        &self,
        target: &ResolvedJumpTarget,
        surface: &str,
        tty: Option<&str>,
    ) -> bool {
        let Some(rr_surface) = ReadReceiptSurface::parse(surface) else {
            return false;
        };
        let now = self.now_ms();
        let ev = InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
            via: EventVia::Desktop,
            agent: target.agent.clone(),
            platform: target.platform,
            project_id: target.project_id.clone(),
            task_id: target.task_id.clone(),
            expected_generation: target.generation.clone(),
            completion_id: target.completion_id.clone(),
            surface: rr_surface,
            tty: (rr_surface == ReadReceiptSurface::Terminal)
                .then(|| tty.map(|t| t.strip_prefix("/dev/").unwrap_or(t).to_owned()))
                .flatten(),
        });
        self.with_engine(|e| e.process_internal_event(ev, now).decision.ok)
    }

    pub fn foreground_candidates(&self) -> Vec<ForegroundCandidate> {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .foreground_candidates()
    }

    pub fn acknowledge_foreground_view(
        &self,
        candidates: &[ForegroundCandidate],
        evidence_kind: &str,
        value: &str,
    ) -> bool {
        let now = self.now_ms();
        self.with_engine(|e| e.acknowledge_foreground_view(candidates, evidence_kind, value, now))
    }

    pub fn has_external_collector(&self, lane: &str) -> bool {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .external_collectors
            .contains(lane)
    }

    pub fn authorization_epoch(&self) -> u64 {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .authorization_epoch()
    }

    pub fn server_ready(&self) -> bool {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .server_ready()
    }

    pub fn set_server_ready(&self, ready: bool) {
        self.with_engine(|e| e.set_server_ready(ready));
    }

    pub fn monitoring_ready(&self) -> bool {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .monitoring_ready(now)
    }

    pub fn enabled_lanes(&self) -> BTreeSet<BuiltinHostLane> {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .authorization()
            .enabled_lanes
            .clone()
    }

    pub fn is_agent_authorized(&self, canonical_agent: &str) -> bool {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .is_agent_authorized(canonical_agent)
    }

    pub fn can_probe_status_line_quota(&self, platform: &str) -> bool {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .can_probe_status_line_quota(platform)
    }

    pub fn resolve_canonical_agent(&self, raw: &str) -> Option<String> {
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .registry()
            .resolve(raw)
            .map(|d| d.id)
    }

    pub fn commit_authorization(&self, next: AuthorizationSnapshot) -> CollectionPlan {
        let now = self.now_ms();
        self.with_engine(|e| e.commit_authorization(next, now))
    }

    pub fn reconcile_runtime_config_consent(
        &self,
        obs: &RuntimeConfigObservation,
    ) -> Option<CollectionPlan> {
        let now = self.now_ms();
        self.with_engine(|e| e.reconcile_runtime_config_consent(obs, now))
    }

    pub fn sync_host_disk_consent(
        &self,
        auth_epoch: u64,
        lane: BuiltinHostLane,
        metadata_allowed: bool,
        data_access_allowed: bool,
    ) -> Result<bool, &'static str> {
        let now = self.now_ms();
        self.with_engine(|e| {
            e.sync_host_disk_consent(auth_epoch, lane, metadata_allowed, data_access_allowed, now)
        })
    }

    pub fn process_authorized_event(
        &self,
        auth_epoch: u64,
        raw: &Value,
    ) -> Result<ProcessEventOutput, &'static str> {
        let now = self.now_ms();
        let out = self.with_engine(|e| e.process_authorized_event(auth_epoch, raw, now))?;
        self.note_completed(&out);
        Ok(out)
    }

    pub fn process_authorized_internal_event(
        &self,
        auth_epoch: u64,
        event: InternalEvent,
    ) -> Result<ProcessEventOutput, &'static str> {
        let now = self.now_ms();
        let out = self.with_engine(|e| e.process_authorized_internal_event(auth_epoch, event, now))?;
        self.note_completed(&out);
        Ok(out)
    }

    pub fn process_collector_event(
        &self,
        auth_epoch: u64,
        source: &MonitorSource,
        run: u64,
        event: InternalEvent,
    ) -> Result<ProcessEventOutput, &'static str> {
        let now = self.now_ms();
        let out = self.with_engine(|e| e.process_collector_event(auth_epoch, source, run, event, now))?;
        self.note_completed(&out);
        Ok(out)
    }

    pub fn process_http_event(
        &self,
        raw: &Value,
        attempt_id: Option<&str>,
        enforce_auth: bool,
    ) -> Result<ProcessEventOutput, (StatusCode, &'static str)> {
        let now = self.now_ms();
        let out = self.with_engine(|e| e.process_http_event(raw, attempt_id, enforce_auth, now))?;
        self.note_completed(&out);
        Ok(out)
    }

    pub fn observe_http_quota(
        &self,
        obs: &QuotaObservation,
        enforce_auth: bool,
    ) -> Result<bool, StatusCode> {
        let now = self.now_ms();
        self.with_engine(|e| e.observe_http_quota(obs, enforce_auth, now))
    }

    pub fn effective_external_color(&self) -> Option<SignalColor> {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .effective_external_color(now)
    }

    pub fn is_degraded(&self) -> bool {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .is_degraded_at(now)
    }

    pub fn next_deadline_ms(&self) -> Option<i64> {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .next_deadline_ms(now)
    }

    pub fn process_raw_event_http(&self, raw: &Value) -> ProcessEventOutput {
        let now = self.now_ms();
        self.with_engine(|e| e.process_raw_event(raw, now))
    }

    pub fn submit_sample(
        &self,
        auth_epoch: u64,
        report: SampleReport,
        duration_ms: Option<i64>,
    ) -> Result<bool, &'static str> {
        let now = self.now_ms();
        self.with_engine(|e| e.submit_sample(auth_epoch, report, duration_ms, now))
    }

    pub fn observe_quota(
        &self,
        auth_epoch: Option<u64>,
        obs: &QuotaObservation,
    ) -> Result<bool, &'static str> {
        let now = self.now_ms();
        self.with_engine(|e| e.observe_quota(auth_epoch, obs, now))
    }

    pub fn observe_delegation_http(
        &self,
        raw: &Value,
        enforce_auth: bool,
    ) -> Result<bool, StatusCode> {
        let now = self.now_ms();
        let enumerator = NativeProcessEnumerator;
        self.with_engine(|e| {
            e.observe_delegation(raw, enforce_auth, |pid| enumerator.is_pid_alive(pid), now)
        })
    }

    pub fn observe_grok_receipt(&self, attempt_id: &str, phase: GrokBuildHookTransportPhase) {
        let now = self.now_ms();
        self.with_engine(|e| e.observe_grok_receipt(attempt_id, phase, now));
    }

    pub fn current_grok_transport_phase(&self) -> Option<GrokBuildHookTransportPhase> {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .current_grok_transport_phase(now)
    }

    pub fn observe_watcher_lease(&self, lease: &str) {
        let now = self.now_ms();
        self.with_engine(|e| e.observe_watcher_lease(lease, now));
    }

    pub fn active_watcher_leases(&self) -> Vec<String> {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .active_watcher_leases(now)
    }

    pub fn note_system_wake(&self) -> bool {
        let now = self.now_ms();
        self.with_engine(|e| e.note_system_wake(now))
    }

    pub fn tick(&self) -> TickResult {
        let now = self.now_ms();
        let res = self.with_engine(|e| e.tick(now));
        if !res.settled_notification_projects.is_empty() {
            self.bump_completed_pulse();
        }
        res
    }

    pub fn clear_host_presentations(
        &self,
        auth_epoch: u64,
        canonical_agent: &str,
    ) -> Result<bool, &'static str> {
        let now = self.now_ms();
        self.with_engine(|e| e.clear_host_presentations(auth_epoch, canonical_agent, now))
    }

    pub fn retire_host_watcher_recovered_sessions(
        &self,
        auth_epoch: u64,
        canonical_agent: &str,
    ) -> Result<bool, &'static str> {
        let now = self.now_ms();
        self.with_engine(|e| e.retire_host_watcher_recovered_sessions(auth_epoch, canonical_agent, now))
    }

    pub fn set_antigravity_attention_expected(&self, expected: bool) {
        let now = self.now_ms();
        self.with_engine(|e| e.set_antigravity_attention_expected(expected, now));
    }

    pub fn set_antigravity_attention_expected_for_epoch(
        &self,
        auth_epoch: u64,
        run: u64,
        expected: bool,
    ) -> Result<(), &'static str> {
        let now = self.now_ms();
        self.with_engine(|e| {
            e.set_antigravity_attention_expected_for_epoch(auth_epoch, run, expected, now)
        })
    }

    pub fn set_external_collector_expected(&self, lane: &str, expected: bool) {
        let now = self.now_ms();
        self.with_engine(|e| e.set_external_collector_expected(lane, expected, now));
    }

    pub fn redacted_diagnostics(&self) -> RedactedDiagnostics {
        let now = self.now_ms();
        self.inner
            .lock()
            .expect("engine mutex poisoned")
            .redacted_diagnostics(now)
    }
}

pub fn system_now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

