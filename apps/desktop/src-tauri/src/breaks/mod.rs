//! Automatic reminders and explicit previews share a window, not the island's state.
use super::*;
use coding_lights_core::types::ActivitySummary;
use runtime_config::{
    import_break_video, load_runtime_config, private_media_scope_dir, use_bundled_break_video,
    probe_custom_media_capability, CustomMediaCapability, RuntimeFeatureConfig,
};
use tauri_plugin_dialog::DialogExt;
mod bird_stage;
mod break_scheduler;
mod break_queue;
use break_queue::*;

mod delivery;
mod window;
use delivery::*;
use window::*;
pub(super) use window::hide_break_window_for_app;

const BREAK_WIDTH: f64 = 720.0;
const BREAK_HEIGHT: f64 = 420.0;
use bird_stage::{HEIGHT as BIRD_HEIGHT, WIDTH as BIRD_WIDTH};
const BREAK_TRIGGER_MAX_BYTES: u64 = 16 * 1024;
const BREAK_TRIGGER_MAX_DELAY_MS: u64 = 240 * 60 * 1000;
const BREAK_TRIGGER_DELIVERY_WINDOW_MS: u64 = 2 * 60 * 1000;
const BREAK_TRIGGER_POLL_INTERVAL: Duration = Duration::from_secs(5);
const BREAK_TRIGGER_FUTURE_RECHECK_MAX: Duration = Duration::from_secs(30);
const BREAK_DELIVERY_RETRY_INTERVAL: Duration = Duration::from_secs(5);
const BREAK_DELIVERY_MAX_ATTEMPTS: u8 = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BreakLifecyclePhase {
    Idle,
    Bootstrapping,
    Visible,
    Retiring,
    Orphaned,
}

