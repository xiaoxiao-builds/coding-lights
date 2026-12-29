use crate::accelerator::{FileWatchAccelerator, GrokWakeSocketServer};
use crate::codex_quota::{CodexQuotaController, CodexQuotaFetcher, ReqwestCodexQuotaFetcher};
use crate::hosts::antigravity::AntigravityCollector;
use crate::hosts::claude::ClaudeCollector;
use crate::hosts::codex::CodexCollector;
use crate::hosts::grok_build::GrokBuildCollector;
use crate::hosts::windows::WindowsCollector;
use crate::hosts::{CollectorPaths, SampleMeta};
use crate::worker::DatabaseReaderClient;
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_engine::http_server::{
    start_loopback_server, LoopbackServerConfig, RunningLoopbackServer,
};
use coding_lights_engine::{
    apply_runtime_config_consent, AuthorizationSnapshot, CollectionPlan, EngineHandle,
    LaneConsentResetGen,
};
use coding_lights_os_lite::private_files::inspect_private_runtime_config;
use coding_lights_os_lite::process::ProcessEnumerator;
use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{watch, Notify};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcileReport {
    pub plan: CollectionPlan,
    /// Lanes whose `database-reader` child could not be confirmed terminated/reaped during stop.
    pub unconfirmed_stops: Vec<BuiltinHostLane>,
}

/// Lock-free wake handle that NEVER contends with `CollectorSupervisor` lifecycle/reconcile locks,
/// so `NSWorkspaceDidWakeNotification` and macOS app activation wakes are NEVER silently dropped.
#[derive(Clone)]
pub struct SupervisorWakeHandle {
    engine: Arc<EngineHandle>,
    lanes: Arc<Mutex<BTreeMap<BuiltinHostLane, Arc<Notify>>>>,
    extras: Arc<Mutex<Vec<Arc<Notify>>>>,
}

