mod breaks;
mod bundle;
mod connections;
#[cfg(any(target_os = "macos", windows))]
mod desktop_singleton;
mod embedded_runtime;
mod island_window;
#[cfg(target_os = "macos")]
mod macos_observers;
mod jump;
mod login_item;
mod runtime_config;
mod setup;
mod update_check;
use coding_lights_core::diagnostics::RedactedDiagnostics;
use coding_lights_core::projections::{
    BreakWindowView, MainWindowView, PanelWindowView, SetupWindowView,
};
use embedded_runtime::{EmbeddedRuntime, RuntimeCallbacks};
use runtime_config::fixed_private_support_dir as coding_lights_app_support_dir;
mod language;
use island_window::*;
use language::UiLanguage;
#[cfg(target_os = "macos")]
use macos_observers::*;

#[cfg(target_os = "macos")]
use tauri::RunEvent;
use tauri::{
    menu::CheckMenuItem,
    webview::Color,
    AppHandle, Emitter, Manager, Runtime, State, WebviewWindow, WebviewWindowBuilder,
};
pub(crate) use tauri::{App, LogicalSize, PhysicalPosition};

use std::{
    sync::Mutex,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const SIGNAL_LABEL: &str = "main";
const PANEL_LABEL: &str = "panel";
const BREAK_LABEL: &str = "break";
const SETUP_LABEL: &str = "setup";
const ISLAND_TOP_GAP: f64 = 0.0;
const ISLAND_SIGNAL_WIDTH: f64 = 150.0;
const ISLAND_SIGNAL_HEIGHT: f64 = 70.0;
const ISLAND_PANEL_WIDTH: f64 = 304.0;
const ISLAND_PANEL_HEIGHT: f64 = 392.0;
const ISLAND_GAP: f64 = 8.0;
const SNAP_TOP_THRESHOLD: i32 = 28;
const WINDOW_GUARD_INTERVAL: Duration = Duration::from_secs(30);
const OFFICIAL_DESKTOP_BUNDLE_ID: &str = "com.coding-lights.desktop";
const TRAY_LOGO: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Default)]
pub(crate) struct SetupTransitionLock(Mutex<()>);