#[derive(Debug, Default)]
// One operation mutex serializes trigger IO with delivery lifecycle changes.
// Callers then acquire IslandState before BreakDeliveryState when both are
// needed, and never reacquire this mutex from an operation-scoped helper.
struct BreakTriggerIoState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BreakDeliverySourceClass {
    Scheduled,
    Snoozed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BreakDeliveryErrorClass {
    Busy,
    Display,
    StartEvent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BreakWindowIdentity {
    expected_generation: u64,
    window_incarnation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum BreakMode { Relax, Dance, Auto }

impl BreakMode {
    fn from_trigger(value: &serde_json::Value) -> Option<Self> {
        match value.get("mode") {
            None => Some(Self::Relax),
            Some(value) => match value.as_str()? {
                "relax" => Some(Self::Relax), "dance" => Some(Self::Dance),
                "auto" => Some(Self::Auto), _ => None,
            },
        }
    }
}

fn authorized_break_display_mode(mode: BreakMode, enabled: bool, local_minutes: Option<u16>) -> BreakMode {
    if enabled && (mode == BreakMode::Dance || mode == BreakMode::Auto
        && local_minutes.is_some_and(|minute| (1200..1440).contains(&minute))) {
        BreakMode::Dance
    } else { BreakMode::Relax }
}

fn local_minutes_since_midnight() -> Option<u16> {
    Some(break_scheduler::LocalClock::at(current_time_ms())?.minute)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ActiveBreakDelivery {
    slot_minute: Option<u16>,
    deadline_ms: u64,
    mode: BreakMode,
    source_class: BreakDeliverySourceClass,
    attempt_count: u8,
    generation: Option<u64>,
    last_error_class: Option<BreakDeliveryErrorClass>,
    expired: bool,
}

#[derive(Debug, Default)]
struct BreakDeliveryState {
    active: Option<ActiveBreakDelivery>,
}

impl ActiveBreakDelivery {
    fn from_trigger(value: &serde_json::Value) -> Option<Self> {
        let source = value.get("source")?.as_str()?;
        let (source_class, deliver_at_ms) = match source {
            "ui-autostart" => (
                BreakDeliverySourceClass::Scheduled,
                value.get("createdAtMs")?.as_u64()?,
            ),
            "ui-delay" => (
                BreakDeliverySourceClass::Snoozed,
                value.get("deferUntilMs")?.as_u64()?,
            ),
            _ => return None,
        };
        Some(Self {
            slot_minute: value["slotMinute"].as_u64().and_then(|v| v.try_into().ok()),
            deadline_ms: deliver_at_ms.checked_add(trigger_delivery_window(value))?,
            mode: BreakMode::from_trigger(value)?,
            source_class,
            attempt_count: 0,
            generation: None,
            last_error_class: None,
            expired: false,
        })
    }

    fn still_scheduled(self, plan: &break_scheduler::Timetable) -> bool {
        if !plan.allows(self.mode) { return false; }
        let Some(slot) = self.slot_minute else { return true };
        match self.mode {
            BreakMode::Relax => plan.schedule.eye_minutes.contains(&slot),
            BreakMode::Dance => plan.schedule.dance_minutes.contains(&slot),
            BreakMode::Auto => false,
        }
    }

    fn can_attempt(self, now_ms: u64) -> bool {
        !self.expired
            && now_ms <= self.deadline_ms
            && self.attempt_count < BREAK_DELIVERY_MAX_ATTEMPTS
    }
}

fn mark_break_delivery_expired_if_matches(
    active: &mut Option<ActiveBreakDelivery>,
    expected: ActiveBreakDelivery,
) -> Option<ActiveBreakDelivery> {
    if *active != Some(expected) {
        return None;
    }
    let delivery = active.as_mut()?;
    delivery.expired = true;
    Some(*delivery)
}

fn clear_break_delivery_if_matches(
    active: &mut Option<ActiveBreakDelivery>,
    expected: ActiveBreakDelivery,
) -> bool {
    if *active != Some(expected) {
        return false;
    }
    *active = None;
    true
}

fn clear_break_delivery_for_generation(
    active: &mut Option<ActiveBreakDelivery>,
    generation: u64,
) -> bool {
    if !active.is_some_and(|delivery| delivery.generation == Some(generation)) {
        return false;
    }
    *active = None;
    true
}

fn break_window_identity_matches(
    current_generation: u64,
    current_incarnation: u64,
    expected: BreakWindowIdentity,
) -> bool {
    current_generation == expected.expected_generation
        && current_incarnation == expected.window_incarnation
}

fn break_window_initialization_script(identity: BreakWindowIdentity) -> Result<String, String> {
    let identity_json = serde_json::to_string(&identity).map_err(|error| error.to_string())?;
    Ok(format!(
        "Object.defineProperty(window, '__CODING_LIGHTS_BREAK_IDENTITY__', {{ value: Object.freeze({identity_json}), writable: false, configurable: false }});"
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BreakDisplayOutcome {
    Busy,
    AwaitingFrontend { generation: u64 },
    Delivered { generation: u64 },
}

#[derive(Debug)]
struct BreakWindowState {
    break_mode: BreakMode,
    break_generation: u64,
    break_window_incarnation: u64,
    break_phase: BreakLifecyclePhase,
    #[cfg(target_os = "macos")]
    break_previous_frontmost_pid: Option<i32>,
    #[cfg(target_os = "macos")]
    break_return_focus_on_destroy: bool,
    break_frontend_ready: bool,
    break_start_attempted: bool,
    break_start_delivered: bool,
}

#[cfg(target_os = "macos")]
impl BreakWindowState {
    fn break_focus_target(&self, generation: u64, frontmost: Option<i32>, panel_expanded: bool) -> Option<i32> {
        let own_pid = std::process::id() as i32;
        if self.break_generation != generation || !self.break_return_focus_on_destroy
            || panel_expanded || frontmost != Some(own_pid)
        {
            return None;
        }
        self.break_previous_frontmost_pid.filter(|pid| *pid > 0 && *pid != own_pid)
    }

    fn clear_break_focus_target(&mut self, generation: u64) {
        if self.break_generation == generation {
            self.break_previous_frontmost_pid = None;
            self.break_return_focus_on_destroy = false;
        }
    }
}

impl Default for BreakWindowState {
    fn default() -> Self {
        Self {
            break_mode: BreakMode::Relax,
            break_generation: 0,
            // Seed a process-local WebView incarnation independently from the
            // reminder generation; each activation advances it monotonically.
            break_window_incarnation: current_time_ms(),
            break_phase: BreakLifecyclePhase::Idle,
            #[cfg(target_os = "macos")]
            break_previous_frontmost_pid: None,
            #[cfg(target_os = "macos")]
            break_return_focus_on_destroy: false,
            break_frontend_ready: false,
            break_start_attempted: false,
            break_start_delivered: false,
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn sync_workspace_observer<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    sync_break_frontmost_observer(app, enabled);
}

struct BreakWatcherStarted(std::sync::atomic::AtomicBool);

pub(super) fn ensure_watcher_started<R: Runtime + 'static>(app: &AppHandle<R>) {
    if crate::setup_is_running_from_dmg(app) || !crate::setup_is_ready(app) {
        return;
    }
    let Some(started) = app.try_state::<BreakWatcherStarted>() else {
        return;
    };
    if !started.0.swap(true, std::sync::atomic::Ordering::SeqCst) {
        start_break_trigger_watcher(app.clone());
    }
}

pub(super) fn setup(app: &App, running_from_dmg: bool, setup_ready: bool) {
    app.manage(Mutex::new(BreakWindowState::default()));
    app.manage(Mutex::new(BreakTriggerIoState));
    app.manage(Mutex::new(BreakDeliveryState::default()));
    app.manage(Mutex::new(CustomMediaCapability::CustomMediaUnavailable));
    app.manage(BreakWatcherStarted(std::sync::atomic::AtomicBool::new(false)));
    if running_from_dmg {
        app.manage(Mutex::new(break_scheduler::Timetable {
            schedule: runtime_config::BreakSchedule::default(),
            changed_at: 0,
        }));
        if let Some(window) = app.get_webview_window(BREAK_LABEL) {
            enforce_break_window(&window);
            let _ = window.hide();
        }
        return;
    }
    #[cfg(target_os = "macos")]
    sync_break_frontmost_observer(app.handle(), setup_ready);
    #[cfg(not(target_os = "macos"))]
    let _ = setup_ready;
    authorize_custom_media(app.handle());
    app.manage(Mutex::new(break_scheduler::Timetable {
        schedule: load_runtime_config().schedule, changed_at: 0,
    }));
    if let Some(window) = app.get_webview_window(BREAK_LABEL) {
        enforce_break_window(&window);
        let _ = window.hide();
    }
    if setup_ready {
        ensure_watcher_started(app.handle());
    }
}

pub(super) const SUPPORTED: bool = break_scheduler::SUPPORTED;

pub(super) fn dance_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    timetable(app).schedule.dance_enabled
}

pub(super) fn toggle_dance<R: Runtime>(app: &AppHandle<R>, item: &CheckMenuItem<R>) {
    if crate::setup_is_running_from_dmg(app) {
        let _ = item.set_checked(false);
        return;
    }
    let app = app.clone();
    let item = item.clone();
    let checked = item.is_checked().ok();
    let _ = item.set_enabled(false);
    drop(tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<Mutex<BreakTriggerIoState>>();
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(checked) = checked {
            let _ = runtime_config::set_break_preference(runtime_config::BreakPreference::DanceEnabled(checked));
        }
        install_timetable(&app, load_runtime_config().schedule);
        let _ = item.set_enabled(true);
    }));
}

pub(super) fn request<R: Runtime>(app: &AppHandle<R>, dance: bool) {
    if crate::setup_is_running_from_dmg(app) {
        return;
    }
    let app = app.clone();
    let mode = if dance { BreakMode::Dance } else { BreakMode::Relax };
    drop(dispatch_break_operation(move || {
        show_break_window_with_operation(&app, mode).map(|_| ())
    }));
}

fn guard_break_window<R: Runtime + 'static>(app: &AppHandle<R>) {
    let trigger_io = app.state::<Mutex<BreakTriggerIoState>>();
    let _delivery_operation_guard = match trigger_io.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let (generation, phase) = break_lifecycle_snapshot(app);
    if let Some(window) = app.get_webview_window(BREAK_LABEL) {
        match phase {
            BreakLifecyclePhase::Bootstrapping => {
                // The page may still be hidden while its one WebView is
                // registering the ready handshake.
            }
            BreakLifecyclePhase::Visible => {
                if window_is_visible(&window) || raise_break_window(&window).is_ok() {
                    apply_break_window_level(&window);
                } else if transition_break_lifecycle(
                    app,
                    generation,
                    BreakLifecyclePhase::Visible,
                    BreakLifecyclePhase::Retiring,
                ) {
                    let _ = retire_break_window_for_generation(app, generation);
                }
            }
            BreakLifecyclePhase::Retiring => {
                // A close/delay transaction owns this generation.
            }
            BreakLifecyclePhase::Orphaned => {
                let _ = window.hide();
                if transition_break_lifecycle(
                    app,
                    generation,
                    BreakLifecyclePhase::Orphaned,
                    BreakLifecyclePhase::Retiring,
                ) && retire_orphan_break_window_for_generation(app, generation).is_ok()
                {
                    clear_expired_active_break_delivery_for_generation(app, generation);
                }
            }
            BreakLifecyclePhase::Idle => {
                if transition_break_lifecycle(
                    app,
                    generation,
                    BreakLifecyclePhase::Idle,
                    BreakLifecyclePhase::Retiring,
                ) && retire_orphan_break_window_for_generation(app, generation).is_ok()
                {
                    clear_expired_active_break_delivery_for_generation(app, generation);
                }
            }
        }
    } else if phase != BreakLifecyclePhase::Idle {
        // A system close can remove the WebView without the player's completion event.
        if transition_break_lifecycle(app, generation, phase, BreakLifecyclePhase::Idle) {
            clear_expired_active_break_delivery_for_generation(app, generation);
        }
    }
}

fn start_break_trigger_watcher<R: Runtime + 'static>(app: AppHandle<R>) {
    let started = current_time_ms();
    let mut schedule = break_scheduler::Scheduler::default();
    if let Some(clock) = break_scheduler::LocalClock::at(started) {
        schedule.observe(started, clock, &timetable(&app));
    }
    thread::spawn(move || {
        let Ok(dir) = coding_lights_app_support_dir() else { return };
        let mut slots = [break_slot_path(&dir, BreakMode::Dance), break_slot_path(&dir, BreakMode::Relax)]
            .map(|path| (path, TriggerReader::default()));
        let mut next_poll_delay = BREAK_TRIGGER_POLL_INTERVAL;
        let mut last_guard = Instant::now();
        loop {
            thread::sleep(next_poll_delay);
            next_poll_delay = BREAK_TRIGGER_POLL_INTERVAL;
            if app.state::<std::sync::atomic::AtomicBool>().load(std::sync::atomic::Ordering::SeqCst) { break; }
            if crate::setup_is_running_from_dmg(&app) || !crate::setup_is_ready(&app) {
                continue;
            }
            if last_guard.elapsed() >= WINDOW_GUARD_INTERVAL {
                guard_break_window(&app);
                last_guard = Instant::now();
            }
            let now = current_time_ms();
            let original = timetable(&app);
            if let Some(clock) = break_scheduler::LocalClock::at(now) {
                schedule.observe(now, clock, &original);
            }
            let activity = if schedule.has_pending() {
                in_process_activity_summary(&app)
            } else { None };
            let trigger_io = app.state::<Mutex<BreakTriggerIoState>>();
            let _trigger_io_guard = trigger_io.lock().unwrap_or_else(|p| p.into_inner());
            // Refresh wall clock after the unlocked loopback probe so a snooze written
            // concurrently during the probe never appears in the future and gets dropped.
            let now = current_time_ms();
            // The panel may have saved new times during the activity probe.
            let plan = timetable(&app);
            if plan.schedule != original.schedule { continue; }
            if schedule.has_pending() {
                let state = app.state::<Mutex<BreakWindowState>>();
                let showing = state.lock().ok().and_then(|state|
                    (state.break_phase != BreakLifecyclePhase::Idle).then_some(state.break_mode));
                if let Some(mode) = showing { schedule.already_showing(mode); }
                schedule.publish(&dir, now, showing == Some(BreakMode::Dance), || activity);
            }
            let mut idle = active_break_delivery(&app).is_none() && break_lifecycle_snapshot(&app).1 == BreakLifecyclePhase::Idle;
            for (path, reader) in &mut slots {
                if let Some(delivery) = reader.poll(path, now, started, idle, &mut next_poll_delay) {
                    if !delivery.still_scheduled(&plan) { continue; }
                    if delivery.mode == BreakMode::Dance {
                        if !load_runtime_config().dance_enabled { continue; }
                        schedule.dance_admitted(now);
                    }
                    install_active_break_delivery(&app, delivery);
                    idle = false;
                }
            }
            drop(_trigger_io_guard);
            let Some(claim) = active_break_delivery(&app) else { continue };
            let activity = if claim.generation.is_none() && claim.can_attempt(now) {
                in_process_activity_summary(&app)
            } else { None };
            let _operation = trigger_io.lock().unwrap_or_else(|p| p.into_inner());
            if active_break_delivery(&app) == Some(claim)
                && advance_active_break_delivery(&app, current_time_ms(), activity) {
                next_poll_delay = BREAK_DELIVERY_RETRY_INTERVAL;
            }
        }
    });
}

fn in_process_activity_summary<R: Runtime>(app: &AppHandle<R>) -> Option<ActivitySummary> {
    if !crate::backend_daemon_allows_client_access(app) {
        return None;
    }
    let view = app
        .try_state::<crate::embedded_runtime::EmbeddedRuntime>()?
        .break_window_view()?;
    Some(ActivitySummary {
        has_pending_attention: view.has_pending_attention,
        all_green_running: view.all_green_running,
        has_active_tool: view.has_active_tool,
    })
}

fn authorize_custom_media(app: &tauri::AppHandle) -> CustomMediaCapability {
    let managed = app.state::<Mutex<CustomMediaCapability>>();
    let Ok(mut capability) = managed.lock() else {
        return CustomMediaCapability::CustomMediaUnavailable;
    };
    *capability = probe_custom_media_capability(|| {
        private_media_scope_dir().and_then(|media_dir| {
            app.asset_protocol_scope()
                .allow_directory(media_dir, false)
                .map_err(|_| "custom media capability is unavailable".to_string())
        })
    });
    *capability
}

#[tauri::command]
pub(crate) fn runtime_feature_config(
    app: tauri::AppHandle,
    window: WebviewWindow,
    retry_custom_media: Option<bool>,
) -> Result<RuntimeFeatureConfig, String> {
    if window.label() != BREAK_LABEL {
        return Err("invalid break window".into());
    }
    let capability = if retry_custom_media == Some(true) {
        authorize_custom_media(&app)
    } else {
        let managed = app.state::<Mutex<CustomMediaCapability>>();
        let current = managed.lock().map(|capability| *capability)
            .unwrap_or(CustomMediaCapability::CustomMediaUnavailable);
        current
    };
    Ok(load_runtime_config()
        .with_custom_media_capability(capability)
        .into_break_ipc_view())
}

/// Serves the verified managed custom eye-break video through the opaque `break-media://`
/// protocol (supporting HTTP `Range` requests) so `BreakWindow` never learns local file paths.
pub(crate) fn serve_custom_break_media<R: Runtime>(
    app: &AppHandle<R>,
    uri_path: &str,
    range_header: Option<&str>,
) -> tauri::http::Response<Vec<u8>> {
    let not_found = || {
        tauri::http::Response::builder()
            .status(404)
            .body(Vec::new())
            .expect("valid 404 response")
    };
    if uri_path != "/custom" {
        return not_found();
    }
    let cap_ok = app
        .try_state::<Mutex<CustomMediaCapability>>()
        .and_then(|s| s.lock().ok().map(|c| *c == CustomMediaCapability::Available))
        .unwrap_or(false);
    if !cap_ok {
        return not_found();
    }
    let cfg = load_runtime_config();
    let Some(path_str) = cfg.break_video_path else {
        return not_found();
    };
    let path = std::path::PathBuf::from(&path_str);
    let Ok(media_dir) = private_media_scope_dir() else {
        return not_found();
    };
    let Ok(canonical_dir) = std::fs::canonicalize(&media_dir) else {
        return not_found();
    };
    let Ok(canonical_file) = std::fs::canonicalize(&path) else {
        return not_found();
    };
    if !canonical_file.starts_with(&canonical_dir) || !canonical_file.is_file() {
        return not_found();
    }
    let content_type = match canonical_file
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    };
    let Ok(mut file) = std::fs::File::open(&canonical_file) else {
        return not_found();
    };
    let Ok(total_len) = file.metadata().map(|m| m.len()) else {
        return not_found();
    };
    if total_len == 0 {
        return not_found();
    }
    if let Some(range) = range_header.and_then(|h| h.strip_prefix("bytes=")) {
        let mut parts = range.splitn(2, '-');
        if let (Some(start_s), Some(end_s)) = (parts.next(), parts.next()) {
            if let Ok(start) = start_s.parse::<u64>() {
                if start < total_len {
                    let requested_end = if end_s.is_empty() {
                        total_len - 1
                    } else {
                        end_s.parse::<u64>().unwrap_or(total_len - 1).min(total_len - 1)
                    };
                    // Bound each range chunk to 4 MiB for smooth streaming without huge memory spikes.
                    let end = requested_end
                        .min(start.saturating_add(4 * 1024 * 1024 - 1))
                        .min(total_len - 1);
                    if end >= start {
                        let len = (end - start + 1) as usize;
                        let mut buf = vec![0u8; len];
                        if std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(start)).is_ok()
                            && std::io::Read::read_exact(&mut file, &mut buf).is_ok()
                        {
                            return tauri::http::Response::builder()
                                .status(206)
                                .header("Content-Type", content_type)
                                .header("Accept-Ranges", "bytes")
                                .header("Content-Range", format!("bytes {start}-{end}/{total_len}"))
                                .header("Content-Length", len.to_string())
                                .body(buf)
                                .expect("valid 206 response");
                        }
                    }
                }
            }
        }
    }
    let Ok(bytes) = std::fs::read(&canonical_file) else {
        return not_found();
    };
    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", content_type)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", bytes.len().to_string())
        .body(bytes)
        .expect("valid 200 response")
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BreakVideoActionResult {
    outcome: String,
}

#[tauri::command]
pub(crate) async fn choose_and_import_break_video(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<BreakVideoActionResult, String> {
    if window.label() != BREAK_LABEL {
        return Err("invalid break window".into());
    }
    if crate::setup_is_running_from_dmg(&app) {
        return Err("请先将应用移入「应用程序」文件夹后再修改设置".to_string());
    }
    if authorize_custom_media(&app) != CustomMediaCapability::Available {
        return Err("自定义视频权限不可用；内置眼操仍可使用，请检查权限后重试".to_string());
    }
    let chinese = app.state::<Mutex<UiLanguage>>().lock().unwrap_or_else(|p| p.into_inner()).chinese;
    let selected = app
        .dialog()
        .file()
        .set_title(if chinese { "选择眼睛放松视频" } else { "Choose an eye break video" })
        .add_filter(if chinese { "视频" } else { "Video" }, &["mov", "mp4", "m4v", "webm"])
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(BreakVideoActionResult {
            outcome: "cancelled".to_string(),
        });
    };
    let source = selected
        .into_path()
        .map_err(|_| "所选视频不是可读取的本地文件".to_string())?;
    tauri::async_runtime::spawn_blocking(move || import_break_video(&source))
        .await
        .map_err(|_| "视频导入任务意外停止，请重试".to_string())??;
    Ok(BreakVideoActionResult {
        outcome: "selected".to_string(),
    })
}

#[tauri::command]
pub(crate) async fn set_break_video_muted(app: AppHandle, window: WebviewWindow, identity: BreakWindowIdentity, muted: bool) -> Result<(), String> {
    if window.label() != BREAK_LABEL { return Err("invalid break window".into()); }
    if crate::setup_is_running_from_dmg(&app) {
        return Err("Cannot save break preferences while running from a disk image".into());
    }
    dispatch_break_operation(move || {
        let lock = app.state::<Mutex<BreakTriggerIoState>>();
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        ensure_current_break_window_identity(&app, identity)?;
        runtime_config::set_break_preference(runtime_config::BreakPreference::VideoMuted(muted))
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn restore_bundled_break_video(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<BreakVideoActionResult, String> {
    if window.label() != BREAK_LABEL {
        return Err("invalid break window".into());
    }
    if crate::setup_is_running_from_dmg(&app) {
        return Err("请先将应用移入「应用程序」文件夹后再修改设置".to_string());
    }
    tauri::async_runtime::spawn_blocking(use_bundled_break_video)
        .await
        .map_err(|_| "恢复内置眼操的任务意外停止，请重试".to_string())??;
    Ok(BreakVideoActionResult {
        outcome: "bundled".to_string(),
    })
}

fn timetable<R: Runtime>(app: &AppHandle<R>) -> break_scheduler::Timetable {
    app.state::<Mutex<break_scheduler::Timetable>>().lock().unwrap_or_else(|p| p.into_inner()).clone()
}

fn install_timetable<R: Runtime>(app: &AppHandle<R>, next: runtime_config::BreakSchedule) {
    app.state::<Mutex<break_scheduler::Timetable>>().lock()
        .unwrap_or_else(|p| p.into_inner()).update(next.clone(), current_time_ms());
    let enabled = next.dance_enabled;
    let _ = app.emit_to(PANEL_LABEL, "break-schedule-changed", next);
    let _ = app.state::<CheckMenuItem<R>>().set_checked(enabled);
}

#[tauri::command]
pub(crate) fn break_schedule(app: AppHandle, window: WebviewWindow) -> Result<Option<runtime_config::BreakSchedule>, String> {
    if window.label() != PANEL_LABEL { return Err("invalid panel".into()); }
    Ok(break_scheduler::SUPPORTED.then(|| timetable(&app).schedule))
}

#[tauri::command]
pub(crate) async fn save_break_schedule(app: AppHandle, window: WebviewWindow, schedule: runtime_config::BreakSchedule,
                             previous: runtime_config::BreakSchedule) -> Result<(), String> {
    if window.label() != PANEL_LABEL || !break_scheduler::SUPPORTED { return Err("invalid panel".into()); }
    if crate::setup_is_running_from_dmg(&app) {
        return Err("请先将应用移入「应用程序」文件夹后再修改设置".into());
    }
    dispatch_break_operation(move || {
        let lock = app.state::<Mutex<BreakTriggerIoState>>();
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        if timetable(&app).schedule != previous { return Err("时间有更新，请重试".into()); }
        runtime_config::set_break_preference(runtime_config::BreakPreference::Schedule(&schedule))?;
        install_timetable(&app, schedule);
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn preview_break(app: AppHandle, window: WebviewWindow, dance: bool) -> Result<(), String> {
    if window.label() != PANEL_LABEL { return Err("invalid panel".into()); }
    dispatch_break_operation(move || {
        let mode = if dance { BreakMode::Dance } else { BreakMode::Relax };
        let result = show_break_window_with_operation(&app, mode)?;
        if matches!(result, BreakDisplayOutcome::Busy) { return Err("空格已经在桌面上了".into()); }
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

// Only this reminder can change its own surface. Never expose a global pointer
// position to script or leave the full player in click-through mode.
#[tauri::command]
pub(crate) fn break_surface(app: AppHandle, window: WebviewWindow, identity: BreakWindowIdentity,
                 bird: bool, returning: bool) -> Result<Option<bird_stage::Layout>, String> {
    if window.label() != BREAK_LABEL { return Err("invalid break window".into()); }
    ensure_current_break_window_identity(&app, identity)?;
    position_break_window(&app, &window, bird, returning)
}

#[tauri::command]
pub(crate) fn bird_pointer(app: AppHandle, window: WebviewWindow, identity: BreakWindowIdentity,
                ignore: Option<bool>) -> Result<Option<(f64,f64)>, String> {
    if window.label() != BREAK_LABEL { return Err("invalid break window".into()); }
    ensure_current_break_window_identity(&app, identity)?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    if (f64::from(size.width)/scale - BIRD_WIDTH).abs() > 1.0 { return Ok(None); }
    if let Some(pass) = ignore { window.set_ignore_cursor_events(pass).map_err(|e| e.to_string())?; }
    let p = window.cursor_position().map_err(|e| e.to_string())?;
    let origin = window.inner_position().map_err(|e| e.to_string())?;
    let (x, y) = ((p.x-f64::from(origin.x))/scale, (p.y-f64::from(origin.y))/scale);
    Ok(((0.0..BIRD_WIDTH).contains(&x) && (0.0..BIRD_HEIGHT).contains(&y)).then_some((x,y)))
}

#[tauri::command]
pub(crate) fn start_break_drag(window: WebviewWindow) -> Result<(), String> {
    if window.label() != BREAK_LABEL {
        return Ok(());
    }

    window.start_dragging().map_err(|e| e.to_string())
}

// Never wait for the delivery operation mutex on the native event thread:
// the thread currently holding it may itself be waiting for a main-thread
// window getter. Keep the complete operation (including its identity check)
// on the blocking pool; both IPC and tray entry points use this boundary.
fn dispatch_break_operation<F, T>(
    operation: F,
) -> tauri::async_runtime::JoinHandle<Result<T, String>>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
}

pub(super) fn ready(
    app: tauri::AppHandle,
    window: WebviewWindow,
    identity: Option<BreakWindowIdentity>,
) -> Result<(), String> {
    let identity = identity
        .ok_or_else(|| "break WebView readiness identity is missing".to_string())?;
    let trigger_io = app.state::<Mutex<BreakTriggerIoState>>();
    let _delivery_operation_guard = match trigger_io.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    ensure_current_break_window_identity(&app, identity)?;
    let (generation, phase) = mark_break_frontend_ready(&app);
    match phase {
        BreakLifecyclePhase::Bootstrapping | BreakLifecyclePhase::Visible => {
            match maybe_emit_break_start(&app, generation) {
                Ok(()) => Ok(()),
                Err(error) => Err(rollback_break_activation(&app, &window, generation, error)),
            }
        }
        BreakLifecyclePhase::Retiring => Ok(()),
        BreakLifecyclePhase::Orphaned => {
            if !transition_break_lifecycle(
                &app,
                generation,
                BreakLifecyclePhase::Orphaned,
                BreakLifecyclePhase::Retiring,
            ) {
                return Ok(());
            }
            match retire_orphan_break_window_for_generation(&app, generation) {
                Ok(()) => {
                    clear_expired_active_break_delivery_for_generation(&app, generation);
                    Err(
                        "orphan break WebView completed a stale ready handshake and was retired"
                            .to_string(),
                    )
                }
                Err(error) => Err(error),
            }
        }
        BreakLifecyclePhase::Idle => {
            if !transition_break_lifecycle(
                &app,
                generation,
                BreakLifecyclePhase::Idle,
                BreakLifecyclePhase::Retiring,
            ) {
                return Ok(());
            }
            match retire_orphan_break_window_for_generation(&app, generation) {
                Ok(()) => {
                    clear_expired_active_break_delivery_for_generation(&app, generation);
                    Err(
                        "break WebView bootstrap completed without an active reminder"
                            .to_string(),
                    )
                }
                Err(error) => Err(error),
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn complete_break_window(
    app: tauri::AppHandle,
    identity: BreakWindowIdentity,
) -> Result<(), String> {
    dispatch_break_operation(move || complete_break_window_for_app(&app, identity))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn delay_break_window(
    app: tauri::AppHandle,
    identity: BreakWindowIdentity,
    minutes: u64,
) -> Result<(), String> {
    dispatch_break_operation(move || delay_break_window_for_app(app, identity, minutes))
        .await
        .map_err(|error| error.to_string())?
}

fn delay_break_window_for_app(
    app: tauri::AppHandle,
    identity: BreakWindowIdentity,
    minutes: u64,
) -> Result<(), String> {
    if crate::setup_is_running_from_dmg(&app) {
        return Err("Cannot delay break reminders while running from a disk image".into());
    }
    let trigger_io = app.state::<Mutex<BreakTriggerIoState>>();
    let _trigger_io_guard = match trigger_io.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    ensure_current_break_window_identity(&app, identity)?;
    let mode = app.state::<Mutex<BreakWindowState>>().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).break_mode;
    if !timetable(&app).allows(mode) { return Err("该项定时提醒已关闭".into()); }
    if mode == BreakMode::Dance && !load_runtime_config().dance_enabled {
        return Err("运动提醒已关闭，无法延后".into());
    }
    let generation = begin_break_retirement(&app)
        .ok_or_else(|| "no active break reminder can be delayed".to_string())?;
    let delay_minutes = minutes.clamp(1, 240);
    let now_ms = current_time_ms();
    let defer_until_ms = now_ms + delay_minutes * 60 * 1000;

    let trigger_result = write_delayed_break_trigger(now_ms, defer_until_ms, mode);
    let committed = match trigger_result {
        Ok(trigger) => trigger,
        Err(error) => {
            let _ = restore_visible_break_lifecycle(&app, generation);
            return Err(error);
        }
    };
    // Cancel only a delivery already bound to this exact visible generation.
    // An unbound or newer claimed delivery must survive this snooze transaction.
    clear_active_break_delivery_for_generation(&app, generation);

    if let Err(hide_error) = retire_break_window_for_generation(&app, generation) {
        let rollback = committed.rollback().err().unwrap_or_else(|| "已撤回本次延后".into());
        return Err(format!("{hide_error}; {rollback}"));
    }
    Ok(())
}

#[cfg(test)]
mod desktop_lifecycle_tests;