impl SupervisorWakeHandle {
    fn new(engine: Arc<EngineHandle>) -> Self {
        Self {
            engine,
            lanes: Arc::new(Mutex::new(BTreeMap::new())),
            extras: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn wake_lane(&self, lane: BuiltinHostLane) -> bool {
        let guard = self
            .lanes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(notify) = guard.get(&lane) else {
            return false;
        };
        notify.notify_one();
        true
    }

    /// Wakes every enabled collector lane AND grants a bounded OS-sleep wake grace
    /// (reserved strictly for `NSWorkspaceDidWakeNotification`).
    pub fn wake_all_enabled_lanes(&self) {
        self.engine.note_system_wake();
        self.nudge_all_enabled_lanes();
    }

    /// Nudges every enabled collector lane to poll immediately WITHOUT granting OS-sleep
    /// health grace (used for file-watch events so a config/DB touch can never mask stale red).
    pub fn nudge_all_enabled_lanes(&self) {
        {
            let guard = self
                .lanes
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for notify in guard.values() {
                notify.notify_one();
            }
        }
        {
            let guard = self
                .extras
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for notify in guard.iter() {
                notify.notify_one();
            }
        }
    }

    fn sync_lane(&self, lane: BuiltinHostLane, wake: Option<Arc<Notify>>) {
        let mut guard = self
            .lanes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match wake {
            Some(n) => {
                guard.insert(lane, n);
            }
            None => {
                guard.remove(&lane);
            }
        }
    }

    fn set_extras(&self, next: Vec<Arc<Notify>>) {
        let mut guard = self
            .extras
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = next;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupMode {
    NormalBuiltins,
    PureCustomConnectors,
    ZeroHosts,
    DegradedConfigFailClosed,
}

struct ActiveLaneHandle<T = (), E = u64> {
    cancel_tx: watch::Sender<bool>,
    #[allow(dead_code)]
    epoch_tx: watch::Sender<E>,
    db_allowed_tx: Option<watch::Sender<bool>>,
    db_reader_active: Option<Arc<AtomicBool>>,
    wake: Arc<Notify>,
    join: tokio::task::JoinHandle<T>,
}

struct ActiveFlagGuard<'a>(&'a AtomicBool);
impl<'a> ActiveFlagGuard<'a> {
    fn enter(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(flag)
    }
}
impl Drop for ActiveFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Clone)]
struct LiveLaneConsentHandle {
    epoch_tx: watch::Sender<(u64, LaneConsentResetGen)>,
    db_allowed_tx: watch::Sender<bool>,
    wake: Arc<Notify>,
}

#[derive(Default)]
struct LiveConsentHandles {
    last_published_key: (u64, u64),
    lanes: BTreeMap<BuiltinHostLane, LiveLaneConsentHandle>,
    windows_epoch_tx: Option<watch::Sender<u64>>,
    codex_quota: Option<(watch::Sender<u64>, watch::Sender<bool>, Arc<Notify>)>,
}

fn plan_db_reader_allowed(lane: BuiltinHostLane, plan: &CollectionPlan) -> bool {
    match lane {
        BuiltinHostLane::Codex | BuiltinHostLane::Antigravity => {
            !plan.data_access_revoked_lanes.contains(&lane)
        }
        BuiltinHostLane::GrokBuild => !plan.metadata_revoked_lanes.contains(&lane),
        BuiltinHostLane::Claude => false,
    }
}

/// Single monotonic plan publisher for all live lanes, Windows collector, and Codex quota task
/// serialized under `live_handles` by `(authorization_epoch, revocation_epoch)`
/// so neither an older `reconcile_authorization_report` nor an older plan within the same
/// `authorization_epoch` can regress a lane past a newer `sync_host_disk_consent` revocation!
fn publish_plan_to_live_handles(
    live_handles: &Mutex<LiveConsentHandles>,
    plan: &CollectionPlan,
    wake_lanes: bool,
) {
    let mut guard = live_handles
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let next_key = (plan.authorization_epoch, plan.revocation_epoch);
    if next_key < guard.last_published_key {
        return;
    }
    guard.last_published_key = next_key;
    for (&lane, handle) in &guard.lanes {
        let db_allowed = plan_db_reader_allowed(lane, plan);
        handle.db_allowed_tx.send_if_modified(|cur| {
            if *cur != db_allowed {
                *cur = db_allowed;
                true
            } else {
                false
            }
        });
        let reset_gen = plan.consent_reset_gen.get(&lane).copied().unwrap_or_default();
        let next_pair = (plan.authorization_epoch, reset_gen);
        handle.epoch_tx.send_if_modified(|cur| {
            if *cur != next_pair {
                *cur = next_pair;
                true
            } else {
                false
            }
        });
        if wake_lanes {
            handle.wake.notify_one();
        }
    }
    if let Some(ref tx) = guard.windows_epoch_tx {
        tx.send_if_modified(|cur| {
            if *cur != plan.authorization_epoch {
                *cur = plan.authorization_epoch;
                true
            } else {
                false
            }
        });
    }
    if let Some((ref epoch_tx, ref cancel_tx, ref wake)) = guard.codex_quota {
        if !plan.quota_consent.codex_network {
            let _ = cancel_tx.send(true);
            wake.notify_one();
        } else {
            epoch_tx.send_if_modified(|cur| {
                if *cur != plan.authorization_epoch {
                    *cur = plan.authorization_epoch;
                    true
                } else {
                    false
                }
            });
            if wake_lanes {
                wake.notify_one();
            }
        }
    }
}

/// Unified disk-consent read + conditional CAS commit shared by BOTH background disk syncs
/// (`sync_runtime_config_from_disk_inner`) and explicit authorization reconciles
/// (`reconcile_authorization_with_disk_consent`). Reads `runtime.json` outside the `Engine` mutex,
/// retries if concurrent `sync_host_disk_consent` changed authorization or revocation state mid-read,
/// and fail-closed merges any concurrent revocations if retries are exhausted — making it
/// mathematically impossible for an older disk read to re-grant a freshly revoked consent!
fn commit_disk_consent_cas(
    engine: &EngineHandle,
    runtime_config_path: &std::path::Path,
    disk_consent_lock: &Mutex<()>,
    explicit_next: Option<AuthorizationSnapshot>,
) -> Option<CollectionPlan> {
    let _disk_guard = disk_consent_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut last_obs = None;
    for _ in 0..4 {
        let before = engine.with_engine(|e| {
            (
                e.authorization_epoch(),
                e.revocation_epoch(),
                e.authorization().metadata_revoked_lanes.clone(),
                e.authorization().data_access_revoked_lanes.clone(),
            )
        });
        let obs = inspect_private_runtime_config(runtime_config_path);
        let now = engine.now_ms();
        let attempt = engine.with_engine(|e| {
            let cur = e.authorization();
            if e.authorization_epoch() != before.0
                || e.revocation_epoch() != before.1
                || cur.metadata_revoked_lanes != before.2
                || cur.data_access_revoked_lanes != before.3
            {
                return Err(());
            }
            match explicit_next.as_ref() {
                Some(base) => {
                    let mut cand = base.clone();
                    apply_runtime_config_consent(&mut cand, &obs);
                    Ok(Some(e.commit_authorization(cand, now)))
                }
                None => Ok(e.reconcile_runtime_config_consent(&obs, now)),
            }
        });
        if let Ok(result) = attempt {
            return result;
        }
        last_obs = Some(obs);
    }
    // Fail-closed fallback on continuous concurrent churn: preserve EVERY currently active
    // revocation in `Engine` while committing so a stale disk read can NEVER re-grant consent!
    let obs = last_obs.unwrap_or_else(|| inspect_private_runtime_config(runtime_config_path));
    let now = engine.now_ms();
    engine.with_engine(|e| {
        let cur = e.authorization().clone();
        let mut cand = explicit_next.unwrap_or_else(|| cur.clone());
        apply_runtime_config_consent(&mut cand, &obs);
        for &lane in &cur.metadata_revoked_lanes {
            if cand.enabled_lanes.contains(&lane) {
                cand.metadata_revoked_lanes.insert(lane);
            }
        }
        for &lane in &cur.data_access_revoked_lanes {
            if cand.enabled_lanes.contains(&lane) {
                cand.data_access_revoked_lanes.insert(lane);
            }
        }
        cand.quota_consent.claude_status_line &= cur.quota_consent.claude_status_line;
        cand.quota_consent.codex_network &= cur.quota_consent.codex_network;
        cand.quota_consent.antigravity_cli_status_line &=
            cur.quota_consent.antigravity_cli_status_line;
        if cand.enabled_lanes == cur.enabled_lanes
            && cand.custom_connectors == cur.custom_connectors
            && cand.quota_consent == cur.quota_consent
            && cand.metadata_revoked_lanes == cur.metadata_revoked_lanes
            && cand.data_access_revoked_lanes == cur.data_access_revoked_lanes
            && cand.antigravity_attention_expected == cur.antigravity_attention_expected
        {
            return None;
        }
        Some(e.commit_authorization(cand, now))
    })
}

/// Unified direct-disk `runtime.json` consent reconciliation shared by `FileWatchAccelerator`
/// callbacks and explicit supervisor syncs:
/// - Reads `runtime.json` fail-closed and reconciles `Engine` consent atomically via
///   `commit_disk_consent_cas` (bumping `revocation_epoch` ONCE on any `allowed -> revoked` edge
///   even when `CoreStore` was already emptied by a prior `SessionEnd`).
/// - Immediately flips `db_allowed_tx` to `false` on any revoked lane, cancelling & reaping any
///   in-flight `database-reader` child process without waiting for poll timeout.
/// - Cancels in-flight Codex network quota probes if `codex_network` was revoked, and forwards
///   the new `(authorization_epoch, consent_reset_gen)` monotonically to all surviving lanes.
fn sync_runtime_config_from_disk_inner(
    engine: &EngineHandle,
    runtime_config_path: &std::path::Path,
    live_handles: &Mutex<LiveConsentHandles>,
    disk_consent_lock: &Mutex<()>,
) -> bool {
    let Some(plan) =
        commit_disk_consent_cas(engine, runtime_config_path, disk_consent_lock, None)
    else {
        return false;
    };
    publish_plan_to_live_handles(live_handles, &plan, true);
    true
}

/// Creates a per-poll cancellation receiver that triggers immediately if EITHER the lane is
/// cancelled (`lane_cancel_rx == true`) OR DB-reader consent flips off (`db_allowed_rx == false`).
fn spawn_poll_cancel_bridge(
    mut lane_cancel_rx: watch::Receiver<bool>,
    mut db_allowed_rx: watch::Receiver<bool>,
) -> (watch::Receiver<bool>, tokio::task::JoinHandle<()>) {
    let initial = *lane_cancel_rx.borrow() || !*db_allowed_rx.borrow();
    let (tx, rx) = watch::channel(initial);
    let bridge = tokio::spawn(async move {
        if initial {
            return;
        }
        loop {
            tokio::select! {
                res = lane_cancel_rx.changed() => {
                    if res.is_err() || *lane_cancel_rx.borrow() {
                        let _ = tx.send(true);
                        break;
                    }
                }
                res = db_allowed_rx.changed() => {
                    if res.is_err() || !*db_allowed_rx.borrow() {
                        let _ = tx.send(true);
                        break;
                    }
                }
            }
        }
    });
    (rx, bridge)
}

/// Manages all four built-in host collector lanes, optional Windows external collector,
/// Codex async network quota enhancer, file-watch accelerator, and deadline-driven `Engine::tick()`
/// timer with strict 4-epoch revocation gating:
/// - On `reconcile_authorization(next)`:
///   1. Atomically commits `AuthorizationSnapshot` into `Engine` (bumping `authorization_epoch`
///      and purging revoked host state immediately).
///   2. Cancels and **awaits full stop** of all revoked lanes (and revoked Codex quota enhancer)
///      BEFORE returning.
///   3. Preserves unaffected healthy lanes (forwarding the updated `authorization_epoch` without
///      resetting their healthy heartbeats!).
///   4. Spawns newly enabled lanes with fresh monotonic `collector_run` and keeps the independent
///      deadline `tick()` task running so initial-sample timeouts and 180s staleness always fire.
pub struct CollectorSupervisor {
    engine: Arc<EngineHandle>,
    paths: CollectorPaths,
    enumerator: Arc<dyn ProcessEnumerator>,
    reader: Arc<dyn DatabaseReaderClient>,
    codex_quota_fetcher: Option<Arc<dyn CodexQuotaFetcher>>,
    poll_interval: Duration,
    next_run: AtomicU64,
    lanes: BTreeMap<BuiltinHostLane, ActiveLaneHandle<bool, (u64, LaneConsentResetGen)>>,
    windows_lane: Option<ActiveLaneHandle>,
    codex_quota_task: Option<ActiveLaneHandle>,
    tick_task: Option<ActiveLaneHandle>,
    runtime_config_sync_task: Option<ActiveLaneHandle>,
    runtime_config_wake: Arc<Notify>,
    live_handles: Arc<Mutex<LiveConsentHandles>>,
    disk_consent_lock: Arc<Mutex<()>>,
    on_worker_stop_unconfirmed: Option<Arc<dyn Fn(BuiltinHostLane) + Send + Sync>>,
    grok_wake: Option<GrokWakeSocketServer>,
    file_watch: Option<FileWatchAccelerator>,
    wake_handle: SupervisorWakeHandle,
}

impl CollectorSupervisor {
    pub fn new(
        engine: Arc<EngineHandle>,
        paths: CollectorPaths,
        enumerator: Arc<dyn ProcessEnumerator>,
        reader: Arc<dyn DatabaseReaderClient>,
    ) -> Self {
        let codex_quota_fetcher: Option<Arc<dyn CodexQuotaFetcher>> =
            ReqwestCodexQuotaFetcher::new()
                .ok()
                .map(|f| Arc::new(f) as Arc<dyn CodexQuotaFetcher>);
        let wake_handle = SupervisorWakeHandle::new(engine.clone());
        Self {
            engine,
            paths,
            enumerator,
            reader,
            codex_quota_fetcher,
            poll_interval: Duration::from_secs(5),
            next_run: AtomicU64::new(1),
            lanes: BTreeMap::new(),
            windows_lane: None,
            codex_quota_task: None,
            tick_task: None,
            runtime_config_sync_task: None,
            runtime_config_wake: Arc::new(Notify::new()),
            live_handles: Arc::new(Mutex::new(LiveConsentHandles::default())),
            disk_consent_lock: Arc::new(Mutex::new(())),
            on_worker_stop_unconfirmed: None,
            grok_wake: None,
            file_watch: None,
            wake_handle,
        }
    }

