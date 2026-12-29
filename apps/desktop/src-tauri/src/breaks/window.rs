use super::*;

pub(super) fn enforce_break_window<R: Runtime + 'static>(window: &WebviewWindow<R>) {
    let _ = window.set_always_on_top(true);
    let _ = window.set_visible_on_all_workspaces(true);
    let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
    let _ = window.set_shadow(false);

    apply_break_window_level(window);
}

#[cfg(target_os = "macos")]
pub(super) fn apply_break_window_level<R: Runtime + 'static>(window: &WebviewWindow<R>) {
    let scheduler = window.clone();
    let window_for_main_thread = window.clone();
    let _ = scheduler.run_on_main_thread(move || {
        apply_break_window_level_on_main_thread(&window_for_main_thread);
    });
}

#[cfg(target_os = "macos")]
pub(super) fn apply_break_window_level_on_main_thread<R: Runtime>(window: &WebviewWindow<R>) {
    use objc2_app_kit::{NSModalPanelWindowLevel, NSWindow, NSWindowCollectionBehavior};

    if let Ok(ns_window_ptr) = window.ns_window() {
        if ns_window_ptr.is_null() {
            return;
        }

        unsafe {
            let ns_window = &*(ns_window_ptr.cast::<NSWindow>());
            ns_window.setLevel(NSModalPanelWindowLevel);
            ns_window.setHidesOnDeactivate(false);
            ns_window.setCanHide(false);
            ns_window.setOpaque(false);
            ns_window.setHasShadow(false);

            let mut behavior = ns_window.collectionBehavior();
            behavior |= NSWindowCollectionBehavior::CanJoinAllSpaces;
            behavior |= NSWindowCollectionBehavior::FullScreenAuxiliary;
            behavior |= NSWindowCollectionBehavior::Stationary;
            behavior |= NSWindowCollectionBehavior::IgnoresCycle;
            ns_window.setCollectionBehavior(behavior);
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn apply_break_window_level<R: Runtime + 'static>(_window: &WebviewWindow<R>) {}

#[cfg(target_os = "macos")]
pub(super) fn raise_break_window<R: Runtime + 'static>(window: &WebviewWindow<R>) -> Result<(), String> {
    let target = window.clone();
    on_break_main_thread(window.app_handle(), move || raise_break_window_on_main_thread(&target))?
}

#[cfg(target_os = "macos")]
pub(super) fn raise_break_window_on_main_thread<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    use objc2_app_kit::NSWindow;
    let ptr = window.ns_window().map_err(|error| error.to_string())?;
    let native = unsafe { ptr.cast::<NSWindow>().as_ref() }.ok_or("break window unavailable")?;
    native.orderFrontRegardless();
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub(super) fn raise_break_window<R: Runtime + 'static>(window: &WebviewWindow<R>) -> Result<(), String> {
    window.show().map_err(|error| error.to_string())
}

pub(super) fn position_break_window<R: Runtime + 'static>(
    app: &AppHandle<R>, window: &WebviewWindow<R>, bird: bool, returning: bool,
) -> Result<Option<bird_stage::Layout>, String> {
    window.set_ignore_cursor_events(bird).map_err(|e| e.to_string())?;
    let signal = app.get_webview_window(SIGNAL_LABEL);
    let monitor = signal.as_ref().and_then(|s| s.current_monitor().ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        let size = if bird { (BIRD_WIDTH, BIRD_HEIGHT) } else { (BREAK_WIDTH, BREAK_HEIGHT) };
        window.set_size(LogicalSize::new(size.0, size.1)).map_err(|e| e.to_string())?;
        window.center().map_err(|e| e.to_string())?;
        return Ok(None);
    };
    let scale = monitor.scale_factor();
    let work = monitor.work_area();
    let (w, h) = (f64::from(work.size.width) / scale, f64::from(work.size.height) / scale);
    let relative = |p: PhysicalPosition<i32>| (
        f64::from(p.x - work.position.x) / scale, f64::from(p.y - work.position.y) / scale,
    );
    let (rect, layout) = if bird {
        let origin = signal.as_ref().and_then(|s| s.inner_position().ok()).map(relative);
        let visible = origin.is_some() && signal.as_ref().is_some_and(|s| s.is_visible().unwrap_or(false));
        let panel = app.state::<Mutex<IslandState>>().lock().ok()
            .and_then(|state| state.panel_expanded.then_some(state.panel_side));
        let previous = if returning {
            window.inner_position().ok().zip(window.inner_size().ok()).map(|(p, size)| {
                let (x, y) = relative(p);
                bird_stage::Rect { x, y, width: f64::from(size.width) / scale,
                    height: f64::from(size.height) / scale }
            })
        } else { None };
        let (rect, home) = bird_stage::arrange((w, h), origin.unwrap_or_default(), visible, panel, previous);
        (rect, Some(home))
    } else {
        (bird_stage::Rect {
            x: ((w - BREAK_WIDTH) / 2.0).max(0.0), y: ((h - BREAK_HEIGHT) / 2.0).max(0.0),
            width: BREAK_WIDTH, height: BREAK_HEIGHT,
        }, None)
    };
    let position = PhysicalPosition::new(
        work.position.x + (rect.x * scale).round() as i32,
        work.position.y + (rect.y * scale).round() as i32,
    );
    set_window_position_if_changed(window, position).map_err(|e| e.to_string())?;
    window.set_size(tauri::PhysicalSize::new(
        (rect.width * scale).round() as u32, (rect.height * scale).round() as u32,
    )).map_err(|e| e.to_string())?;
    Ok(layout)
}

