//! In-process pure-Rust runtime owner for the desktop app:
//! wraps `RuntimeHost` (`EngineHandle` + narrowed loopback HTTP/1 server for hooks, `connect`,
//! and hardware lamps ONLY — 100% rejecting all `Origin` headers + `CollectorSupervisor`) and
//! Rust-native foreground auto-read. Zero Node.js child processes, zero WebView daemon tokens,
//! zero internal HTTP polling.

use crate::bundle;
use crate::setup::{ManagedHost, SetupState, SetupStatus};
use coding_lights_collector::hosts::CollectorPaths;
use coding_lights_collector::supervisor::{
    CollectorSupervisor, RuntimeHost, SupervisorWakeHandle,
};
use coding_lights_collector::worker::{
    BoxFuture, DatabaseReaderClient, SubprocessDatabaseReader, WorkerError,
};
use coding_lights_core::diagnostics::{DiagnosticHint, DiagnosticsRing, RedactedDiagnostics};
use coding_lights_core::hosts::{sha256_hex, BuiltinHostLane};
use coding_lights_core::projections::{
    BreakWindowView, MainWindowView, PanelWindowView, SetupWindowView,
};
use coding_lights_core::quota::QuotaConsent;
use coding_lights_core::types::SnapshotVersion;
use coding_lights_engine::http_server::{LoopbackServerConfig, RunningLoopbackServer};
use coding_lights_engine::{
    AuthorizationSnapshot, CustomConnectorSpec, EngineHandle, ForegroundCandidateKind,
};
use coding_lights_os_lite::private_files::inspect_private_runtime_config;
use coding_lights_os_lite::process::NativeProcessEnumerator;
use coding_lights_os_lite::reader_protocol::{ReaderRequest, ReaderResponse};
use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{watch, Notify};

#[cfg(target_os = "macos")]
use crate::jump::ForegroundEvidence;

/// Callbacks bridging pure-Rust runtime events to Tauri window notifications.
pub(crate) struct RuntimeCallbacks {
    pub(crate) on_status_changed: Arc<dyn Fn() + Send + Sync>,
    pub(crate) on_snapshot_version: Arc<dyn Fn(SnapshotVersion) + Send + Sync>,
    /// Payloadless completion pulse for the `main` signal window (zero project names/IDs).
    pub(crate) on_task_completed: Arc<dyn Fn() + Send + Sync>,
}

/// Fail-closed placeholder when the isolated `database-reader` binary is absent on disk.
struct UnavailableDatabaseReader;

impl DatabaseReaderClient for UnavailableDatabaseReader {
    fn execute<'a>(
        &'a self,
        _scope: &'static str,
        _request: ReaderRequest,
        _timeout: Duration,
        _cancel: watch::Receiver<bool>,
    ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
        Box::pin(async { Err(WorkerError::SpawnFailed) })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ActiveRuntimeSignature {
    support_dir: PathBuf,
    runtime_config_path: PathBuf,
    port: u16,
    token_path: PathBuf,
    token_sha256: String,
    reader_bin: Option<PathBuf>,
}

struct RunningState {
    signature: ActiveRuntimeSignature,
    engine: Arc<EngineHandle>,
    server: RunningLoopbackServer,
    supervisor: Arc<tokio::sync::Mutex<CollectorSupervisor>>,
    /// Lock-free wake handle so `NSWorkspaceDidWakeNotification` is NEVER dropped during reconcile.
    wake_handle: SupervisorWakeHandle,
    bg_cancel: watch::Sender<bool>,
    bg_tasks: Vec<tokio::task::JoinHandle<()>>,
    foreground_wake: Arc<Notify>,
}

struct NoticeState {
    current: &'static str,
    unconfirmed_revocation_pending: bool,
}

pub(crate) struct EmbeddedRuntime {
    tokio_rt: tokio::runtime::Runtime,
    lifecycle: Mutex<()>,
    running: Mutex<Option<RunningState>>,
    port_retry: Arc<Mutex<Option<watch::Sender<bool>>>>,
    notice: Arc<Mutex<NoticeState>>,
    callbacks: RuntimeCallbacks,
}

impl EmbeddedRuntime {
    pub(crate) fn new(initial_notice: &'static str, callbacks: RuntimeCallbacks) -> Self {
        let tokio_rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("coding-lights-engine")
            .enable_all()
            .build()
            .expect("failed to start embedded Tokio runtime");
        Self {
            tokio_rt,
            lifecycle: Mutex::new(()),
            running: Mutex::new(None),
            port_retry: Arc::new(Mutex::new(None)),
            notice: Arc::new(Mutex::new(NoticeState {
                current: initial_notice,
                unconfirmed_revocation_pending: false,
            })),
            callbacks,
        }
    }

    pub(crate) fn notice(&self) -> &'static str {
        self.notice
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .current
    }

    /// Atomically latches process-lifetime `"revocation-unconfirmed"` inside the single notice
    /// mutex so ordinary status refreshes can never observe a stale flag/notice split.
    fn latch_revocation_unconfirmed(&self) {
        let changed = {
            let mut state = self
                .notice
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.unconfirmed_revocation_pending = true;
            let changed = state.current != "revocation-unconfirmed";
            state.current = "revocation-unconfirmed";
            changed
        };
        if changed {
            (self.callbacks.on_status_changed)();
        }
    }