    pub fn with_on_worker_stop_unconfirmed(
        mut self,
        cb: Arc<dyn Fn(BuiltinHostLane) + Send + Sync>,
    ) -> Self {
        self.on_worker_stop_unconfirmed = Some(cb);
        self
    }

    /// Synchronously reconciles on-disk `runtime.json` consent into `Engine` and immediately
    /// signals any newly-revoked in-flight `database-reader` or Codex quota task to cancel.
    pub fn sync_runtime_config_from_disk(&self) -> bool {
        sync_runtime_config_from_disk_inner(
            &self.engine,
            &self.paths.runtime_config_path,
            &self.live_handles,
            &self.disk_consent_lock,
        )
    }

    pub fn wake_handle(&self) -> SupervisorWakeHandle {
        self.wake_handle.clone()
    }

    fn refresh_extra_wakes(&self) {
        let mut extras = Vec::new();
        if let Some(ref h) = self.windows_lane {
            extras.push(h.wake.clone());
        }
        if let Some(ref h) = self.codex_quota_task {
            extras.push(h.wake.clone());
        }
        if let Some(ref h) = self.tick_task {
            extras.push(h.wake.clone());
        }
        self.wake_handle.set_extras(extras);
    }

    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = interval;
        self
    }

    pub fn with_codex_quota_fetcher(mut self, fetcher: Arc<dyn CodexQuotaFetcher>) -> Self {
        self.codex_quota_fetcher = Some(fetcher);
        self
    }

    pub fn active_lanes(&self) -> BTreeSet<BuiltinHostLane> {
        self.lanes.keys().copied().collect()
    }

    pub fn has_windows_lane(&self) -> bool {
        self.windows_lane.is_some()
    }

    pub fn has_codex_quota_task(&self) -> bool {
        self.codex_quota_task.is_some()
    }