pub(super) fn get_or_create_break_window<R: Runtime + 'static>(
    app: &AppHandle<R>,
    identity: BreakWindowIdentity,
) -> Result<WebviewWindow<R>, String> {
    if app.get_webview_window(BREAK_LABEL).is_some() {
        return Err("the previous break WebView is still retiring".to_string());
    }

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == BREAK_LABEL)
        .ok_or_else(|| "break window configuration is unavailable".to_string())?;
    let initialization_script = break_window_initialization_script(identity)?;
    WebviewWindowBuilder::from_config(app, config)
        .map_err(|error| error.to_string())?
        .focused(false)
        .initialization_script(initialization_script)
        .build()
        .map_err(|error| format!("break window could not be created: {error}"))
}

pub(super) fn break_lifecycle_snapshot<R: Runtime + 'static>(
    app: &AppHandle<R>,
) -> (u64, BreakLifecyclePhase) {
    let state = app.state::<Mutex<BreakWindowState>>();
    let state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    (state.break_generation, state.break_phase)
}

pub(super) fn begin_break_activation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    mode: BreakMode,
) -> Result<Option<BreakWindowIdentity>, String> {
    let handle = app.clone();
    let begin = move || {
        let state = handle.state::<Mutex<BreakWindowState>>();
        let mut state = match state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        if state.break_phase != BreakLifecyclePhase::Idle {
            return None;
        }
        #[cfg(target_os = "macos")]
        {
            state.break_previous_frontmost_pid = frontmost_pid().filter(|pid| *pid != std::process::id() as i32);
            state.break_return_focus_on_destroy = true;
        }
        state.break_mode = mode;
        state.break_generation = state.break_generation.wrapping_add(1).max(1);
        state.break_window_incarnation = state.break_window_incarnation.wrapping_add(1).max(1);
        state.break_phase = BreakLifecyclePhase::Bootstrapping;
        state.break_frontend_ready = false;
        state.break_start_attempted = false;
        state.break_start_delivered = false;
        Some(BreakWindowIdentity {
            expected_generation: state.break_generation,
            window_incarnation: state.break_window_incarnation,
        })
    };
    #[cfg(target_os = "macos")]
    let identity = on_break_main_thread(app, begin)?;
    #[cfg(not(target_os = "macos"))]
    let identity = begin();
    Ok(identity)
}

pub(super) fn ensure_current_break_window_identity<R: Runtime + 'static>(
    app: &AppHandle<R>,
    expected: BreakWindowIdentity,
) -> Result<(), String> {
    let state = app.state::<Mutex<BreakWindowState>>();
    let state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if break_window_identity_matches(
        state.break_generation,
        state.break_window_incarnation,
        expected,
    ) {
        Ok(())
    } else {
        Err("stale break WebView command rejected".to_string())
    }
}