impl SetupTransitionLock {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

pub fn run() {
    // Redacted panic hook prevents arbitrary paths, build user paths, titles, or
    // tokens from leaking to stderr on unexpected panics.
    std::panic::set_hook(Box::new(|info| {
        if let Some(loc) = info.location() {
            let basename = std::path::Path::new(loc.file())
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("internal");
            eprintln!("[Coding Lights] panic at {basename}:{}", loc.line());
        } else {
            eprintln!("[Coding Lights] internal panic");
        }
    }));

    let context = tauri::generate_context!();
    // Tauri creates configured webviews before the setup callback runs.
    #[cfg(any(target_os = "macos", windows))]
    let Some(singleton) = desktop_singleton::acquire(&context.config().identifier)
        .expect("cannot establish desktop instance ownership")
    else {
        return;
    };

    let builder = tauri::Builder::default().register_uri_scheme_protocol(
        "break-media",
        |ctx, request| {
            let range = request
                .headers()
                .get("range")
                .and_then(|v| v.to_str().ok());
            breaks::serve_custom_break_media(ctx.app_handle(), request.uri().path(), range)
        },
    );
    #[cfg(any(target_os = "macos", windows))]
    let builder = builder.manage(singleton);
    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(Mutex::new(IslandState::default()))
        .manage(SetupTransitionLock::default())
        .manage(connections::Confirmations::default())
        .manage(std::sync::atomic::AtomicBool::new(false))
        .setup(|app| {
            let official = is_official_app(app.handle());
            let setup_status = setup::evaluate_current_setup(official);
            let setup_ready = setup_status.state == setup::SetupState::Ready;
            let running_from_dmg = setup_status.state == setup::SetupState::RunningFromDmg;
            app.manage(Mutex::new(setup_status.clone()));
            app.manage(update_check::UpdateState::load(running_from_dmg));
            update_check::start_auto_update_checker(
                app.handle().clone(),
                setup_status.bundled_app,
                running_from_dmg,
            );
            #[cfg(target_os = "macos")]
            setup::sync_managed_native_helper_on_startup(&setup_status);
            let idle_notice = if setup_status.state == setup::SetupState::CorruptConfig {
                "config-corrupt"
            } else {
                ""
            };
            let handle_status = app.handle().clone();
            let handle_version = app.handle().clone();
            let handle_completed = app.handle().clone();
            let embedded = EmbeddedRuntime::new(
                idle_notice,
                RuntimeCallbacks {
                    on_status_changed: std::sync::Arc::new(move || {
                        let _ = handle_status.emit("backend-status-changed", ());
                    }),
                    on_snapshot_version: std::sync::Arc::new(move |version| {
                        let _ = handle_version.emit("engine-snapshot-version", &version);
                    }),
                    on_task_completed: std::sync::Arc::new(move || {
                        let _ = handle_completed.emit_to(SIGNAL_LABEL, "task-completed", ());
                    }),
                },
            );
            embedded.reconcile_setup(official, &setup_status);
            let retry_app = app.handle().clone();
            embedded.schedule_port_retry_if_occupied(move || {
                let _ = refresh_setup_state(&retry_app);
            });
            app.manage(embedded);
            #[cfg(target_os = "macos")]
            {
                sync_monitored_app_lifecycle_observer(
                    app.handle(),
                    setup_status.allows_builtin_lanes()
                        || (setup_ready && !setup_status.custom_connectors.is_empty()),
                );
                sync_system_wake_observer(app.handle(), setup_ready);
            }
            if !setup_ready {
                if let Ok(mut state) = app.state::<Mutex<IslandState>>().lock() {
                    state.hide_main();
                }
            }
            breaks::setup(app, running_from_dmg, setup_ready);
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            setup_tray(app, running_from_dmg)?;
            setup_island_windows(app);
            register_island_window_events(app);
            start_island_window_guard(app.handle().clone());
            start_island_visibility_fallback(app.handle().clone());
            if !setup_ready {
                let _ = open_setup_window_for_app(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            coding_lights_runtime,
            language::ui_language,
            get_setup_status,
            connections::get_setup_capabilities,
            connections::preview_connection,
            connections::apply_connection,
            connections::prepare_uninstall,
            login_item::get_login_item_status,
            login_item::set_login_item_enabled,
            open_setup_window,
            close_setup_window,
            start_setup_drag,
            recheck_setup_status,
            breaks::runtime_feature_config,
            breaks::choose_and_import_break_video,
            breaks::restore_bundled_break_video,
            breaks::set_break_video_muted,
            frontend_ready,
            start_island_drag,
            breaks::start_break_drag,
            breaks::break_schedule,
            breaks::save_break_schedule,
            breaks::preview_break,
            breaks::break_surface,
            breaks::bird_pointer,
            set_panel_expanded,
            breaks::complete_break_window,
            breaks::delay_break_window,
            get_main_view,
            get_panel_view,
            get_setup_view,
            get_break_view,
            get_redacted_diagnostics,
            agent_group_action,
            jump::open_session,
            update_check::get_update_status,
            update_check::set_auto_update_check,
            update_check::check_for_updates,
            update_check::open_releases_page,
            backend_status,
            exit_app,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(not(target_os = "macos"))]
            let _ = (&app, &event);
            #[cfg(target_os = "macos")]
            if let RunEvent::ExitRequested { code: None, api, .. } = &event {
                api.prevent_exit();
                exit_after_manual_request(app);
            }
            #[cfg(target_os = "macos")]
            if matches!(event, RunEvent::Exit) {
                sync_monitored_app_lifecycle_observer(app, false);
                sync_system_wake_observer(app, false);
                breaks::sync_workspace_observer(app, false);
                if let Some(rt) = app.try_state::<EmbeddedRuntime>() { rt.stop(); }
            }
            #[cfg(target_os = "macos")]
            if let RunEvent::Reopen { .. } = event {
                if setup_is_ready(app) {
                    let _ = show_main_window_for_app(app, true);
                } else {
                    let _ = open_setup_window_for_app(app);
                }
            }
        });
}

#[tauri::command]
fn coding_lights_runtime() -> &'static str {
    #[cfg(feature = "official-branding")]
    {
        "coding-lights-build-flavor:official"
    }
    #[cfg(not(feature = "official-branding"))]
    {
        "coding-lights-build-flavor:source"
    }
}

#[tauri::command]
fn start_island_drag(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, Mutex<IslandState>>,
) -> Result<(), String> {
    if window.label() != SIGNAL_LABEL {
        return Ok(());
    }

    let initial_signal_position = window
        .outer_position()
        .ok()
        .map(|position| snap_signal_position_if_near_top(&window, position));

    {
        let mut state = state.lock().map_err(|e| e.to_string())?;
        if let Some(position) = initial_signal_position {
            state.manual_signal_position = Some(position);
        }
        state.user_drag_until = Some(Instant::now() + Duration::from_secs(20));
    }

    start_user_drag_position_tracker(app);
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
async fn frontend_ready(
    app: tauri::AppHandle,
    window: WebviewWindow,
    identity: Option<breaks::BreakWindowIdentity>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || frontend_ready_for_window(app, window, identity))
        .await
        .map_err(|error| error.to_string())?
}

fn frontend_ready_for_window(
    app: tauri::AppHandle,
    window: WebviewWindow,
    identity: Option<breaks::BreakWindowIdentity>,
) -> Result<(), String> {
    if window.label() == BREAK_LABEL {
        return breaks::ready(app, window, identity);
    }
    if window.label() == SETUP_LABEL {
        let _ = window.center();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let state = app.state::<Mutex<IslandState>>();
    let ready_to_show = setup_is_ready(&app);
    let panel_expanded = {
        let mut state = state.lock().map_err(|e| e.to_string())?;
        match window.label() {
            SIGNAL_LABEL => state.signal_ready = ready_to_show && !state.manually_hidden,
            PANEL_LABEL => state.panel_ready = ready_to_show && state.panel_expanded,
            _ => {}
        }
        state.panel_expanded
    };

    arrange_island_windows(&app, panel_expanded).map_err(|e| e.to_string())?;
    sync_island_visibility(&app, &state)?;
    arrange_island_windows(&app, panel_expanded).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_panel_expanded(
    app: tauri::AppHandle,
    window: WebviewWindow,
    expanded: bool,
    state: State<'_, Mutex<IslandState>>,
) -> Result<(), String> {
    if !matches!(window.label(), SIGNAL_LABEL | PANEL_LABEL) {
        return Err("forbidden window".into());
    }
    if !expanded {
        if let Err(error) = destroy_panel_transport(&app) {
            return Err(rollback_panel_collapse(&app, &state, error));
        }
        let signal_ready = set_panel_lifecycle_state(&state, false);
        sync_island_visibility_from_values(&app, signal_ready, false, false)?;
        return arrange_island_windows(&app, false).map_err(|error| error.to_string());
    }

    let signal_ready = set_panel_lifecycle_state(&state, true);
    let expansion_result = (|| -> Result<(), String> {
        let _ = get_or_create_panel_window(&app)?;
        arrange_island_windows(&app, true).map_err(|error| error.to_string())?;
        sync_island_visibility_from_values(&app, signal_ready, true, true)?;
        arrange_island_windows(&app, true).map_err(|error| error.to_string())
    })();

    match expansion_result {
        Ok(()) => Ok(()),
        Err(error) => Err(rollback_panel_expansion(&app, &state, error)),
    }
}

#[cfg(windows)]
#[repr(C)]
struct WindowsFileTime {
    low: u32,
    high: u32,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsByHandleFileInformation {
    attributes: u32,
    creation_time: WindowsFileTime,
    last_access_time: WindowsFileTime,
    last_write_time: WindowsFileTime,
    volume_serial_number: u32,
    file_size_high: u32,
    file_size_low: u32,
    number_of_links: u32,
    file_index_high: u32,
    file_index_low: u32,
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    #[link_name = "GetFileInformationByHandle"]
    fn get_file_information_by_handle(
        file: *mut std::ffi::c_void,
        information: *mut WindowsByHandleFileInformation,
    ) -> i32;
}

fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn is_official_app<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.config().identifier == OFFICIAL_DESKTOP_BUNDLE_ID || cfg!(feature = "official-branding")
}

pub(crate) fn backend_daemon_allows_client_access<R: Runtime>(app: &AppHandle<R>) -> bool {
    if !setup_is_ready(app) {
        return false;
    }
    let Some(rt) = app.try_state::<EmbeddedRuntime>() else {
        return false;
    };
    if rt.notice() == "port-occupied" {
        return false;
    }
    rt.is_running()
}

pub(crate) fn setup_is_ready<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<Mutex<setup::SetupStatus>>()
        .and_then(|state| state.lock().ok().map(|status| status.state == setup::SetupState::Ready))
        .unwrap_or(false)
}

pub(crate) fn setup_is_bundled_app<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<Mutex<setup::SetupStatus>>()
        .and_then(|state| state.lock().ok().map(|status| status.bundled_app))
        .unwrap_or(false)
}

pub(crate) fn setup_is_running_from_dmg<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<Mutex<setup::SetupStatus>>()
        .and_then(|state| {
            state
                .lock()
                .ok()
                .map(|status| status.state == setup::SetupState::RunningFromDmg)
        })
        .unwrap_or(true)
}