    /// Classifies startup state (handles pure custom connectors, zero hosts, corrupt/unreadable
    /// `runtime.json`, and normal built-in host operation safely without panic or false red).
    pub fn detect_startup_mode(&self, auth: &AuthorizationSnapshot) -> StartupMode {
        let cfg_obs = inspect_private_runtime_config(&self.paths.runtime_config_path);
        if !cfg_obs.ok {
            return StartupMode::DegradedConfigFailClosed;
        }
        if auth.enabled_lanes.is_empty() && !auth.custom_connectors.is_empty() {
            return StartupMode::PureCustomConnectors;
        }
        if auth.enabled_lanes.is_empty() {
            return StartupMode::ZeroHosts;
        }
        StartupMode::NormalBuiltins
    }

    /// Ensures the independent deadline-driven `Engine::tick()` loop is running.
    pub fn ensure_tick_loop(&mut self) {
        if self.tick_task.is_some() {
            return;
        }
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (epoch_tx, _epoch_rx) = watch::channel(self.engine.authorization_epoch());
        let wake = Arc::new(Notify::new());
        let engine = self.engine.clone();
        let wake_rx = wake.clone();
        let mut deadline_rx = engine.subscribe_deadline();

        let join = tokio::spawn(async move {
            loop {
                if *cancel_rx.borrow() {
                    break;
                }
                let now = engine.now_ms();
                let wait_ms = match engine.next_deadline_ms() {
                    Some(deadline) => (deadline - now).clamp(25, 1_000) as u64,
                    None => 1_000,
                };
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {
                        engine.tick();
                    }
                    _ = wake_rx.notified() => {
                        engine.tick();
                    }
                    changed = deadline_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                    _ = wait_cancel(&mut cancel_rx) => break,
                }
            }
        });