pub(super) fn mark_break_frontend_ready<R: Runtime + 'static>(
    app: &AppHandle<R>,
) -> (u64, BreakLifecyclePhase) {
    let state = app.state::<Mutex<BreakWindowState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if matches!(
        state.break_phase,
        BreakLifecyclePhase::Bootstrapping
            | BreakLifecyclePhase::Visible
            | BreakLifecyclePhase::Retiring
    ) {
        state.break_frontend_ready = true;
    }
    (state.break_generation, state.break_phase)
}

pub(super) fn transition_break_lifecycle<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
    expected: BreakLifecyclePhase,
    next: BreakLifecyclePhase,
) -> bool {
    let state = app.state::<Mutex<BreakWindowState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if state.break_generation != generation || state.break_phase != expected {
        return false;
    }
    state.break_phase = next;
    if matches!(
        next,
        BreakLifecyclePhase::Idle | BreakLifecyclePhase::Orphaned
    ) {
        state.break_frontend_ready = false;
        state.break_start_attempted = false;
        state.break_start_delivered = false;
    }
    true
}

pub(super) fn mark_break_visible<R: Runtime + 'static>(app: &AppHandle<R>, generation: u64) -> bool {
    transition_break_lifecycle(
        app,
        generation,
        BreakLifecyclePhase::Bootstrapping,
        BreakLifecyclePhase::Visible,
    )
}

pub(super) fn maybe_emit_break_start<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) -> Result<(), String> {
    let should_emit = {
        let state = app.state::<Mutex<BreakWindowState>>();
        let mut state = match state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        if state.break_generation != generation
            || state.break_phase != BreakLifecyclePhase::Visible
            || !state.break_frontend_ready
            || state.break_start_attempted
        {
            false
        } else {
            if active_break_delivery_expired_for_generation(
                app,
                generation,
                current_time_ms(),
            ) {
                return Err(
                    "break reminder delivery window expired before frontend acknowledgement"
                        .to_string(),
                );
            }
            state.break_start_attempted = true;
            true
        }
    };
    if !should_emit {
        return Ok(());
    }
    let mode = {
        let state = app.state::<Mutex<BreakWindowState>>();
        let state = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.break_mode
    };
    if let Err(error) = app.emit_to(BREAK_LABEL, "coding-lights-break-start", serde_json::json!({"mode": mode})) {
        return Err(error.to_string());
    }
    {
        let state = app.state::<Mutex<BreakWindowState>>();
        let mut state = match state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        if state.break_generation == generation
            && matches!(
                state.break_phase,
                BreakLifecyclePhase::Bootstrapping
                    | BreakLifecyclePhase::Visible
                    | BreakLifecyclePhase::Retiring
            )
        {
            state.break_start_delivered = true;
        }
    }
    acknowledge_active_break_delivery(app, generation);
    Ok(())
}

pub(super) fn begin_break_retirement<R: Runtime + 'static>(app: &AppHandle<R>) -> Option<u64> {
    let state = app.state::<Mutex<BreakWindowState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if state.break_phase != BreakLifecyclePhase::Visible {
        return None;
    }
    state.break_phase = BreakLifecyclePhase::Retiring;
    Some(state.break_generation)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ExpiredBreakRetirement {
    None,
    Active,
    Orphaned,
}

pub(super) fn begin_expired_break_retirement<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) -> ExpiredBreakRetirement {
    let state = app.state::<Mutex<BreakWindowState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if state.break_generation != generation {
        return ExpiredBreakRetirement::None;
    }
    match state.break_phase {
        BreakLifecyclePhase::Bootstrapping | BreakLifecyclePhase::Visible => {
            state.break_phase = BreakLifecyclePhase::Retiring;
            ExpiredBreakRetirement::Active
        }
        BreakLifecyclePhase::Retiring => ExpiredBreakRetirement::Active,
        BreakLifecyclePhase::Orphaned => {
            state.break_phase = BreakLifecyclePhase::Retiring;
            ExpiredBreakRetirement::Orphaned
        }
        BreakLifecyclePhase::Idle => ExpiredBreakRetirement::None,
    }
}