fn hide_setup_window_for_app<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(SETUP_LABEL) {
        let _ = window.hide();
    }
}

fn open_setup_window_for_app<R: Runtime + 'static>(app: &AppHandle<R>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(SETUP_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == SETUP_LABEL)
        .ok_or_else(|| "setup window configuration is unavailable".to_string())?;
    let builder = WebviewWindowBuilder::from_config(app, config).map_err(|e| e.to_string())?;
    let window = match builder.build() {
        Ok(window) => window,
        Err(error) => app
            .get_webview_window(SETUP_LABEL)
            .ok_or_else(|| format!("setup window could not be created: {error}"))?,
    };
    let _ = window.set_background_color(Some(Color(8, 11, 11, 255)));
    let _ = window.center();
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

#[tauri::command]
fn start_setup_drag(window: WebviewWindow) -> Result<(), String> {
    if window.label() != SETUP_LABEL {
        return Ok(());
    }
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_setup_status(state: State<'_, Mutex<setup::SetupStatus>>) -> setup::SetupStatus {
    state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

#[tauri::command]
fn open_setup_window(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    if !matches!(window.label(), SIGNAL_LABEL | PANEL_LABEL | SETUP_LABEL) {
        return Err("forbidden window".into());
    }
    open_setup_window_for_app(&app)
}

#[tauri::command]
fn close_setup_window(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    if window.label() != SETUP_LABEL {
        return Err("forbidden window".into());
    }
    if let Some(window) = app.get_webview_window(SETUP_LABEL) {
        window
            .destroy()
            .map_err(|error| format!("setup window could not be closed: {error}"))?;
    }
    if setup_is_ready(&app) {
        let _ = show_main_window_for_app(&app, false);
    }
    Ok(())
}

// Serializes setup evaluation, observer lifecycle, supervisor stop/start,
// window visibility sync, and UI notification. Callers already holding
// `SetupTransitionLock` (e.g. Day 2 connection transactions) call `_locked`
// directly to avoid re-entering the non-reentrant mutex.
pub(crate) fn refresh_setup_state<R: Runtime + 'static>(app: &AppHandle<R>) -> setup::SetupStatus {
    let transition = app.state::<SetupTransitionLock>();
    let guard = transition.lock();
    refresh_setup_state_locked(app, &guard)
}

pub(crate) fn refresh_setup_state_locked<R: Runtime + 'static>(
    app: &AppHandle<R>,
    _transition_guard: &std::sync::MutexGuard<'_, ()>,
) -> setup::SetupStatus {
    let official = is_official_app(app);
    let next = setup::evaluate_current_setup(official);
    let next_ready = next.state == setup::SetupState::Ready;
    let previous_ready = {
        let state = app.state::<Mutex<setup::SetupStatus>>();
        let guard = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.state == setup::SetupState::Ready
    };

    // Disable host observers and cancel delayed wakes before stopping/reconfiguring
    // the backend so no stale wake trigger can cross revocation or reconfiguration.
    #[cfg(target_os = "macos")]
    jump::cancel_pending_wakes();
    if !next_ready {
        #[cfg(target_os = "macos")]
        {
            sync_monitored_app_lifecycle_observer(app, false);
            sync_system_wake_observer(app, false);
            breaks::sync_workspace_observer(app, false);
        }
    }

    if let Some(rt) = app.try_state::<EmbeddedRuntime>() {
        rt.reconcile_setup(official, &next);
        let retry_app = app.clone();
        rt.schedule_port_retry_if_occupied(move || {
            let _ = refresh_setup_state(&retry_app);
        });
    }

    {
        let state = app.state::<Mutex<setup::SetupStatus>>();
        let mut guard = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = next.clone();
    }

    if next_ready {
        #[cfg(target_os = "macos")]
        {
            sync_monitored_app_lifecycle_observer(
                app,
                next.allows_builtin_lanes() || !next.custom_connectors.is_empty(),
            );
            sync_system_wake_observer(app, true);
            breaks::sync_workspace_observer(app, true);
        }
        breaks::ensure_watcher_started(app);
    }

    if next_ready && !previous_ready {
        let _ = show_main_window_for_app(app, false);
    } else if !next_ready {
        hide_island(app);
    }
    let _ = app.emit("setup-status-changed", &next);
    next
}