        self.tick_task = Some(ActiveLaneHandle {
            cancel_tx,
            epoch_tx,
            db_allowed_tx: None,
            db_reader_active: None,
            wake,
            join,
        });
        self.ensure_runtime_config_sync_task();
        self.refresh_extra_wakes();
    }

    fn ensure_runtime_config_sync_task(&mut self) {
        if self.runtime_config_sync_task.is_some() {
            return;
        }
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (epoch_tx, _epoch_rx) = watch::channel(0u64);
        let wake = self.runtime_config_wake.clone();
        let wake_rx = wake.clone();
        let engine = self.engine.clone();
        let rt_path = self.paths.runtime_config_path.clone();
        let live_handles = self.live_handles.clone();
        let disk_consent_lock = self.disk_consent_lock.clone();

        let join = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = wake_rx.notified() => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                        sync_runtime_config_from_disk_inner(
                            &engine,
                            &rt_path,
                            &live_handles,
                            &disk_consent_lock,
                        );
                    }
                    _ = wait_cancel(&mut cancel_rx) => break,
                }
            }
        });

        self.runtime_config_sync_task = Some(ActiveLaneHandle {
            cancel_tx,
            epoch_tx,
            db_allowed_tx: None,
            db_reader_active: None,
            wake,
            join,
        });
    }

    /// Starts or stops the dedicated Windows external collector lane (used on Windows hosts or
    /// headless Windows integration testing).
    pub async fn set_windows_collector_enabled(&mut self, enabled: bool) {
        self.ensure_tick_loop();
        if !enabled {
            {
                let mut guard = self
                    .live_handles
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.windows_epoch_tx = None;
            }
            if let Some(handle) = self.windows_lane.take() {
                let _ = handle.cancel_tx.send(true);
                handle.wake.notify_one();
                let _ = handle.join.await;
            }
            self.refresh_extra_wakes();
            self.engine.set_external_collector_expected("windows", false);
            return;
        }
        self.engine.set_external_collector_expected("windows", true);
        if self.windows_lane.is_some() {
            return;
        }
        let run = self.next_run.fetch_add(1, Ordering::SeqCst);
        let initial_epoch = self.engine.authorization_epoch();
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (epoch_tx, epoch_rx) = watch::channel(initial_epoch);
        let wake = Arc::new(Notify::new());
        let engine = self.engine.clone();
        let enumerator = self.enumerator.clone();
        let support_dir = Some(self.paths.support_dir.clone());
        let poll_interval = self.poll_interval;
        let wake_rx = wake.clone();

        let join = tokio::spawn(async move {
            let collector = WindowsCollector::new(support_dir);
            let mut seq: u64 = 0;
            loop {
                if *cancel_rx.borrow() {
                    break;
                }
                seq = seq.saturating_add(1);
                let meta = SampleMeta {
                    auth_epoch: *epoch_rx.borrow(),
                    run,
                    seq,
                };
                let _ = collector.poll_once(&engine, enumerator.as_ref(), meta);
                tokio::select! {
                    _ = tokio::time::sleep(poll_interval) => {}
                    _ = wake_rx.notified() => {}
                    _ = wait_cancel(&mut cancel_rx) => break,
                }
            }
        });
        {
            let mut guard = self
                .live_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.windows_epoch_tx = Some(epoch_tx.clone());
        }
        self.windows_lane = Some(ActiveLaneHandle {
            cancel_tx,
            epoch_tx,
            db_allowed_tx: None,
            db_reader_active: None,
            wake,
            join,
        });
        self.refresh_extra_wakes();
    }

    /// Atomically commits new authorization and awaits clean stop of every revoked lane!
    pub async fn reconcile_authorization(&mut self, next: AuthorizationSnapshot) -> CollectionPlan {
        self.reconcile_authorization_report(next).await.plan
    }

    /// Reconciles authorization after observing on-disk `runtime.json` consent inside the same
    /// serialization lock as background disk syncs, guaranteeing an older disk observation
    /// can NEVER overwrite a newer on-disk revocation with a higher `authorization_epoch`.
    pub async fn reconcile_authorization_with_disk_consent(
        &mut self,
        next: AuthorizationSnapshot,
    ) -> ReconcileReport {
        self.reconcile_authorization_inner(next, true).await
    }

    /// Reconciles authorization and reports any revoked lane whose isolated `database-reader`
    /// subprocess failed to confirm termination/reap.
    pub async fn reconcile_authorization_report(
        &mut self,
        next: AuthorizationSnapshot,
    ) -> ReconcileReport {
        self.reconcile_authorization_inner(next, false).await
    }

    async fn reconcile_authorization_inner(
        &mut self,
        next: AuthorizationSnapshot,
        attach_disk_consent: bool,
    ) -> ReconcileReport {
        self.ensure_tick_loop();
        let mut latest_plan = if attach_disk_consent {
            commit_disk_consent_cas(
                &self.engine,
                &self.paths.runtime_config_path,
                &self.disk_consent_lock,
                Some(next),
            )
            .unwrap_or_else(|| self.engine.collection_plan())
        } else {
            let _disk_guard = self
                .disk_consent_lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            self.engine.commit_authorization(next)
        };
        let mut unconfirmed_stops = Vec::new();

        // Single outer convergence loop over Steps 1–4: guarantees that ANY revocation committed
        // concurrently by disk sync (whether during a prior `join.await` OR while Step 3/4 spawns
        // new lanes!) is stopped and awaited BEFORE returning, and `report.plan` is ALWAYS the
        // exact plan that passed stop verification!
        let final_plan = loop {
            // 1. Stop & await every revoked lane AND every retained lane whose DB consent was revoked.
            let stop_lanes: Vec<BuiltinHostLane> = self
                .lanes
                .iter()
                .filter_map(|(&lane, handle)| {
                    let fully_revoked = !latest_plan.enabled_lanes.contains(&lane);
                    let db_was_allowed = handle
                        .db_allowed_tx
                        .as_ref()
                        .is_some_and(|tx| *tx.borrow());
                    let db_still_active = handle
                        .db_reader_active
                        .as_ref()
                        .is_some_and(|flag| flag.load(Ordering::SeqCst));
                    let db_must_await_stop = (db_was_allowed || db_still_active)
                        && !plan_db_reader_allowed(lane, &latest_plan);
                    (fully_revoked || db_must_await_stop).then_some(lane)
                })
                .collect();
            let want_codex_quota_now = latest_plan.enabled_lanes.contains(&BuiltinHostLane::Codex)
                && latest_plan.quota_consent.codex_network
                && self.codex_quota_fetcher.is_some();
            let revoked_quota_handle = if !want_codex_quota_now
                || self
                    .codex_quota_task
                    .as_ref()
                    .is_some_and(|h| *h.cancel_tx.borrow())
            {
                {
                    let mut guard = self
                        .live_handles
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.codex_quota = None;
                }
                self.codex_quota_task.take().inspect(|handle| {
                    let _ = handle.cancel_tx.send(true);
                    handle.wake.notify_one();
                })
            } else {
                None
            };
            if !stop_lanes.is_empty() || revoked_quota_handle.is_some() {
                let mut revoked_handles = Vec::with_capacity(stop_lanes.len());
                for lane in stop_lanes {
                    self.wake_handle.sync_lane(lane, None);
                    {
                        let mut guard = self
                            .live_handles
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        guard.lanes.remove(&lane);
                    }
                    if let Some(handle) = self.lanes.remove(&lane) {
                        let _ = handle.cancel_tx.send(true);
                        handle.wake.notify_one();
                        revoked_handles.push((lane, handle));
                    }
                }
                if let Some(handle) = revoked_quota_handle {
                    let _ = handle.join.await;
                }
                for (lane, handle) in revoked_handles {
                    match handle.join.await {
                        Ok(stop_unconfirmed) => {
                            if stop_unconfirmed {
                                unconfirmed_stops.push(lane);
                            }
                        }
                        Err(_) => {
                            unconfirmed_stops.push(lane);
                        }
                    }
                    if lane == BuiltinHostLane::GrokBuild
                        && let Some(wake_srv) = self.grok_wake.take()
                    {
                        wake_srv.shutdown().await;
                    }
                }
                latest_plan = self.engine.collection_plan();
                continue;
            }

            // 2. Publish the CURRENT authoritative plan monotonically to surviving lanes!
            publish_plan_to_live_handles(&self.live_handles, &latest_plan, false);

            // 3. Start newly enabled lanes (or retained lanes respawned after DB-consent revocation).
            for &lane in &latest_plan.enabled_lanes {
                if self.lanes.contains_key(&lane) {
                    continue;
                }
                let initial_reset_gen = latest_plan
                    .consent_reset_gen
                    .get(&lane)
                    .copied()
                    .unwrap_or_default();
                let db_allowed = plan_db_reader_allowed(lane, &latest_plan);
                let handle = self
                    .spawn_lane(
                        lane,
                        latest_plan.authorization_epoch,
                        initial_reset_gen,
                        db_allowed,
                    )
                    .await;
                self.wake_handle.sync_lane(lane, Some(handle.wake.clone()));
                if let Some(ref db_tx) = handle.db_allowed_tx {
                    let mut guard = self
                        .live_handles
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.lanes.insert(
                        lane,
                        LiveLaneConsentHandle {
                            epoch_tx: handle.epoch_tx.clone(),
                            db_allowed_tx: db_tx.clone(),
                            wake: handle.wake.clone(),
                        },
                    );
                }
                self.lanes.insert(lane, handle);
            }

            // 4. Start Codex async network quota enhancer when consented.
            if want_codex_quota_now
                && self.codex_quota_task.is_none()
                && let Some(fetcher) = self.codex_quota_fetcher.clone()
            {
                let handle = self.spawn_codex_quota(latest_plan.authorization_epoch, fetcher);
                {
                    let mut guard = self
                        .live_handles
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.codex_quota = Some((
                        handle.epoch_tx.clone(),
                        handle.cancel_tx.clone(),
                        handle.wake.clone(),
                    ));
                }
                self.codex_quota_task = Some(handle);
            }

            // Re-check engine plan after Step 3/4 spawns: if any disk sync committed a new
            // authorization or revocation while spawning, re-enter Step 1 to stop & await it!
            let next_plan = self.engine.collection_plan();
            if next_plan.authorization_epoch != latest_plan.authorization_epoch
                || next_plan.revocation_epoch != latest_plan.revocation_epoch
            {
                latest_plan = next_plan;
                continue;
            }
            publish_plan_to_live_handles(&self.live_handles, &latest_plan, false);
            break latest_plan;
        };

        // 5. Sync optional FileWatchAccelerator paths (Accelerator failure NEVER turns light red).
        self.sync_file_watcher(&final_plan.enabled_lanes);
        self.refresh_extra_wakes();

        ReconcileReport {
            plan: final_plan,
            unconfirmed_stops,
        }
    }

    fn sync_file_watcher(&mut self, enabled: &BTreeSet<BuiltinHostLane>) {
        let mut watch_files = Vec::new();
        let mut watch_dirs = Vec::new();
        if !enabled.is_empty() {
            watch_files.push(self.paths.runtime_config_path.clone());
            if let Some(parent) = self.paths.runtime_config_path.parent() {
                watch_dirs.push(
                    std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf()),
                );
            }
        }
        if enabled.contains(&BuiltinHostLane::Codex) {
            watch_files.push(self.paths.codex_home.join("auth.json"));
            watch_files.push(self.paths.codex_home.join("state_5.sqlite"));
            watch_files.push(self.paths.codex_home.join("state_5.sqlite-wal"));
        }
        if enabled.contains(&BuiltinHostLane::Antigravity) {
            let ag_dir = self.paths.home_dir.join(".gemini").join("antigravity");
            watch_files.push(ag_dir.join("conversation_summaries.db"));
            watch_files.push(ag_dir.join("conversation_summaries.db-wal"));
        }
        if watch_files.is_empty() && watch_dirs.is_empty() {
            if let Some(ref mut fw) = self.file_watch {
                fw.clear();
            }
            return;
        }
        if self.file_watch.is_none() {
            let rt_path = self.paths.runtime_config_path.clone();
            let rt_name = rt_path.file_name().map(std::ffi::OsStr::to_os_string);
            let rt_parent = rt_path.parent().map(std::path::Path::to_path_buf);
            let rt_parent_canon = rt_path
                .parent()
                .and_then(|d| std::fs::canonicalize(d).ok());
            let rt_wake = self.runtime_config_wake.clone();
            let wake_handle = self.wake_handle.clone();
            self.file_watch = Some(FileWatchAccelerator::with_on_event_paths(move |paths| {
                let is_runtime_config_path = |p: &std::path::Path| {
                    if p == rt_path {
                        return true;
                    }
                    let same_name = rt_name.is_some() && p.file_name() == rt_name.as_deref();
                    same_name
                        && (p.parent() == rt_parent.as_deref()
                            || (rt_parent_canon.is_some()
                                && p.parent() == rt_parent_canon.as_deref()))
                };
                let touches_runtime_config =
                    paths.is_empty() || paths.iter().any(|p| is_runtime_config_path(p));
                if touches_runtime_config {
                    rt_wake.notify_one();
                }
                let touches_other =
                    paths.is_empty() || paths.iter().any(|p| !is_runtime_config_path(p));
                if touches_other {
                    wake_handle.nudge_all_enabled_lanes();
                }
            }));
        }
        if let Some(ref mut fw) = self.file_watch {
            fw.sync_paths(&watch_files, &watch_dirs);
        }
    }

    /// Wakes a single enabled built-in lane immediately (e.g. on macOS app launch/activate/quit
    /// or post-deeplink completion confirmation). Returns true iff that lane is active.
    pub fn wake_lane(&self, lane: BuiltinHostLane) -> bool {
        self.wake_handle.wake_lane(lane)
    }

    /// Wakes every enabled collector lane and the tick loop (used on `NSWorkspaceDidWakeNotification`).
    pub fn wake_all_enabled_lanes(&self) {
        self.wake_handle.wake_all_enabled_lanes();
    }

    pub async fn shutdown(&mut self) {
        let _ = self.shutdown_report().await;
    }

    /// Stops all active collectors, quota tasks, and accelerators, returning any host lanes
    /// whose `database-reader` child failed to confirm termination/reap.
    pub async fn shutdown_report(&mut self) -> Vec<BuiltinHostLane> {
        let mut unconfirmed_stops = Vec::new();
        if let Some(ref mut fw) = self.file_watch {
            fw.clear();
        }
        self.file_watch = None;

        // Signal all cancellations first before awaiting any joins.
        {
            let mut guard = self
                .live_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.lanes.clear();
            guard.windows_epoch_tx = None;
            guard.codex_quota = None;
        }
        let rt_sync_handle = self.runtime_config_sync_task.take().inspect(|h| {
            let _ = h.cancel_tx.send(true);
            h.wake.notify_one();
        });
        let quota_handle = self.codex_quota_task.take().inspect(|h| {
            let _ = h.cancel_tx.send(true);
            h.wake.notify_one();
        });
        let win_handle = self.windows_lane.take().inspect(|h| {
            let _ = h.cancel_tx.send(true);
            h.wake.notify_one();
        });
        let all: Vec<BuiltinHostLane> = self.lanes.keys().copied().collect();
        let mut lane_handles = Vec::with_capacity(all.len());
        for lane in all {
            self.wake_handle.sync_lane(lane, None);
            if let Some(handle) = self.lanes.remove(&lane) {
                let _ = handle.cancel_tx.send(true);
                handle.wake.notify_one();
                lane_handles.push((lane, handle));
            }
        }
        let tick_handle = self.tick_task.take().inspect(|h| {
            let _ = h.cancel_tx.send(true);
            h.wake.notify_one();
        });

        if let Some(handle) = rt_sync_handle {
            let _ = handle.join.await;
        }
        if let Some(handle) = quota_handle {
            let _ = handle.join.await;
        }
        if let Some(handle) = win_handle {
            let _ = handle.join.await;
        }
        for (lane, handle) in lane_handles {
            match handle.join.await {
                Ok(stop_unconfirmed) => {
                    if stop_unconfirmed {
                        unconfirmed_stops.push(lane);
                    }
                }
                Err(_) => {
                    unconfirmed_stops.push(lane);
                }
            }
        }
        if let Some(wake_srv) = self.grok_wake.take() {
            wake_srv.shutdown().await;
        }
        if let Some(handle) = tick_handle {
            let _ = handle.join.await;
        }
        self.refresh_extra_wakes();
        unconfirmed_stops
    }

    fn spawn_codex_quota(
        &self,
        initial_epoch: u64,
        fetcher: Arc<dyn CodexQuotaFetcher>,
    ) -> ActiveLaneHandle {
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (epoch_tx, epoch_rx) = watch::channel(initial_epoch);
        let wake = Arc::new(Notify::new());
        let engine = self.engine.clone();
        let auth_path = self.paths.codex_home.join("auth.json");
        let runtime_config_path = self.paths.runtime_config_path.clone();
        let wake_rx = wake.clone();
        let poll_interval = self.poll_interval.max(Duration::from_secs(5));

        let join = tokio::spawn(async move {
            let mut ctrl = CodexQuotaController::new(auth_path, fetcher)
                .with_runtime_config_path(runtime_config_path);
            loop {
                if *cancel_rx.borrow() {
                    break;
                }
                let epoch = *epoch_rx.borrow();
                let in_use = engine.with_engine(|e| {
                    e.store()
                        .sessions
                        .values()
                        .any(|s| s.agent == "codex-desktop")
                });
                tokio::select! {
                    _ = ctrl.refresh_once(&engine, epoch, in_use) => {}
                    _ = wait_cancel(&mut cancel_rx) => break,
                }
                tokio::select! {
                    _ = tokio::time::sleep(poll_interval) => {}
                    _ = wake_rx.notified() => {}
                    _ = wait_cancel(&mut cancel_rx) => break,
                }
            }
        });
        ActiveLaneHandle {
            cancel_tx,
            epoch_tx,
            db_allowed_tx: None,
            db_reader_active: None,
            wake,
            join,
        }
    }

    async fn spawn_lane(
        &mut self,
        lane: BuiltinHostLane,
        initial_epoch: u64,
        initial_reset_gen: LaneConsentResetGen,
        db_reader_allowed: bool,
    ) -> ActiveLaneHandle<bool, (u64, LaneConsentResetGen)> {
        let run = self.next_run.fetch_add(1, Ordering::SeqCst);
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (epoch_tx, mut epoch_rx) = watch::channel((initial_epoch, initial_reset_gen));
        let (db_allowed_tx, db_allowed_rx) = watch::channel(db_reader_allowed);
        let db_reader_active = Arc::new(AtomicBool::new(false));
        let db_reader_active_task = db_reader_active.clone();
        let wake = Arc::new(Notify::new());

        if lane == BuiltinHostLane::GrokBuild {
            let wake_srv = GrokWakeSocketServer::start(&self.paths.support_dir, wake.clone()).await;
            self.grok_wake = Some(wake_srv);
        }

        let engine = self.engine.clone();
        let paths = self.paths.clone();
        let enumerator = self.enumerator.clone();
        let reader = self.reader.clone();
        let poll_interval = self.poll_interval;
        let wake_rx = wake.clone();
        let on_unconfirmed = self.on_worker_stop_unconfirmed.clone();

        let join = tokio::spawn(async move {
            let mut seq: u64 = 0;
            let mut last_reset_gen = initial_reset_gen;
            let mut worker_stop_unconfirmed = false;
            let mut claude =
                (lane == BuiltinHostLane::Claude).then(|| ClaudeCollector::new(paths.clone()));
            let mut codex =
                (lane == BuiltinHostLane::Codex).then(|| CodexCollector::new(paths.clone()));
            let mut grok =
                (lane == BuiltinHostLane::GrokBuild).then(|| GrokBuildCollector::new(paths.clone()));
            let mut ag = (lane == BuiltinHostLane::Antigravity)
                .then(|| AntigravityCollector::new(paths.clone()));

            loop {
                if *cancel_rx.borrow() {
                    break;
                }
                let (auth_epoch, reset_gen) = *epoch_rx.borrow_and_update();
                if reset_gen.metadata > last_reset_gen.metadata {
                    if let Some(ref mut c) = claude {
                        c.reset_metadata_state();
                    }
                    if let Some(ref mut c) = codex {
                        c.reset_metadata_state();
                    }
                    if let Some(ref mut g) = grok {
                        g.reset_metadata_state();
                    }
                    if let Some(ref mut a) = ag {
                        a.reset_metadata_state();
                    }
                }
                if reset_gen.data_access > last_reset_gen.data_access {
                    if let Some(ref mut c) = codex {
                        c.reset_data_access_state();
                    }
                    if let Some(ref mut a) = ag {
                        a.reset_data_access_state();
                    }
                }
                last_reset_gen = reset_gen;
                seq = seq.saturating_add(1);
                let meta = SampleMeta {
                    auth_epoch,
                    run,
                    seq,
                };
                let mut next_sleep = poll_interval;
                match lane {
                    BuiltinHostLane::Claude => {
                        if let Some(ref mut c) = claude {
                            let _ = c.poll_once(&engine, enumerator.as_ref(), meta);
                            let backoff = c.backoff_delay();
                            if !backoff.is_zero() {
                                next_sleep = backoff;
                            }
                        }
                    }
                    BuiltinHostLane::Codex => {
                        if let Some(ref mut c) = codex {
                            let _active_guard = ActiveFlagGuard::enter(&db_reader_active_task);
                            let (poll_cancel, bridge) =
                                spawn_poll_cancel_bridge(cancel_rx.clone(), db_allowed_rx.clone());
                            let res = c
                                .poll_once(
                                    &engine,
                                    enumerator.as_ref(),
                                    Some(reader.as_ref()),
                                    meta,
                                    poll_cancel,
                                )
                                .await;
                            bridge.abort();
                            if let Ok(out) = res
                                && out.worker_stop_unconfirmed
                            {
                                worker_stop_unconfirmed = true;
                                if let Some(ref cb) = on_unconfirmed {
                                    cb(lane);
                                }
                            }
                        }
                    }
                    BuiltinHostLane::GrokBuild => {
                        if let Some(ref mut g) = grok {
                            let _active_guard = ActiveFlagGuard::enter(&db_reader_active_task);
                            let (poll_cancel, bridge) =
                                spawn_poll_cancel_bridge(cancel_rx.clone(), db_allowed_rx.clone());
                            let res = g
                                .poll_once(
                                    &engine,
                                    enumerator.as_ref(),
                                    Some(reader.as_ref()),
                                    meta,
                                    poll_cancel,
                                )
                                .await;
                            bridge.abort();
                            if let Ok(out) = res
                                && out.worker_stop_unconfirmed
                            {
                                worker_stop_unconfirmed = true;
                                if let Some(ref cb) = on_unconfirmed {
                                    cb(lane);
                                }
                            }
                        }
                    }
                    BuiltinHostLane::Antigravity => {
                        if let Some(ref mut a) = ag {
                            let _active_guard = ActiveFlagGuard::enter(&db_reader_active_task);
                            let (poll_cancel, bridge) =
                                spawn_poll_cancel_bridge(cancel_rx.clone(), db_allowed_rx.clone());
                            let res = a
                                .poll_once(
                                    &engine,
                                    enumerator.as_ref(),
                                    reader.as_ref(),
                                    meta,
                                    poll_cancel,
                                )
                                .await;
                            bridge.abort();
                            if let Ok(out) = res
                                && out.worker_stop_unconfirmed
                            {
                                worker_stop_unconfirmed = true;
                                if let Some(ref cb) = on_unconfirmed {
                                    cb(lane);
                                }
                            }
                        }
                    }
                }

                tokio::select! {
                    _ = tokio::time::sleep(next_sleep) => {}
                    _ = wake_rx.notified() => {}
                    changed = epoch_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                    _ = wait_cancel(&mut cancel_rx) => break,
                }
            }

            if let Some(ref mut c) = claude {
                c.release_lock();
            }
            worker_stop_unconfirmed
        });

        ActiveLaneHandle {
            cancel_tx,
            epoch_tx,
            db_allowed_tx: Some(db_allowed_tx),
            db_reader_active: Some(db_reader_active),
            wake,
            join,
        }
    }
}