pub(super) fn restore_visible_break_lifecycle<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) -> bool {
    transition_break_lifecycle(
        app,
        generation,
        BreakLifecyclePhase::Retiring,
        BreakLifecyclePhase::Visible,
    )
}

pub(super) fn reactivate_break_window<R: Runtime + 'static>(window: &WebviewWindow<R>) -> Vec<String> {
    apply_break_window_level(window);
    raise_break_window(window).err().into_iter().collect()
}

pub(super) fn rollback_break_activation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    generation: u64,
    activation_error: String,
) -> String {
    let owns_cleanup = transition_break_lifecycle(
        app,
        generation,
        BreakLifecyclePhase::Bootstrapping,
        BreakLifecyclePhase::Retiring,
    ) || transition_break_lifecycle(
        app,
        generation,
        BreakLifecyclePhase::Visible,
        BreakLifecyclePhase::Retiring,
    );
    if !owns_cleanup {
        return format!(
            "break reminder display failed after its lifecycle had already changed: {activation_error}"
        );
    }
    match destroy_break_window(app, window, generation) {
        Ok(()) => {
            let _ = transition_break_lifecycle(
                app,
                generation,
                BreakLifecyclePhase::Retiring,
                BreakLifecyclePhase::Idle,
            );
            format!(
                "break reminder could not be displayed and its WebView was retired: {activation_error}"
            )
        }
        Err(cleanup_error) => {
            let orphaned = transition_break_lifecycle(
                app,
                generation,
                BreakLifecyclePhase::Retiring,
                BreakLifecyclePhase::Orphaned,
            );
            let hide_error = orphaned
                .then(|| window.hide().err().map(|error| error.to_string()))
                .flatten();
            format!(
                "break reminder display failed: {activation_error}; WebView retirement failed: {cleanup_error}{}",
                hide_error
                    .map(|error| format!("; orphan WebView could not be hidden: {error}"))
                    .unwrap_or_default()
            )
        }
    }
}

pub(super) fn break_start_was_delivered<R: Runtime + 'static>(app: &AppHandle<R>, generation: u64) -> bool {
    let state = app.state::<Mutex<BreakWindowState>>();
    let state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    state.break_generation == generation && state.break_start_delivered
}

#[cfg(target_os = "macos")]
pub(super) fn on_break_main_thread<R: Runtime, T: Send + 'static>(
    app: &AppHandle<R>, action: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (sent, result) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || { let _ = sent.send(action()); })
        .map_err(|error| error.to_string())?;
    result.recv().map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
pub(super) fn frontmost_pid() -> Option<i32> {
    objc2_app_kit::NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|app| app.processIdentifier())
        .filter(|pid| *pid > 0)
}

#[cfg(target_os = "macos")]
pub(super) fn sync_break_frontmost_observer<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        use block2::RcBlock;
        use objc2_app_kit::{
            NSRunningApplication, NSWorkspace, NSWorkspaceApplicationKey,
            NSWorkspaceDidActivateApplicationNotification,
        };
        use objc2_foundation::NSNotification;
        use std::cell::RefCell;

        thread_local! {
            static BREAK_OBSERVER_CLEANUP: RefCell<Option<Box<dyn FnOnce()>>> =
                const { RefCell::new(None) };
        }

        BREAK_OBSERVER_CLEANUP.with(|cell| {
            let mut slot = cell.borrow_mut();
            if !enabled {
                if let Some(cleanup) = slot.take() {
                    cleanup();
                }
                return;
            }
            if slot.is_some() {
                return;
            }
            let app = app_for_main.clone();
            let activated = RcBlock::new(move |notification: std::ptr::NonNull<NSNotification>| {
                let state = app.state::<Mutex<BreakWindowState>>();
                let mut state = state.lock().unwrap_or_else(|error| error.into_inner());
                if !state.break_return_focus_on_destroy || !matches!(
                    state.break_phase,
                    BreakLifecyclePhase::Bootstrapping | BreakLifecyclePhase::Visible
                ) {
                    return;
                }
                // Read the app in this activation event, even if a subsequent click has already activated us.
                let activated = unsafe {
                    notification
                        .as_ref()
                        .userInfo()
                        .and_then(|info| info.objectForKey(NSWorkspaceApplicationKey))
                };
                if let Some(pid) = activated
                    .as_ref()
                    .and_then(|value| value.downcast_ref::<NSRunningApplication>())
                    .map(|app| app.processIdentifier())
                    .filter(|pid| *pid > 0 && *pid != std::process::id() as i32)
                {
                    state.break_previous_frontmost_pid = Some(pid);
                }
            });
            unsafe {
                let observer = NSWorkspace::sharedWorkspace()
                    .notificationCenter()
                    .addObserverForName_object_queue_usingBlock(
                        Some(NSWorkspaceDidActivateApplicationNotification),
                        None,
                        None,
                        &activated,
                    );
                *slot = Some(Box::new(move || {
                    NSWorkspace::sharedWorkspace()
                        .notificationCenter()
                        .removeObserver(observer.as_ref());
                }));
            }
        });
    });
}