#[tauri::command]
async fn recheck_setup_status(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<setup::SetupStatus, String> {
    if window.label() != SETUP_LABEL {
        return Err("forbidden window".into());
    }
    tauri::async_runtime::spawn_blocking(move || refresh_setup_state(&app))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_main_view(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Option<MainWindowView>, String> {
    if window.label() != SIGNAL_LABEL {
        return Err("forbidden window".into());
    }
    if !backend_daemon_allows_client_access(&app) {
        return Ok(None);
    }
    Ok(app
        .try_state::<EmbeddedRuntime>()
        .and_then(|rt| rt.main_window_view()))
}

#[tauri::command]
fn get_panel_view(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Option<PanelWindowView>, String> {
    if window.label() != PANEL_LABEL {
        return Err("forbidden window".into());
    }
    if !backend_daemon_allows_client_access(&app) {
        return Ok(None);
    }
    Ok(app
        .try_state::<EmbeddedRuntime>()
        .and_then(|rt| rt.panel_window_view()))
}

#[tauri::command]
fn get_setup_view(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Option<SetupWindowView>, String> {
    if window.label() != SETUP_LABEL {
        return Err("forbidden window".into());
    }
    if !backend_daemon_allows_client_access(&app) {
        return Ok(None);
    }
    Ok(app
        .try_state::<EmbeddedRuntime>()
        .and_then(|rt| rt.setup_window_view()))
}

#[tauri::command]
fn get_break_view(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Option<BreakWindowView>, String> {
    if window.label() != BREAK_LABEL {
        return Err("forbidden window".into());
    }
    if !backend_daemon_allows_client_access(&app) {
        return Ok(None);
    }
    Ok(app
        .try_state::<EmbeddedRuntime>()
        .and_then(|rt| rt.break_window_view()))
}

#[tauri::command]
fn get_redacted_diagnostics(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<RedactedDiagnostics, String> {
    if window.label() != SETUP_LABEL {
        return Err("forbidden window".into());
    }
    Ok(app
        .try_state::<EmbeddedRuntime>()
        .map(|rt| rt.redacted_diagnostics())
        .unwrap_or_else(|| {
            coding_lights_core::diagnostics::DiagnosticsRing::offline_summary(Vec::new())
        }))
}

#[tauri::command]
fn agent_group_action(
    app: tauri::AppHandle,
    window: WebviewWindow,
    agent: String,
    action: String,
) -> Result<bool, String> {
    if window.label() != PANEL_LABEL {
        return Err("forbidden window".into());
    }
    if !backend_daemon_allows_client_access(&app) {
        return Err("engine offline".into());
    }
    let Some(rt) = app.try_state::<EmbeddedRuntime>() else {
        return Err("engine unavailable".into());
    };
    match action.as_str() {
        "dismiss" => Ok(rt.dismiss_agent_group(&agent)),
        "ack_recovery" => Ok(rt.ack_agent_group_recovery(&agent)),
        _ => Err("invalid agent group action".into()),
    }
}

#[tauri::command]
fn backend_status(app: tauri::AppHandle) -> &'static str {
    if let Some(rt) = app.try_state::<EmbeddedRuntime>() {
        return rt.notice();
    }
    ""
}

fn exit_after_manual_request<R: Runtime>(app: &AppHandle<R>) {
    if app.state::<std::sync::atomic::AtomicBool>().swap(true, std::sync::atomic::Ordering::SeqCst) { return; }
    let app = app.clone();
    thread::spawn(move || {
        if let Some(rt) = app.try_state::<EmbeddedRuntime>() { rt.stop(); }
        app.exit(0);
    });
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    if !matches!(window.label(), SIGNAL_LABEL | PANEL_LABEL | SETUP_LABEL) {
        return Err("forbidden window".into());
    }
    exit_after_manual_request(&app);
    Ok(())
}

#[cfg(test)]
mod capability_schema_tests {
    #[test]
    fn generated_capability_schema_matches_declared_capability() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let declared_raw = std::fs::read_to_string(root.join("capabilities/local-window-events.json"))
            .expect("declared capability file must exist");
        let generated_raw = std::fs::read_to_string(root.join("gen/schemas/capabilities.json"))
            .expect("tauri_build::build() must regenerate gen/schemas/capabilities.json");
        let mut declared: serde_json::Value = serde_json::from_str(&declared_raw).unwrap();
        if let Some(obj) = declared.as_object_mut() {
            obj.remove("$schema");
        }
        let generated: serde_json::Value = serde_json::from_str(&generated_raw).unwrap();
        assert_eq!(
            generated,
            serde_json::json!({ "local-window-events": declared }),
            "generated capability schema must match capabilities/local-window-events.json"
        );
    }
}

#[cfg(all(test, target_os = "macos"))]
mod monitored_app_tests {
    #[test]
    fn monitored_app_bundle_ids_map_strictly_to_known_lanes() {
        use super::{foreground_nudge_on_activate, monitored_lane_for_bundle_id};
        assert_eq!(monitored_lane_for_bundle_id("com.openai.codex"), Some("codex"));
        assert_eq!(monitored_lane_for_bundle_id("com.openai.chat"), Some("codex"));
        assert_eq!(monitored_lane_for_bundle_id("com.todesktop.230313mzl4w4u92"), Some("grok-build"));
        assert_eq!(monitored_lane_for_bundle_id("com.anthropic.claudefordesktop"), Some("claude"));
        assert_eq!(monitored_lane_for_bundle_id("com.google.antigravity"), Some("antigravity"));
        assert_eq!(monitored_lane_for_bundle_id("com.apple.Safari"), None);
        assert_eq!(monitored_lane_for_bundle_id(""), None);

        assert!(foreground_nudge_on_activate("com.apple.Terminal"));
        assert!(foreground_nudge_on_activate("com.googlecode.iterm2"));
        assert!(foreground_nudge_on_activate("com.todesktop.230313mzl4w4u92"));
        assert!(!foreground_nudge_on_activate("com.apple.Safari"));
        assert!(!foreground_nudge_on_activate("com.google.antigravity"));
    }
}