/// Unified Rust runtime assembly combining `EngineHandle` + Loopback HTTP/1 server +
/// `CollectorSupervisor` (deadline tick loop, host lanes, Codex quota, file-watch accelerator).
/// Directly reusable by headless tests and the Tauri desktop shell.
pub struct RuntimeHost {
    pub engine: Arc<EngineHandle>,
    pub server: RunningLoopbackServer,
    pub supervisor: CollectorSupervisor,
    pub startup_mode: StartupMode,
}

impl RuntimeHost {
    pub async fn start(
        engine: Arc<EngineHandle>,
        server_config: LoopbackServerConfig,
        supervisor: CollectorSupervisor,
        initial_auth: AuthorizationSnapshot,
    ) -> io::Result<Self> {
        Self::start_with_options(engine, server_config, supervisor, initial_auth, false).await
    }

    /// Starts the embedded runtime with strict anti-false-green ordering:
    /// 1. Register expected authorization sources (`AwaitingSample`) synchronously in the engine
    ///    BEFORE binding the loopback HTTP port — without spawning any collectors or subprocesses
    ///    yet — so `monitoring_ready` is immediately `false` from millisecond 0 AND a port-bind
    ///    failure can never leave behind an unconfirmed child process.
    /// 2. Bind and start the loopback HTTP/1 server.
    /// 3. Start collector lanes, Windows lane (if requested), and tick loop.
    pub async fn start_with_options(
        engine: Arc<EngineHandle>,
        server_config: LoopbackServerConfig,
        mut supervisor: CollectorSupervisor,
        initial_auth: AuthorizationSnapshot,
        enable_windows_collector: bool,
    ) -> io::Result<Self> {
        let startup_mode = supervisor.detect_startup_mode(&initial_auth);
        engine.commit_authorization(initial_auth.clone());
        if enable_windows_collector {
            engine.set_external_collector_expected("windows", true);
        }
        let server = start_loopback_server(engine.clone(), server_config).await?;
        supervisor.reconcile_authorization(initial_auth).await;
        if enable_windows_collector {
            supervisor.set_windows_collector_enabled(true).await;
        }
        Ok(Self {
            engine,
            server,
            supervisor,
            startup_mode,
        })
    }