    fn set_notice(&self, next: &'static str) {
        // Read latch and update notice atomically inside the SAME mutex critical
        // section so subsequent refreshes, port retries, or background callbacks can never race!
        let changed = {
            let mut state = self
                .notice
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let effective = if state.unconfirmed_revocation_pending {
                "revocation-unconfirmed"
            } else {
                next
            };
            let changed = state.current != effective;
            state.current = effective;
            changed
        };
        if changed {
            (self.callbacks.on_status_changed)();
        }
    }

    pub(crate) fn is_running(&self) -> bool {
        self.running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some()
    }

    pub(crate) fn engine(&self) -> Option<Arc<EngineHandle>> {
        self.running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .map(|r| r.engine.clone())
    }

    pub(crate) fn main_window_view(&self) -> Option<MainWindowView> {
        Some(self.engine()?.main_window_view())
    }

    pub(crate) fn panel_window_view(&self) -> Option<PanelWindowView> {
        Some(self.engine()?.panel_window_view())
    }

    pub(crate) fn setup_window_view(&self) -> Option<SetupWindowView> {
        Some(self.engine()?.setup_window_view())
    }

    pub(crate) fn break_window_view(&self) -> Option<BreakWindowView> {
        Some(self.engine()?.break_window_view())
    }

    pub(crate) fn redacted_diagnostics(&self) -> RedactedDiagnostics {
        if let Some(engine) = self.engine() {
            return engine.redacted_diagnostics();
        }
        let mut diag = DiagnosticsRing::offline_summary(Vec::new());
        if self.notice() == "config-corrupt" {
            diag.next_step = DiagnosticHint::CheckHostPermissions;
        }
        diag
    }

    pub(crate) fn wake_lane(&self, lane: BuiltinHostLane) -> bool {
        let handle = {
            let guard = self
                .running
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.as_ref().map(|state| state.wake_handle.clone())
        };
        handle.is_some_and(|w| w.wake_lane(lane))
    }

    pub(crate) fn wake_all_enabled_lanes(&self) {
        let pair = {
            let guard = self
                .running
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .as_ref()
                .map(|state| (state.wake_handle.clone(), state.foreground_wake.clone()))
        };
        if let Some((wake_handle, fg_wake)) = pair {
            wake_handle.wake_all_enabled_lanes();
            fg_wake.notify_one();
        }
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn wake_foreground_observer(&self) {
        let fg = {
            let guard = self
                .running
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.as_ref().map(|state| state.foreground_wake.clone())
        };
        if let Some(fg_wake) = fg {
            fg_wake.notify_one();
        }
    }

    pub(crate) fn dismiss_agent_group(&self, agent: &str) -> bool {
        self.engine()
            .is_some_and(|engine| engine.dismiss_agent_group(agent))
    }

    pub(crate) fn ack_agent_group_recovery(&self, agent: &str) -> bool {
        self.engine()
            .is_some_and(|engine| engine.ack_agent_group_recovery(agent))
    }

    /// Reconciles the embedded engine & collectors with the latest `SetupStatus`.
    /// - Preserves healthy running lanes & live approvals when only authorization changes or on Re-check.
    /// - Awaits full stop of revoked lanes and surfaces unconfirmed reader stops.
    /// - Rebinds automatically if the local access token file was rotated/regenerated.
    /// - Schedules a bounded retry task when `port-occupied` occurs.
    pub(crate) fn reconcile_setup(&self, official: bool, status: &SetupStatus) {
        self.cancel_port_retry();
        let support_dir = match resolve_support_dir() {
            Ok(dir) => dir,
            Err(_) => {
                let _lifecycle = self
                    .lifecycle
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let unconfirmed = self.stop_locked();
                self.set_notice(if unconfirmed {
                    "revocation-unconfirmed"
                } else {
                    "runtime-unavailable"
                });
                return;
            }
        };
        let token_path = match bundle::daemon_access_token_path() {
            Ok(p) => p,
            Err(_) => {
                let _lifecycle = self
                    .lifecycle
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let unconfirmed = self.stop_locked();
                self.set_notice(if unconfirmed {
                    "revocation-unconfirmed"
                } else {
                    "runtime-unavailable"
                });
                return;
            }
        };
        let port = bundle::daemon_port(official);
        let reader_bin = bundle::resolve_database_reader_binary(official);
        let home_dir = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| support_dir.clone());
        let default_cfg = support_dir.join(crate::runtime_config::RUNTIME_CONFIG_FILE);
        self.reconcile_setup_with_paths(
            status,
            support_dir,
            home_dir,
            token_path,
            default_cfg,
            port,
            reader_bin,
            true,
        );
    }

    /// Arms a one-shot background retry after `"port-occupied"` so releasing the occupied loopback
    /// port automatically recovers without manual app restart. Runs `retry_fn` on a dedicated
    /// OS thread outside `tokio_rt` so calling `reconcile_setup` (which uses `tokio_rt.block_on`)
    /// never panics or self-aborts.
    pub(crate) fn schedule_port_retry_if_occupied<F>(&self, retry_fn: F)
    where
        F: FnOnce() + Send + 'static,
    {
        self.schedule_port_retry_after(Duration::from_secs(3), retry_fn);
    }