pub(super) fn destroy_break_window<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    generation: u64,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
        let window = window.clone();
        on_break_main_thread(app, move || {
            let state = window.state::<Mutex<BreakWindowState>>();
            let expanded = window.state::<Mutex<IslandState>>().lock().map_or(true, |island| island.panel_expanded);
            let pid = {
                let state = state.lock().unwrap_or_else(|error| error.into_inner());
                if state.break_generation != generation {
                    return Err("stale break window destruction".to_string());
                }
                state.break_focus_target(generation, frontmost_pid(), expanded)
            };
            if let Some(previous) = pid.and_then(NSRunningApplication::runningApplicationWithProcessIdentifier)
                .filter(|app| !app.isTerminated())
            {
                let _ = previous.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
            }
            window.destroy().map_err(|error| error.to_string())?;
            state.lock().unwrap_or_else(|error| error.into_inner()).clear_break_focus_target(generation);
            Ok(())
        })?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, generation);
        window.destroy().map_err(|error| error.to_string())
    }
}

pub(super) fn show_break_window_for_app<R: Runtime + 'static>(
    app: &AppHandle<R>,
    mode: BreakMode,
    from_delivery: bool,
) -> Result<BreakDisplayOutcome, String> {
    let Some(identity) = begin_break_activation(app, mode)? else {
        return Ok(BreakDisplayOutcome::Busy);
    };
    let generation = identity.expected_generation;
    // A manual exercise must not acknowledge a different reminder waiting to retry.
    if from_delivery {
        bind_active_break_delivery_generation(app, generation);
    }
    let window = match get_or_create_break_window(app, identity) {
        Ok(window) => window,
        Err(error) => {
            let _ = transition_break_lifecycle(
                app,
                generation,
                BreakLifecyclePhase::Bootstrapping,
                BreakLifecyclePhase::Idle,
            );
            return Err(error);
        }
    };
    let activation = (|| -> Result<BreakDisplayOutcome, String> {
        enforce_break_window(&window);
        position_break_window(app, &window, true, false)?;
        apply_break_window_level(&window);
        raise_break_window(&window)?;
        if !mark_break_visible(app, generation) {
            return Err("break reminder lifecycle changed during activation".to_string());
        }
        maybe_emit_break_start(app, generation)?;
        if break_start_was_delivered(app, generation) {
            Ok(BreakDisplayOutcome::Delivered { generation })
        } else {
            Ok(BreakDisplayOutcome::AwaitingFrontend { generation })
        }
    })();
    match activation {
        Ok(outcome) => Ok(outcome),
        Err(error) => Err(rollback_break_activation(app, &window, generation, error)),
    }
}

pub(super) fn show_break_window_with_operation<R: Runtime + 'static>(
    app: &AppHandle<R>, mode: BreakMode,
) -> Result<BreakDisplayOutcome, String> {
    let trigger_io = app.state::<Mutex<BreakTriggerIoState>>();
    let _delivery_operation_guard = match trigger_io.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    // A tray choice opens a local exercise without enabling future reminders.
    let display = match mode {
        BreakMode::Auto => authorized_break_display_mode(mode, load_runtime_config().dance_enabled, local_minutes_since_midnight()),
        explicit => explicit,
    };
    show_break_window_for_app(app, display, false)
}