    pub async fn shutdown(mut self) {
        self.supervisor.shutdown().await;
        self.server.shutdown().await;
    }
}

async fn wait_cancel(rx: &mut watch::Receiver<bool>) {
    while !*rx.borrow() {
        if rx.changed().await.is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use coding_lights_core::quota::QuotaConsent;

    #[test]
    fn publish_plan_monotonic_on_revocation_epoch_within_same_authorization_epoch() {
        let (epoch_tx, epoch_rx) = watch::channel((1u64, LaneConsentResetGen::default()));
        let (db_allowed_tx, db_allowed_rx) = watch::channel(true);
        let live = Mutex::new(LiveConsentHandles {
            last_published_key: (0, 0),
            lanes: BTreeMap::from([(
                BuiltinHostLane::Codex,
                LiveLaneConsentHandle {
                    epoch_tx,
                    db_allowed_tx,
                    wake: Arc::new(Notify::new()),
                },
            )]),
            windows_epoch_tx: None,
            codex_quota: None,
        });
        let newer_revoked = CollectionPlan {
            authorization_epoch: 2,
            revocation_epoch: 2,
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            expected_sources: BTreeSet::new(),
            quota_consent: QuotaConsent::default(),
            custom_connector_ids: Vec::new(),
            consent_reset_gen: BTreeMap::from([(
                BuiltinHostLane::Codex,
                LaneConsentResetGen {
                    metadata: 1,
                    data_access: 1,
                },
            )]),
            metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        };
        let older_same_auth_allowed = CollectionPlan {
            authorization_epoch: 2,
            revocation_epoch: 1,
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            expected_sources: BTreeSet::new(),
            quota_consent: QuotaConsent::default(),
            custom_connector_ids: Vec::new(),
            consent_reset_gen: BTreeMap::new(),
            metadata_revoked_lanes: BTreeSet::new(),
            data_access_revoked_lanes: BTreeSet::new(),
        };
        publish_plan_to_live_handles(&live, &newer_revoked, false);
        assert!(!*db_allowed_rx.borrow());
        assert_eq!(epoch_rx.borrow().1.data_access, 1);
        // Stale plan with SAME authorization_epoch=2 but older revocation_epoch=1 MUST be ignored!
        publish_plan_to_live_handles(&live, &older_same_auth_allowed, false);
        assert!(
            !*db_allowed_rx.borrow(),
            "stale plan within same authorization_epoch MUST NOT re-enable db_allowed_tx"
        );
        assert_eq!(
            epoch_rx.borrow().1.data_access,
            1,
            "stale plan within same authorization_epoch MUST NOT regress consent_reset_gen"
        );
    }
}