    fn schedule_port_retry_after<F>(&self, delay: Duration, retry_fn: F)
    where
        F: FnOnce() + Send + 'static,
    {
        if self.notice() != "port-occupied" {
            return;
        }
        let mut slot = self
            .port_retry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_some() {
            return;
        }
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        *slot = Some(cancel_tx);
        let notice = self.notice.clone();
        let retry_slot = self.port_retry.clone();
        self.tokio_rt.spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(delay) => {
                    let should_run = {
                        let mut guard = retry_slot
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if *cancel_rx.borrow() {
                            false
                        } else {
                            *guard = None;
                            notice
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner())
                                .current
                                == "port-occupied"
                        }
                    };
                    if should_run {
                        let _ = std::thread::Builder::new()
                            .name("coding-lights-port-retry".to_owned())
                            .spawn(retry_fn);
                    }
                }
                _ = wait_cancel(&mut cancel_rx) => {}
            }
        });
    }

    fn cancel_port_retry(&self) {
        let existing = self
            .port_retry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(cancel_tx) = existing {
            let _ = cancel_tx.send(true);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn reconcile_setup_with_paths(
        &self,
        status: &SetupStatus,
        support_dir: PathBuf,
        home_dir: PathBuf,
        token_path: PathBuf,
        default_runtime_config_path: PathBuf,
        port: u16,
        reader_bin: Option<PathBuf>,
        validate_env: bool,
    ) {
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        if status.state != SetupState::Ready {
            let unconfirmed = self.stop_locked();
            let idle_notice = if unconfirmed {
                "revocation-unconfirmed"
            } else if status.state == SetupState::CorruptConfig {
                "config-corrupt"
            } else {
                ""
            };
            self.set_notice(idle_notice);
            return;
        }

        let auth = match build_authorization_snapshot(status) {
            Some(a) => a,
            None => {
                let unconfirmed = self.stop_locked();
                self.set_notice(if unconfirmed {
                    "revocation-unconfirmed"
                } else {
                    "runtime-unavailable"
                });
                return;
            }
        };

        // Always consume the validated `runtime_config_path` returned by `bundle`!
        let mut effective_token_path = token_path;
        let mut effective_config_path = default_runtime_config_path;

        #[cfg(target_os = "macos")]
        if validate_env {
            match bundle::validate_backend_env_and_paths(&support_dir) {
                Ok((tok, cfg)) => {
                    effective_token_path = tok;
                    effective_config_path = cfg;
                }
                Err(_) => {
                    let unconfirmed = self.stop_locked();
                    self.set_notice(if unconfirmed {
                        "revocation-unconfirmed"
                    } else {
                        "runtime-unavailable"
                    });
                    return;
                }
            }
            if status.bundled_app
                && !crate::runtime_config::private_support_dir_is_safe(&support_dir)
                    .unwrap_or(false)
            {
                let unconfirmed = self.stop_locked();
                self.set_notice(if unconfirmed {
                    "revocation-unconfirmed"
                } else {
                    "runtime-unavailable"
                });
                return;
            }
            if crate::runtime_config::prepare_backend_support(&support_dir).is_err() {
                let unconfirmed = self.stop_locked();
                self.set_notice(if unconfirmed {
                    "revocation-unconfirmed"
                } else {
                    "runtime-unavailable"
                });
                return;
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = validate_env;

        // Ensure/read token BEFORE signature comparison so token replacement or deletion
        // forces a clean rebind instead of silently keeping a stale in-memory token hash!
        let token = match bundle::ensure_access_token_file(&effective_token_path) {
            Ok(t) => t,
            Err(_) => {
                let unconfirmed = self.stop_locked();
                self.set_notice(if unconfirmed {
                    "revocation-unconfirmed"
                } else {
                    "runtime-unavailable"
                });
                return;
            }
        };
        let token_sha256 = sha256_hex(token.as_bytes());

        let next_sig = ActiveRuntimeSignature {
            support_dir: support_dir.clone(),
            runtime_config_path: effective_config_path.clone(),
            port,
            token_path: effective_token_path,
            token_sha256,
            reader_bin: reader_bin.clone(),
        };

        let existing_match = {
            let guard = self
                .running
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.as_ref().map(|active| {
                (
                    active.signature == next_sig,
                    active.engine.clone(),
                    active.supervisor.clone(),
                )
            })
        };

        // Fast path: infrastructure & token unchanged -> reconcile authorization IN-PLACE without
        // taking `self.running` offline! Preserves surviving lanes, heartbeats, live approvals, and IPC reads.
        if let Some((same_sig, engine, supervisor)) = existing_match {
            if same_sig {
                // Read on-disk `runtime.json` consent inside `supervisor`'s serialized
                // `disk_consent_lock` so an older disk read can NEVER commit after a newer
                // background disk revocation!
                let report = self.tokio_rt.block_on(async {
                    supervisor
                        .lock()
                        .await
                        .reconcile_authorization_with_disk_consent(auth)
                        .await
                });
                let ver = engine.snapshot().version();
                if !report.unconfirmed_stops.is_empty() {
                    // Latch process-lifetime unconfirmed stop alert atomically!
                    self.latch_revocation_unconfirmed();
                } else {
                    self.set_notice("");
                }
                (self.callbacks.on_snapshot_version)(ver);
                return;
            }
            // Infrastructure or token signature changed -> stop cleanly before relaunch.
            let _ = self.stop_locked();
        }

        let paths = CollectorPaths::new(&home_dir, &support_dir)
            .with_runtime_config_path(effective_config_path.clone());
        let auth_with_consent = attach_quota_consent(auth, &paths.runtime_config_path);

        let engine = EngineHandle::new_live();
        // Zero `allowed_origins` + `desktop_embedded: true` -> 100% rejects ANY `Origin` header,
        // rejects HTTP `via: desktop/metadata`, and strips all project/task details from `GET /projects`!
        let server_cfg = LoopbackServerConfig::new(port, token).with_desktop_embedded(true);

        let reader: Arc<dyn DatabaseReaderClient> = match reader_bin {
            Some(ref bin) => Arc::new(SubprocessDatabaseReader::new(bin)),
            None => Arc::new(UnavailableDatabaseReader),
        };
        let enumerator = Arc::new(NativeProcessEnumerator);
        let notice_slot = self.notice.clone();
        let status_cb = self.callbacks.on_status_changed.clone();
        let supervisor = CollectorSupervisor::new(engine.clone(), paths, enumerator, reader)
            .with_on_worker_stop_unconfirmed(Arc::new(move |_| {
                let changed = {
                    let mut state = notice_slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    state.unconfirmed_revocation_pending = true;
                    let changed = state.current != "revocation-unconfirmed";
                    state.current = "revocation-unconfirmed";
                    changed
                };
                if changed {
                    status_cb();
                }
            }));

        let host_res = self.tokio_rt.block_on(async {
            RuntimeHost::start_with_options(
                engine.clone(),
                server_cfg,
                supervisor,
                auth_with_consent,
                cfg!(windows),
            )
            .await
        });

        let host = match host_res {
            Ok(h) => h,
            Err(err) => {
                let code = if err.kind() == ErrorKind::AddrInUse {
                    "port-occupied"
                } else {
                    "runtime-unavailable"
                };
                self.set_notice(code);
                return;
            }
        };

        let wake_handle = host.supervisor.wake_handle();
        let (bg_cancel, bg_cancel_rx) = watch::channel(false);
        let foreground_wake = Arc::new(Notify::new());
        let mut bg_tasks = Vec::new();

        // Background task 1: forward engine snapshot version + payloadless task-completed pulses to Tauri.
        {
            let mut ver_rx = host.engine.subscribe_version();
            let mut comp_rx = host.engine.subscribe_task_completed();
            let mut cancel_rx = bg_cancel_rx.clone();
            let on_ver = self.callbacks.on_snapshot_version.clone();
            let on_comp = self.callbacks.on_task_completed.clone();
            let fg_wake = foreground_wake.clone();
            bg_tasks.push(self.tokio_rt.spawn(async move {
                loop {
                    tokio::select! {
                        changed = ver_rx.changed() => {
                            if changed.is_err() {
                                break;
                            }
                            let ver = ver_rx.borrow_and_update().clone();
                            on_ver(ver);
                            fg_wake.notify_one();
                        }
                        changed = comp_rx.changed() => {
                            if changed.is_err() {
                                break;
                            }
                            let seq = *comp_rx.borrow_and_update();
                            if seq > 0 {
                                on_comp();
                            }
                        }
                        _ = wait_cancel(&mut cancel_rx) => break,
                    }
                }
            }));
        }

        // Background task 2: Rust-native foreground auto-read observer (macOS).
        // Snapshots exact `ForegroundCandidate` identities BEFORE native observation and verifies
        // the exact same `(project_id, task_id, generation, completion_id)` inside the engine lock
        // AFTER observation. Zero CPU when no candidates exist!
        #[cfg(target_os = "macos")]
        {
            let engine_fg = host.engine.clone();
            let wake_fg = foreground_wake.clone();
            let mut cancel_rx = bg_cancel_rx;
            bg_tasks.push(self.tokio_rt.spawn(async move {
                loop {
                    if *cancel_rx.borrow() {
                        break;
                    }
                    let candidates = engine_fg.foreground_candidates();
                    if candidates.is_empty() {
                        tokio::select! {
                            _ = wake_fg.notified() => continue,
                            _ = wait_cancel(&mut cancel_rx) => break,
                        }
                    }
                    let mut has_terminal = false;
                    let mut chat_tabs = Vec::new();
                    for cand in &candidates {
                        match &cand.kind {
                            ForegroundCandidateKind::Terminal { .. } => has_terminal = true,
                            ForegroundCandidateKind::ChatTab { conversation_id } => {
                                chat_tabs.push(conversation_id.clone());
                            }
                        }
                    }
                    let obs = tokio::task::spawn_blocking(move || {
                        crate::jump::observe_foreground_targets(has_terminal, chat_tabs)
                    })
                    .await
                    .ok()
                    .flatten();
                    if let Some(ev) = obs {
                        match ev {
                            ForegroundEvidence::Terminal { tty } => {
                                engine_fg.acknowledge_foreground_view(&candidates, "terminal", &tty);
                            }
                            ForegroundEvidence::ChatTab { id } => {
                                engine_fg.acknowledge_foreground_view(&candidates, "chat_tab", &id);
                            }
                        }
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                        _ = wake_fg.notified() => {
                            tokio::time::sleep(Duration::from_millis(350)).await;
                        }
                        _ = wait_cancel(&mut cancel_rx) => break,
                    }
                }
            }));
        }

        let initial_ver = host.engine.snapshot().version();
        *self
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(RunningState {
            signature: next_sig,
            engine: host.engine,
            server: host.server,
            supervisor: Arc::new(tokio::sync::Mutex::new(host.supervisor)),
            wake_handle,
            bg_cancel,
            bg_tasks,
            foreground_wake,
        });
        self.set_notice("");
        (self.callbacks.on_snapshot_version)(initial_ver);
        (self.callbacks.on_status_changed)();
    }

    pub(crate) fn stop(&self) -> bool {
        self.cancel_port_retry();
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.stop_locked()
    }

    fn stop_locked(&self) -> bool {
        let existing = self
            .running
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(state) = existing {
            if self.shutdown_state(state) {
                self.latch_revocation_unconfirmed();
                return true;
            }
        }
        self.notice
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .unconfirmed_revocation_pending
    }

    fn shutdown_state(&self, state: RunningState) -> bool {
        let _ = state.bg_cancel.send(true);
        state.foreground_wake.notify_one();
        self.tokio_rt.block_on(async {
            for handle in state.bg_tasks {
                let _ = handle.await;
            }
            let unconfirmed = state.supervisor.lock().await.shutdown_report().await;
            state.server.shutdown().await;
            !unconfirmed.is_empty()
        })
    }
}

impl Drop for EmbeddedRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}

pub(crate) fn managed_host_to_lane(host: ManagedHost) -> BuiltinHostLane {
    match host {
        ManagedHost::Claude => BuiltinHostLane::Claude,
        ManagedHost::Codex => BuiltinHostLane::Codex,
        ManagedHost::Antigravity => BuiltinHostLane::Antigravity,
        ManagedHost::GrokBuild => BuiltinHostLane::GrokBuild,
    }
}

fn build_authorization_snapshot(status: &SetupStatus) -> Option<AuthorizationSnapshot> {
    if status.state != SetupState::Ready {
        return None;
    }
    #[cfg(target_os = "macos")]
    let enabled_lanes: BTreeSet<BuiltinHostLane> = match status.host_access_policy()? {
        crate::setup::HostAccessPolicy::AllLanes => BuiltinHostLane::ALL.into_iter().collect(),
        crate::setup::HostAccessPolicy::Restricted(hosts) => {
            hosts.into_iter().map(managed_host_to_lane).collect()
        }
    };
    #[cfg(not(target_os = "macos"))]
    let enabled_lanes: BTreeSet<BuiltinHostLane> = status
        .enabled_hosts
        .iter()
        .copied()
        .map(managed_host_to_lane)
        .collect();

    let custom_connectors: Vec<CustomConnectorSpec> = status
        .custom_connectors
        .iter()
        .map(|c| CustomConnectorSpec {
            id: c.id.clone(),
            display_name: c.name.clone(),
        })
        .collect();

    Some(AuthorizationSnapshot {
        enabled_lanes,
        custom_connectors,
        quota_consent: QuotaConsent::default(),
        metadata_revoked_lanes: BTreeSet::new(),
        data_access_revoked_lanes: BTreeSet::new(),
        antigravity_attention_expected: false,
    })
}

fn attach_quota_consent(
    mut auth: AuthorizationSnapshot,
    runtime_config_path: &std::path::Path,
) -> AuthorizationSnapshot {
    let obs = inspect_private_runtime_config(runtime_config_path);
    coding_lights_engine::apply_runtime_config_consent(&mut auth, &obs);
    auth
}

fn resolve_support_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        bundle::windows_support_dir(std::env::var_os("LOCALAPPDATA"), std::env::var_os("APPDATA"))
    }
    #[cfg(not(windows))]
    {
        crate::coding_lights_app_support_dir()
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
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn empty_callbacks() -> RuntimeCallbacks {
        RuntimeCallbacks {
            on_status_changed: Arc::new(|| {}),
            on_snapshot_version: Arc::new(|_| {}),
            on_task_completed: Arc::new(|| {}),
        }
    }

    #[test]
    fn offline_runtime_returns_redacted_diagnostics_and_rejects_wakes() {
        let rt = EmbeddedRuntime::new("config-corrupt", empty_callbacks());
        assert!(!rt.is_running());
        assert_eq!(rt.notice(), "config-corrupt");
        assert!(!rt.wake_lane(BuiltinHostLane::Codex));
        assert!(rt.main_window_view().is_none());
        assert!(rt.panel_window_view().is_none());
        assert!(rt.setup_window_view().is_none());
        assert!(rt.break_window_view().is_none());
        let diag = rt.redacted_diagnostics();
        assert!(!diag.engine_available);
        assert_eq!(diag.next_step, DiagnosticHint::CheckHostPermissions);
        rt.stop();
    }

    #[test]
    fn reconcile_to_not_ready_stops_cleanly_and_sets_corrupt_notice() {
        let rt = EmbeddedRuntime::new("", empty_callbacks());
        let corrupt = SetupStatus {
            state: SetupState::CorruptConfig,
            enabled_hosts: Vec::new(),
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: Some("bad config".into()),
        };
        rt.reconcile_setup(false, &corrupt);
        assert!(!rt.is_running());
        assert_eq!(rt.notice(), "config-corrupt");
        rt.stop();
    }

    #[test]
    fn embedded_runtime_enforces_narrow_http_payloadless_completion_and_in_place_revocation() {
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("cl-emb-rt-{}-{nanos}", std::process::id()));
        let support = root.join("support");
        std::fs::create_dir_all(&support).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&support, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let token_path = support.join("daemon-access-token");
        let cfg_path = support.join("runtime.json");

        let probe = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);

        let versions = Arc::new(Mutex::new(Vec::<SnapshotVersion>::new()));
        let versions_cb = versions.clone();
        let completed_pulses = Arc::new(AtomicUsize::new(0));
        let completed_cb = completed_pulses.clone();
        let rt = EmbeddedRuntime::new(
            "",
            RuntimeCallbacks {
                on_status_changed: Arc::new(|| {}),
                on_snapshot_version: Arc::new(move |v| {
                    versions_cb.lock().unwrap().push(v);
                }),
                on_task_completed: Arc::new(move || {
                    completed_cb.fetch_add(1, Ordering::SeqCst);
                }),
            },
        );

        let ready_both = SetupStatus {
            state: SetupState::Ready,
            enabled_hosts: vec![ManagedHost::Claude, ManagedHost::Codex],
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: None,
        };
        rt.reconcile_setup_with_paths(
            &ready_both,
            support.clone(),
            root.clone(),
            token_path.clone(),
            cfg_path.clone(),
            port,
            None,
            false,
        );
        assert!(rt.is_running());
        assert_eq!(rt.notice(), "");
        let token = bundle::read_daemon_access_token_file(&token_path).unwrap();

        let send_http = |req: String| -> String {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.write_all(req.as_bytes()).unwrap();
            let mut raw = String::new();
            s.read_to_string(&mut raw).unwrap();
            raw
        };

        // 1. ANY `Origin` header (even `tauri://localhost`) MUST be rejected with 403!
        let raw_origin = send_http(format!(
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: tauri://localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        ));
        assert!(raw_origin.starts_with("HTTP/1.1 403 "), "Origin must be rejected: {raw_origin}");

        // 2. HTTP `via: "desktop"` read_receipt MUST be rejected with 403 in embedded mode!
        let desktop_ev = serde_json::to_string(&serde_json::json!({
            "kind": "read_receipt",
            "op": "viewed",
            "via": "desktop",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-emb",
            "task_id": "claude-emb-1",
            "surface": "desktop"
        }))
        .unwrap();
        let raw_desktop_ev = send_http(format!(
            "POST /event HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{desktop_ev}",
            desktop_ev.len()
        ));
        assert!(
            raw_desktop_ev.starts_with("HTTP/1.1 403 "),
            "HTTP via=desktop must be rejected in embedded mode: {raw_desktop_ev}"
        );

        // 3. No-Origin hook POST /event (begin + reply) succeeds and fires payloadless pulse!
        for op in ["begin", "reply"] {
            let body = serde_json::to_string(&serde_json::json!({
                "kind": "turn",
                "op": op,
                "via": "hook",
                "agent": "claude-code",
                "platform": "macos",
                "project_id": "proj-emb",
                "task_id": "claude-emb-1",
                "workspace": { "project_name": "secret-project-name", "cwd": "/tmp/secret-path" },
                "session": { "surface": "desktop" }
            }))
            .unwrap();
            let raw_hook = send_http(format!(
                "POST /event HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            ));
            assert!(raw_hook.starts_with("HTTP/1.1 200 "), "hook POST /event ({op}) failed: {raw_hook}");
        }

        // Wait briefly for the async completion pulse task to observe `comp_rx`.
        for _ in 0..40 {
            if completed_pulses.load(Ordering::SeqCst) > 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            completed_pulses.load(Ordering::SeqCst) >= 1,
            "payloadless task-completed pulse must fire on reply completion"
        );

        // 4. GET /projects in embedded mode MUST NOT leak paths, project names, task IDs, or jump handles!
        let raw_projects = send_http(format!(
            "GET /projects HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        ));
        assert!(raw_projects.starts_with("HTTP/1.1 200 "));
        assert!(!raw_projects.contains("secret-path"), "HTTP /projects leaked cwd: {raw_projects}");
        assert!(!raw_projects.contains("secret-project-name"), "HTTP /projects leaked name: {raw_projects}");
        assert!(!raw_projects.contains("claude-emb-1"), "HTTP /projects leaked task_id: {raw_projects}");
        assert!(!raw_projects.contains("opaque_jump_handle"), "HTTP /projects leaked handle: {raw_projects}");

        // 5. Least-privilege check: `main`, `setup`, and `break` views MUST NOT contain raw paths/task IDs/names!
        let main_json = serde_json::to_string(&rt.main_window_view().unwrap()).unwrap();
        let setup_json = serde_json::to_string(&rt.setup_window_view().unwrap()).unwrap();
        let break_json = serde_json::to_string(&rt.break_window_view().unwrap()).unwrap();
        for view_json in [&main_json, &setup_json, &break_json] {
            assert!(!view_json.contains("secret-path"), "leaked cwd: {view_json}");
            assert!(!view_json.contains("claude-emb-1"), "leaked task_id: {view_json}");
            assert!(!view_json.contains("secret-project-name"), "leaked project name: {view_json}");
        }
        let panel_view = rt.panel_window_view().unwrap();
        assert!(panel_view
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == "claude-emb-1"));

        // 6. In-place revocation of Codex keeps Claude alive without restarting server or losing Claude task!
        let ready_claude_only = SetupStatus {
            state: SetupState::Ready,
            enabled_hosts: vec![ManagedHost::Claude],
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: None,
        };
        let epoch_before = rt.panel_window_view().unwrap().version.engine_epoch;
        rt.reconcile_setup_with_paths(
            &ready_claude_only,
            support.clone(),
            root.clone(),
            token_path.clone(),
            cfg_path.clone(),
            port,
            None,
            false,
        );
        let after_panel = rt.panel_window_view().unwrap();
        assert_eq!(
            after_panel.version.engine_epoch, epoch_before,
            "in-place host revocation must preserve running engine epoch"
        );
        assert!(after_panel
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == "claude-emb-1"));

        // 7. Transition to NeedsSetup stops server cleanly.
        let needs_setup = SetupStatus {
            state: SetupState::NeedsSetup,
            enabled_hosts: Vec::new(),
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: None,
        };
        rt.reconcile_setup_with_paths(
            &needs_setup,
            support,
            root.clone(),
            token_path,
            cfg_path,
            port,
            None,
            false,
        );
        assert!(!rt.is_running());
        assert!(!versions.lock().unwrap().is_empty());
        rt.stop();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn port_occupied_auto_recovers_via_retry_without_panicking() {
        let root = std::env::temp_dir().join(format!(
            "coding-lights-port-retry-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let support = root.join("support");
        std::fs::create_dir_all(&support).unwrap();
        let token_path = support.join("daemon-access-token");
        let cfg_path = support.join("runtime-config.json");

        let blocker = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = blocker.local_addr().unwrap().port();

        let rt = Arc::new(EmbeddedRuntime::new(
            "",
            RuntimeCallbacks {
                on_status_changed: Arc::new(|| {}),
                on_snapshot_version: Arc::new(|_| {}),
                on_task_completed: Arc::new(|| {}),
            },
        ));
        let ready = SetupStatus {
            state: SetupState::Ready,
            enabled_hosts: vec![ManagedHost::Claude],
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: None,
        };

        rt.reconcile_setup_with_paths(
            &ready,
            support.clone(),
            root.clone(),
            token_path.clone(),
            cfg_path.clone(),
            port,
            None,
            false,
        );
        assert_eq!(rt.notice(), "port-occupied");
        assert!(!rt.is_running());

        // Release occupied port and arm retry -> must recover cleanly outside tokio_rt!
        drop(blocker);
        let rt_retry = rt.clone();
        let ready_retry = ready.clone();
        let support_retry = support.clone();
        let root_retry = root.clone();
        let token_retry = token_path.clone();
        let cfg_retry = cfg_path.clone();
        rt.schedule_port_retry_after(Duration::from_millis(40), move || {
            rt_retry.reconcile_setup_with_paths(
                &ready_retry,
                support_retry,
                root_retry,
                token_retry,
                cfg_retry,
                port,
                None,
                false,
            );
        });

        for _ in 0..150 {
            if rt.is_running() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(rt.is_running(), "embedded runtime must auto-recover after port release");
        assert_eq!(rt.notice(), "");
        rt.stop();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn prepare_uninstall_stop_preserves_unconfirmed_revocation_notice_across_setup_refresh() {
        let root = std::env::temp_dir().join(format!(
            "coding-lights-unconfirmed-stop-{}",
            std::process::id()
        ));
        let support = root.join("support");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&support).unwrap();
        let rt = EmbeddedRuntime::new(
            "",
            RuntimeCallbacks {
                on_status_changed: Arc::new(|| {}),
                on_snapshot_version: Arc::new(|_| {}),
                on_task_completed: Arc::new(|| {}),
            },
        );
        // Simulate unconfirmed stop recorded during `PrepareUninstall` before `refresh_setup_state_locked`.
        rt.latch_revocation_unconfirmed();
        assert!(rt.stop(), "stop() must report pending unconfirmed revocation");

        let needs_setup = SetupStatus {
            state: SetupState::NeedsSetup,
            enabled_hosts: Vec::new(),
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: None,
        };
        rt.reconcile_setup_with_paths(
            &needs_setup,
            support.clone(),
            root.clone(),
            support.join("daemon-access-token"),
            support.join("runtime.json"),
            0,
            None,
            false,
        );
        assert_eq!(
            rt.notice(),
            "revocation-unconfirmed",
            "NeedsSetup refresh after PrepareUninstall stop MUST preserve revocation-unconfirmed"
        );

        // Neither a subsequent `port-occupied` bind error nor an ordinary Ready refresh
        // may overwrite a latched `revocation-unconfirmed` notice!
        let blocker = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let occupied_port = blocker.local_addr().unwrap().port();
        let ready = SetupStatus {
            state: SetupState::Ready,
            enabled_hosts: vec![ManagedHost::GrokBuild],
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: None,
        };
        rt.reconcile_setup_with_paths(
            &ready,
            support.clone(),
            root.clone(),
            support.join("daemon-access-token"),
            support.join("runtime.json"),
            occupied_port,
            None,
            false,
        );
        assert_eq!(
            rt.notice(),
            "revocation-unconfirmed",
            "port-occupied bind failure MUST NOT overwrite latched revocation-unconfirmed"
        );
        drop(blocker);
        rt.reconcile_setup_with_paths(
            &ready,
            support.clone(),
            root.clone(),
            support.join("daemon-access-token"),
            support.join("runtime.json"),
            0,
            None,
            false,
        );
        assert_eq!(
            rt.notice(),
            "revocation-unconfirmed",
            "subsequent Ready start MUST NOT clear latched revocation-unconfirmed"
        );
        rt.reconcile_setup_with_paths(
            &ready,
            support.clone(),
            root.clone(),
            support.join("daemon-access-token"),
            support.join("runtime.json"),
            0,
            None,
            false,
        );
        assert_eq!(
            rt.notice(),
            "revocation-unconfirmed",
            "ordinary in-place Re-check MUST NOT clear latched revocation-unconfirmed"
        );
        rt.stop();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn attach_quota_consent_maps_all_four_hosts_metadata_and_data_access_consents_fail_closed() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cl-consent-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let cfg_path = dir.join("runtime.json");
        let all_lanes = BTreeSet::from([
            BuiltinHostLane::Claude,
            BuiltinHostLane::Codex,
            BuiltinHostLane::GrokBuild,
            BuiltinHostLane::Antigravity,
        ]);
        let base = || AuthorizationSnapshot {
            enabled_lanes: all_lanes.clone(),
            ..Default::default()
        };

        // 1. Absent runtime.json -> fail closed (all 4 metadata revoked; Codex & Antigravity DB access revoked).
        let absent = attach_quota_consent(base(), &cfg_path);
        assert_eq!(absent.metadata_revoked_lanes, all_lanes);
        assert_eq!(
            absent.data_access_revoked_lanes,
            BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Antigravity])
        );

        // 2. Corrupt runtime.json -> fail closed identically.
        std::fs::write(&cfg_path, "{broken").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let corrupt = attach_quota_consent(base(), &cfg_path);
        assert_eq!(corrupt.metadata_revoked_lanes, all_lanes);
        assert_eq!(
            corrupt.data_access_revoked_lanes,
            BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Antigravity])
        );

        // 3. Codex sessionAccessEnabled=true + metadata=false, Antigravity hookAccessEnabled=false + metadata=true,
        //    Claude metadata=true, GrokBuild metadata=false -> exact separation between title & DB consent!
        std::fs::write(
            &cfg_path,
            r#"{
                "schemaVersion": 1,
                "claude": { "conversationMetadataAccessEnabled": true },
                "codex": { "sessionAccessEnabled": true, "conversationMetadataAccessEnabled": false },
                "grokBuild": { "conversationMetadataAccessEnabled": false },
                "antigravity": { "hookAccessEnabled": false, "conversationMetadataAccessEnabled": true }
            }"#,
        )
        .unwrap();
        let mixed = attach_quota_consent(base(), &cfg_path);
        assert_eq!(
            mixed.metadata_revoked_lanes,
            BTreeSet::from([
                BuiltinHostLane::Codex,
                BuiltinHostLane::GrokBuild,
                BuiltinHostLane::Antigravity,
            ]),
            "Antigravity metadata requires BOTH hookAccessEnabled && conversationMetadataAccessEnabled"
        );
        assert_eq!(
            mixed.data_access_revoked_lanes,
            BTreeSet::from([BuiltinHostLane::Antigravity]),
            "Codex sessionAccessEnabled=true keeps DB access while revoking only titles"
        );

        // 4. All enabled -> both revoked sets empty.
        std::fs::write(
            &cfg_path,
            r#"{
                "schemaVersion": 1,
                "claude": { "conversationMetadataAccessEnabled": true },
                "codex": { "sessionAccessEnabled": true, "conversationMetadataAccessEnabled": true },
                "grokBuild": { "conversationMetadataAccessEnabled": true },
                "antigravity": { "hookAccessEnabled": true, "conversationMetadataAccessEnabled": true }
            }"#,
        )
        .unwrap();
        let all_on = attach_quota_consent(base(), &cfg_path);
        assert!(all_on.metadata_revoked_lanes.is_empty());
        assert!(all_on.data_access_revoked_lanes.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