pub(super) fn retire_break_window_for_generation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(BREAK_LABEL) {
        if let Err(error) = destroy_break_window(app, &window, generation) {
            if !break_start_was_delivered(app, generation) {
                let hide_error = window.hide().err().map(|error| error.to_string());
                let _ = transition_break_lifecycle(
                    app,
                    generation,
                    BreakLifecyclePhase::Retiring,
                    BreakLifecyclePhase::Orphaned,
                );
                return Err(format!(
                    "inactive break WebView could not be destroyed: {error}{}",
                    hide_error
                        .map(|error| format!("; orphan WebView could not be hidden: {error}"))
                        .unwrap_or_default()
                ));
            }
            let restored = restore_visible_break_lifecycle(app, generation);
            let reactivation_errors = if restored {
                reactivate_break_window(&window)
            } else {
                Vec::new()
            };
            let suffix = if reactivation_errors.is_empty() {
                String::new()
            } else {
                format!(
                    "; surviving WebView reactivation failed: {}",
                    reactivation_errors.join("; ")
                )
            };
            return Err(format!(
                "break WebView could not be destroyed: {error}{suffix}{}",
                if restored {
                    ""
                } else {
                    "; lifecycle changed before the active reminder could be restored"
                }
            ));
        }
    }
    let _ = transition_break_lifecycle(
        app,
        generation,
        BreakLifecyclePhase::Retiring,
        BreakLifecyclePhase::Idle,
    );
    Ok(())
}

pub(super) fn retire_orphan_break_window_for_generation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(BREAK_LABEL) {
        if let Err(error) = destroy_break_window(app, &window, generation) {
            let hide_error = window.hide().err().map(|error| error.to_string());
            let _ = transition_break_lifecycle(
                app,
                generation,
                BreakLifecyclePhase::Retiring,
                BreakLifecyclePhase::Orphaned,
            );
            return Err(format!(
                "orphan break WebView could not be destroyed: {error}{}",
                hide_error
                    .map(|error| format!("; orphan WebView could not be hidden: {error}"))
                    .unwrap_or_default()
            ));
        }
    }
    let _ = transition_break_lifecycle(
        app,
        generation,
        BreakLifecyclePhase::Retiring,
        BreakLifecyclePhase::Idle,
    );
    Ok(())
}

pub(super) fn complete_break_window_for_app<R: Runtime + 'static>(
    app: &AppHandle<R>,
    identity: BreakWindowIdentity,
) -> Result<(), String> {
    let trigger_io = app.state::<Mutex<BreakTriggerIoState>>();
    let _delivery_operation_guard = match trigger_io.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    ensure_current_break_window_identity(app, identity)?;
    hide_break_window_without_completion(app)
}

pub(crate) fn hide_break_window_for_app<R: Runtime + 'static>(app: &AppHandle<R>) -> Result<(), String> {
    let trigger_io = app.state::<Mutex<BreakTriggerIoState>>();
    let _delivery_operation_guard = match trigger_io.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    hide_break_window_without_completion(app)
}

pub(super) fn hide_break_window_without_completion<R: Runtime + 'static>(
    app: &AppHandle<R>,
) -> Result<(), String> {
    let (observed_generation, _) = break_lifecycle_snapshot(app);
    let retirement = begin_break_retirement(app)
        .map(|generation| (ExpiredBreakRetirement::Active, generation))
        .or_else(|| {
            let retirement = begin_expired_break_retirement(app, observed_generation);
            (retirement != ExpiredBreakRetirement::None)
                .then_some((retirement, observed_generation))
        });
    if let Some((_, generation)) = retirement {
        clear_active_break_delivery_for_generation(app, generation);
    }
    match retirement {
        Some((ExpiredBreakRetirement::Active, generation)) => {
            retire_break_window_for_generation(app, generation)
        }
        Some((ExpiredBreakRetirement::Orphaned, generation)) => {
            retire_orphan_break_window_for_generation(app, generation)
        }
        _ => Ok(()),
    }
}
