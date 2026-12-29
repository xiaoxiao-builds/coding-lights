//! Floating signal-island window layout, visibility guard, panel lifecycle, and tray menu.

use crate::breaks;
use crate::language::{tray_labels, TrayLabels, UiLanguage};
use crate::runtime_config;
use crate::{
    exit_after_manual_request, hide_setup_window_for_app, open_setup_window_for_app,
    setup_is_ready, ISLAND_GAP, ISLAND_PANEL_HEIGHT, ISLAND_PANEL_WIDTH, ISLAND_SIGNAL_HEIGHT,
    ISLAND_SIGNAL_WIDTH, ISLAND_TOP_GAP, PANEL_LABEL, SIGNAL_LABEL, SNAP_TOP_THRESHOLD, TRAY_LOGO,
    WINDOW_GUARD_INTERVAL,
};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, MenuBuilder, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::Color;
use tauri::{
    App, AppHandle, LogicalSize, Manager, PhysicalPosition, Runtime, State, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PanelSide {
    Left,
    Right,
}

#[derive(Debug)]
pub(crate) struct IslandState {
    pub(crate) manually_hidden: bool,
    pub(crate) panel_expanded: bool,
    pub(crate) signal_ready: bool,
    pub(crate) panel_ready: bool,
    pub(crate) panel_side: PanelSide,
    pub(crate) manual_signal_position: Option<PhysicalPosition<i32>>,
    pub(crate) ignore_move_events_until: Option<Instant>,
    pub(crate) user_drag_until: Option<Instant>,
}

impl IslandState {
    pub(crate) fn hide_main(&mut self) {
        self.manually_hidden = true;
        self.signal_ready = false;
        self.panel_ready = false;
        self.panel_expanded = false;
    }
}

impl Default for IslandState {
    fn default() -> Self {
        Self {
            manually_hidden: false,
            panel_expanded: false,
            signal_ready: false,
            panel_ready: false,
            panel_side: PanelSide::Right,
            manual_signal_position: None,
            ignore_move_events_until: None,
            user_drag_until: None,
        }
    }
}


pub(crate) fn setup_island_windows<R: Runtime + 'static>(app: &App<R>) {
    for label in [SIGNAL_LABEL, PANEL_LABEL] {
        if let Some(window) = app.get_webview_window(label) {
            enforce_island_window(&window);
            let _ = window.hide();
        }
    }

    let handle = app.handle().clone();
    let _ = arrange_island_windows(&handle, false);
}

pub(crate) fn start_island_visibility_fallback<R: Runtime + 'static>(app: AppHandle<R>) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1600));
        if !setup_is_ready(&app) {
            return;
        }
        let should_show = app.state::<Mutex<IslandState>>().lock().is_ok_and(|mut state| {
            if state.manually_hidden || state.signal_ready { return false; }
            state.signal_ready = true;
            true
        });
        if should_show {
            let _ = arrange_island_windows(&app, false);
            let _ = sync_island_visibility_from_values(&app, true, false, false);
        }
    });
}

pub(crate) fn start_island_window_guard<R: Runtime + 'static>(app: AppHandle<R>) {
    thread::spawn(move || loop {
        thread::sleep(WINDOW_GUARD_INTERVAL);
        let Ok((signal_ready, mut panel_ready, mut panel_expanded)) =
            app.state::<Mutex<IslandState>>().lock().map(|mut state| {
                if matches!(state.user_drag_until, Some(until) if Instant::now() > until) {
                    state.user_drag_until = None;
                }
                (state.signal_ready, state.panel_ready, state.panel_expanded)
            })
        else {
            continue;
        };

        let panel_window = app.get_webview_window(PANEL_LABEL);
        if panel_guard_requires_fail_visible(panel_window.is_some(), panel_ready, panel_expanded) {
            if let Ok(mut state) = app.state::<Mutex<IslandState>>().lock() {
                if panel_guard_requires_fail_visible(
                    panel_window.is_some(),
                    state.panel_ready,
                    state.panel_expanded,
                ) {
                    state.panel_ready = true;
                    state.panel_expanded = true;
                }
                panel_ready = state.panel_ready;
                panel_expanded = state.panel_expanded;
            }
        }

        let panel_visible = panel_transport_active(panel_ready, panel_expanded);
        let mut visibility_needs_sync = false;

        if let Some(window) = app.get_webview_window(SIGNAL_LABEL) {
            let visible = window_is_visible(&window);
            visibility_needs_sync |= visibility_needs_repair(signal_ready, visible);
            if signal_ready && visible {
                refresh_island_window_level(&window);
            }
        }

        if let Some(window) = panel_window {
            let visible = window_is_visible(&window);
            visibility_needs_sync |= visibility_needs_repair(panel_visible, visible);
            if panel_visible && visible {
                refresh_island_window_level(&window);
            }
        }

        if visibility_needs_sync {
            let _ =
                sync_island_visibility_from_values(&app, signal_ready, panel_ready, panel_expanded);
        }
    });
}

pub(crate) fn window_is_visible<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    window.is_visible().unwrap_or(false)
}

pub(crate) fn visibility_needs_repair(expected_visible: bool, actual_visible: bool) -> bool {
    expected_visible != actual_visible
}

pub(crate) fn register_island_window_events<R: Runtime + 'static>(app: &App<R>) {
    for label in [SIGNAL_LABEL, PANEL_LABEL] {
        if let Some(window) = app.get_webview_window(label) {
            let app_handle = app.handle().clone();
            let label = label.to_string();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if label == SIGNAL_LABEL {
                        api.prevent_close();
                        hide_island(&app_handle);
                    }
                }
                if let WindowEvent::Moved(position) = event {
                    handle_island_window_moved(&app_handle, &label, *position);
                }
            });
        }
    }
}

pub(crate) fn enforce_island_window<R: Runtime + 'static>(window: &WebviewWindow<R>) {
    let _ = window.set_always_on_top(true);
    let _ = window.set_visible_on_all_workspaces(true);
    let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
    let _ = window.set_shadow(false);
    apply_platform_window_level(window);
}

pub(crate) fn arrange_island_windows<R: Runtime + 'static>(
    app: &AppHandle<R>,
    panel_expanded: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let Some(signal_window) = app.get_webview_window(SIGNAL_LABEL) else {
        return Ok(());
    };

    enforce_island_window(&signal_window);
    signal_window.set_size(LogicalSize::new(ISLAND_SIGNAL_WIDTH, ISLAND_SIGNAL_HEIGHT))?;

    let panel_window = app.get_webview_window(PANEL_LABEL);
    if let Some(panel) = &panel_window {
        enforce_island_window(panel);
        panel.set_size(LogicalSize::new(ISLAND_PANEL_WIDTH, ISLAND_PANEL_HEIGHT))?;
    }

    let manual_signal_position = app
        .state::<Mutex<IslandState>>()
        .lock()
        .ok()
        .and_then(|state| state.manual_signal_position);

    if let Some(position) = manual_signal_position {
        suppress_move_tracking(app, Duration::from_millis(350));
        move_island_windows_to_signal_position(app, position, panel_expanded)?;
    } else if let Some(monitor) = signal_window
        .current_monitor()?
        .or(signal_window.primary_monitor()?)
    {
        let work_area = monitor.work_area();
        let scale = monitor.scale_factor();
        let total_width = if panel_expanded {
            ISLAND_SIGNAL_WIDTH + ISLAND_GAP + ISLAND_PANEL_WIDTH
        } else {
            ISLAND_SIGNAL_WIDTH
        };
        let total_width = (total_width * scale).round() as i32;
        let available_width = work_area.size.width as i32;
        let x_offset = ((available_width - total_width) / 2).max(0);
        let signal_x = work_area.position.x + x_offset;
        let fallback_y = work_area.position.y + (ISLAND_TOP_GAP * scale).round() as i32;
        let y = island_top_y_for_window(&signal_window, fallback_y);

        suppress_move_tracking(app, Duration::from_millis(350));
        move_island_windows_to_signal_position(
            app,
            PhysicalPosition::new(signal_x, y),
            panel_expanded,
        )?;
        align_island_windows_to_screen_top(&signal_window, panel_window.as_ref(), panel_expanded);
    } else {
        suppress_move_tracking(app, Duration::from_millis(350));
        signal_window.center()?;
        if let Some(panel) = &panel_window {
            panel.center()?;
        }
    }

    Ok(())
}

pub(crate) fn handle_island_window_moved<R: Runtime + 'static>(
    app: &AppHandle<R>,
    label: &str,
    position: PhysicalPosition<i32>,
) {
    if label != SIGNAL_LABEL && label != PANEL_LABEL {
        return;
    }

    let should_ignore = app
        .state::<Mutex<IslandState>>()
        .lock()
        .map(|mut state| {
            if let Some(until) = state.ignore_move_events_until {
                if Instant::now() <= until {
                    return true;
                }
                state.ignore_move_events_until = None;
            }
            false
        })
        .unwrap_or(false);

    if should_ignore {
        return;
    }

    let is_user_drag = app
        .state::<Mutex<IslandState>>()
        .lock()
        .map(|mut state| {
            if let Some(until) = state.user_drag_until {
                if Instant::now() <= until {
                    return true;
                }
                state.user_drag_until = None;
            }
            false
        })
        .unwrap_or(false);

    if !is_user_drag && label != SIGNAL_LABEL {
        return;
    }

    let Some(signal_window) = app.get_webview_window(SIGNAL_LABEL) else {
        return;
    };
    let Some(inferred_signal_position) = infer_signal_position_from_window(app, label, position)
    else {
        return;
    };
    let signal_position =
        snap_signal_position_if_near_top(&signal_window, inferred_signal_position);

    let panel_expanded = app
        .state::<Mutex<IslandState>>()
        .lock()
        .map(|mut state| {
            state.manual_signal_position = Some(signal_position);
            if is_user_drag {
                state.user_drag_until = Some(Instant::now() + Duration::from_secs(20));
            }
            state.panel_expanded
        })
        .unwrap_or(true);

    let _ = move_island_windows_to_signal_position(app, signal_position, panel_expanded);
}

pub(crate) fn infer_signal_position_from_window<R: Runtime + 'static>(
    app: &AppHandle<R>,
    label: &str,
    position: PhysicalPosition<i32>,
) -> Option<PhysicalPosition<i32>> {
    if label == SIGNAL_LABEL {
        return Some(position);
    }

    if label != PANEL_LABEL {
        return None;
    }

    let current_panel_side = app
        .state::<Mutex<IslandState>>()
        .lock()
        .map(|state| state.panel_side)
        .unwrap_or(PanelSide::Right);
    let signal_width = app
        .get_webview_window(SIGNAL_LABEL)
        .and_then(|window| window.outer_size().ok())
        .map(|size| size.width as i32)
        .unwrap_or(ISLAND_SIGNAL_WIDTH.round() as i32);
    let panel_width = app
        .get_webview_window(PANEL_LABEL)
        .and_then(|window| window.outer_size().ok())
        .map(|size| size.width as i32)
        .unwrap_or(ISLAND_PANEL_WIDTH.round() as i32);
    let gap = ISLAND_GAP.round() as i32;

    Some(match current_panel_side {
        PanelSide::Left => PhysicalPosition::new(position.x + panel_width + gap, position.y),
        PanelSide::Right => PhysicalPosition::new(position.x - signal_width - gap, position.y),
    })
}

pub(crate) fn suppress_move_tracking<R: Runtime + 'static>(app: &AppHandle<R>, duration: Duration) {
    if let Ok(mut state) = app.state::<Mutex<IslandState>>().lock() {
        state.ignore_move_events_until = Some(Instant::now() + duration);
    }
}

pub(crate) fn snap_signal_position_if_near_top<R: Runtime + 'static>(
    window: &WebviewWindow<R>,
    position: PhysicalPosition<i32>,
) -> PhysicalPosition<i32> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        return position;
    };

    let work_area = monitor.work_area();
    let fallback_top =
        work_area.position.y + (ISLAND_TOP_GAP * monitor.scale_factor()).round() as i32;
    let top = island_top_y_for_window(window, fallback_top);
    if position.y <= top + SNAP_TOP_THRESHOLD {
        PhysicalPosition::new(position.x, top)
    } else {
        position
    }
}

pub(crate) fn island_top_y_for_window<R: Runtime + 'static>(
    window: &WebviewWindow<R>,
    fallback_y: i32,
) -> i32 {
    #[cfg(target_os = "macos")]
    {
        macos_visible_top_y(window).unwrap_or(fallback_y)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        fallback_y
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_visible_top_y<R: Runtime + 'static>(window: &WebviewWindow<R>) -> Option<i32> {
    use objc2_app_kit::NSWindow;

    let ns_window_ptr = window.ns_window().ok()?;
    if ns_window_ptr.is_null() {
        return None;
    }

    unsafe {
        let ns_window = &*(ns_window_ptr.cast::<NSWindow>());
        let screen = ns_window.screen()?;
        let frame = screen.frame();
        let visible_frame = screen.visibleFrame();
        let screen_top = frame.origin.y + frame.size.height;
        let visible_top = visible_frame.origin.y + visible_frame.size.height;
        Some((screen_top - visible_top + ISLAND_TOP_GAP).round() as i32)
    }
}

pub(crate) fn move_island_windows_to_signal_position<R: Runtime + 'static>(
    app: &AppHandle<R>,
    signal_position: PhysicalPosition<i32>,
    panel_expanded: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let Some(signal_window) = app.get_webview_window(SIGNAL_LABEL) else {
        return Ok(());
    };

    set_window_position_if_changed(&signal_window, signal_position)?;

    if let Some(panel_window) = app.get_webview_window(PANEL_LABEL) {
        let signal_width = signal_window.outer_size()?.width as i32;
        let panel_width = panel_window.outer_size()?.width as i32;
        let gap = ISLAND_GAP.round() as i32;
        let side = choose_panel_side(
            &signal_window,
            signal_position,
            signal_width,
            panel_width,
            gap,
        );
        if let Ok(mut state) = app.state::<Mutex<IslandState>>().lock() {
            state.panel_side = side;
        }
        let panel_x = match side {
            PanelSide::Left => signal_position.x - panel_width - gap,
            PanelSide::Right => signal_position.x + signal_width + gap,
        };
        let panel_position = PhysicalPosition::new(panel_x, signal_position.y);
        if panel_expanded {
            set_window_position_if_changed(&panel_window, panel_position)?;
        }
    }

    Ok(())
}

pub(crate) fn choose_panel_side<R: Runtime + 'static>(
    signal_window: &WebviewWindow<R>,
    signal_position: PhysicalPosition<i32>,
    signal_width: i32,
    panel_width: i32,
    gap: i32,
) -> PanelSide {
    let monitor = signal_window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| signal_window.primary_monitor().ok().flatten());

    let Some(monitor) = monitor else {
        return PanelSide::Right;
    };

    let work_area = monitor.work_area();
    let left_edge = work_area.position.x;
    let right_edge = work_area.position.x + work_area.size.width as i32;
    let right_panel_x = signal_position.x + signal_width + gap;
    let left_panel_x = signal_position.x - panel_width - gap;
    let right_overflows = right_panel_x + panel_width > right_edge;
    let left_fits = left_panel_x >= left_edge;

    if right_overflows && left_fits {
        PanelSide::Left
    } else {
        PanelSide::Right
    }
}

pub(crate) fn set_window_position_if_changed<R: Runtime>(
    window: &WebviewWindow<R>,
    position: PhysicalPosition<i32>,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Ok(current_position) = window.outer_position() {
        if (current_position.x - position.x).abs() <= 1
            && (current_position.y - position.y).abs() <= 1
        {
            return Ok(());
        }
    }

    window.set_position(position)?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn align_island_windows_to_screen_top<R: Runtime + 'static>(
    signal_window: &WebviewWindow<R>,
    panel_window: Option<&WebviewWindow<R>>,
    panel_expanded: bool,
) {
    let scheduler = signal_window.clone();
    let signal_window = signal_window.clone();
    let panel_window = panel_window.cloned();
    let _ = scheduler.run_on_main_thread(move || {
        align_island_windows_to_screen_top_on_main_thread(
            &signal_window,
            panel_window.as_ref(),
            panel_expanded,
        );
    });
}

#[cfg(target_os = "macos")]
pub(crate) fn align_island_windows_to_screen_top_on_main_thread<R: Runtime>(
    signal_window: &WebviewWindow<R>,
    panel_window: Option<&WebviewWindow<R>>,
    panel_expanded: bool,
) {
    use objc2_app_kit::NSWindow;
    use objc2_foundation::{NSPoint, NSRect};

    if let Ok(signal_window_ptr) = signal_window.ns_window() {
        if signal_window_ptr.is_null() {
            return;
        }

        unsafe {
            let signal_ns_window = &*(signal_window_ptr.cast::<NSWindow>());
            let Some(screen) = signal_ns_window.screen() else {
                return;
            };
            let visible_frame = screen.visibleFrame();
            let signal_frame = signal_ns_window.frame();

            let panel_ns_window = panel_window.and_then(|window| {
                window
                    .ns_window()
                    .ok()
                    .filter(|ptr| !ptr.is_null())
                    .map(|ptr| &*(ptr.cast::<NSWindow>()))
            });
            let panel_width = panel_ns_window
                .filter(|_| panel_expanded)
                .map(|window| window.frame().size.width)
                .unwrap_or(0.0);
            let total_width = signal_frame.size.width
                + if panel_width > 0.0 {
                    ISLAND_GAP + panel_width
                } else {
                    0.0
                };
            let x =
                visible_frame.origin.x + ((visible_frame.size.width - total_width) / 2.0).max(0.0);
            let visible_top = visible_frame.origin.y + visible_frame.size.height - ISLAND_TOP_GAP;

            signal_ns_window.setFrame_display(
                NSRect::new(
                    NSPoint::new(x, visible_top - signal_frame.size.height),
                    signal_frame.size,
                ),
                true,
            );
            if let Some(panel) = panel_ns_window {
                let panel_frame = panel.frame();
                panel.setFrame_display(
                    NSRect::new(
                        NSPoint::new(
                            x + signal_frame.size.width + ISLAND_GAP,
                            visible_top - panel_frame.size.height,
                        ),
                        panel_frame.size,
                    ),
                    true,
                );
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn align_island_windows_to_screen_top<R: Runtime + 'static>(
    _signal_window: &WebviewWindow<R>,
    _panel_window: Option<&WebviewWindow<R>>,
    _panel_expanded: bool,
) {
}

pub(crate) fn sync_island_visibility<R: Runtime + 'static>(
    app: &AppHandle<R>,
    state: &State<'_, Mutex<IslandState>>,
) -> Result<(), String> {
    let (signal_ready, panel_ready, panel_expanded) = {
        let state = state.lock().map_err(|e| e.to_string())?;
        (state.signal_ready, state.panel_ready, state.panel_expanded)
    };

    sync_island_visibility_from_values(app, signal_ready, panel_ready, panel_expanded)
}

pub(crate) fn sync_island_visibility_from_values<R: Runtime + 'static>(
    app: &AppHandle<R>,
    signal_ready: bool,
    panel_ready: bool,
    panel_expanded: bool,
) -> Result<(), String> {
    let panel_active = panel_transport_active(panel_ready, panel_expanded);
    if !panel_active {
        if let Some(window) = app.get_webview_window(PANEL_LABEL) {
            window.destroy().map_err(|e| e.to_string())?;
        }
    }

    if let Some(window) = app.get_webview_window(SIGNAL_LABEL) {
        enforce_island_window(&window);
        if signal_ready {
            window.show().map_err(|e| e.to_string())?;
        } else {
            window.hide().map_err(|e| e.to_string())?;
        }
    }

    if panel_active {
        let Some(window) = app.get_webview_window(PANEL_LABEL) else {
            return Err("expanded panel window is unavailable".to_string());
        };
        enforce_island_window(&window);
        window.show().map_err(|e| e.to_string())?;
    }

    Ok(())
}

pub(crate) fn panel_transport_active(panel_ready: bool, panel_expanded: bool) -> bool {
    panel_ready && panel_expanded
}

pub(crate) fn panel_guard_requires_fail_visible(
    panel_exists: bool,
    panel_ready: bool,
    panel_expanded: bool,
) -> bool {
    panel_exists && !panel_transport_active(panel_ready, panel_expanded)
}

pub(crate) fn refresh_island_window_level<R: Runtime + 'static>(window: &WebviewWindow<R>) {
    apply_platform_window_level(window);
}

#[cfg(target_os = "macos")]
pub(crate) fn apply_platform_window_level<R: Runtime + 'static>(window: &WebviewWindow<R>) {
    let scheduler = window.clone();
    let window_for_main_thread = window.clone();
    let _ = scheduler.run_on_main_thread(move || {
        apply_platform_window_level_on_main_thread(&window_for_main_thread);
    });
}

#[cfg(target_os = "macos")]
pub(crate) fn apply_platform_window_level_on_main_thread<R: Runtime>(window: &WebviewWindow<R>) {
    use objc2_app_kit::{NSFloatingWindowLevel, NSWindow, NSWindowCollectionBehavior};

    if let Ok(ns_window_ptr) = window.ns_window() {
        if ns_window_ptr.is_null() {
            return;
        }

        unsafe {
            let ns_window = &*(ns_window_ptr.cast::<NSWindow>());
            ns_window.setLevel(NSFloatingWindowLevel);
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
pub(crate) fn apply_platform_window_level<R: Runtime + 'static>(_window: &WebviewWindow<R>) {}

pub(crate) fn setup_tray<R: Runtime>(app: &App<R>, running_from_dmg: bool) -> Result<(), Box<dyn std::error::Error>> {
    let language = if running_from_dmg {
        UiLanguage::resolve(runtime_config::LanguagePreference::System)
    } else {
        UiLanguage::load()
    };
    let labels = tray_labels(language.chinese);
    app.manage(Mutex::new(language));
    let show = MenuItem::with_id(app, "show", labels[0], true, None::<&str>)?;
    #[cfg(target_os = "macos")]
    let setup_item = Some(MenuItem::with_id(app, "setup", labels[1], true, None::<&str>)?);
    #[cfg(not(target_os = "macos"))]
    let setup_item: Option<MenuItem<R>> = None;
    let break_reminder = MenuItem::with_id(app, "break", labels[2], !running_from_dmg, None::<&str>)?;
    let dance = MenuItem::with_id(app, "dance", labels[3], !running_from_dmg, None::<&str>)?;
    let dance_enabled = CheckMenuItem::with_id(
        app,
        "dance-enabled",
        labels[6],
        breaks::SUPPORTED && !running_from_dmg,
        !running_from_dmg && breaks::dance_enabled(app.handle()),
        None::<&str>,
    )?;
    app.manage(dance_enabled.clone());
    let hide = MenuItem::with_id(app, "hide", labels[4], true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", labels[5], true, None::<&str>)?;
    let mut menu_builder = MenuBuilder::new(app).item(&show);
    if let Some(ref item) = setup_item {
        menu_builder = menu_builder.item(item);
    }
    let menu = menu_builder
        .items(&[&break_reminder, &dance, &dance_enabled, &hide, &quit])
        .build()?;
    app.manage(TrayLabels {
        items: [show, break_reminder, dance, hide, quit],
        setup: setup_item,
        dance: dance_enabled.clone(),
    });

    let icon = Image::from_bytes(TRAY_LOGO)?;

    TrayIconBuilder::with_id("main")
        .icon(icon)
        .tooltip("Coding Lights")
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => {
                if setup_is_ready(app) {
                    let _ = show_main_window_for_app(app, true);
                } else {
                    let _ = open_setup_window_for_app(app);
                }
            }
            "setup" => {
                let _ = open_setup_window_for_app(app);
            }
            "dance-enabled" => breaks::toggle_dance(app, &dance_enabled),
            "break" | "dance" => breaks::request(app, event.id().as_ref() == "dance"),
            "hide" => {
                let app = app.clone();
                drop(tauri::async_runtime::spawn_blocking(move || {
                    hide_island(&app);
                    hide_setup_window_for_app(&app);
                    breaks::hide_break_window_for_app(&app)
                }));
            }
            "quit" => {
                exit_after_manual_request(app);
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}

pub(crate) fn hide_island<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(mut state) = app.state::<Mutex<IslandState>>().lock() {
        state.hide_main();
    }
    let _ = sync_island_visibility_from_values(app, false, false, false);
}

pub(crate) fn show_main_window_for_app<R: Runtime + 'static>(
    app: &AppHandle<R>,
    recenter: bool,
) -> Result<(), String> {
    {
        let state_handle = app.state::<Mutex<IslandState>>();
        let mut state = state_handle.lock().map_err(|e| e.to_string())?;
        state.manually_hidden = false;
        state.signal_ready = true;
        state.panel_ready = false;
        state.panel_expanded = false;
        if recenter {
            state.manual_signal_position = None;
        }
    }

    arrange_island_windows(app, false).map_err(|e| e.to_string())?;
    sync_island_visibility_from_values(app, true, false, false)?;
    arrange_island_windows(app, false).map_err(|e| e.to_string())
}


pub(crate) fn start_user_drag_position_tracker<R: Runtime + 'static>(app: AppHandle<R>) {
    thread::spawn(move || {
        for _ in 0..24 {
            thread::sleep(Duration::from_millis(150));

            let Some(signal_window) = app.get_webview_window(SIGNAL_LABEL) else {
                return;
            };
            let Ok(position) = signal_window.outer_position() else {
                continue;
            };
            let signal_position = snap_signal_position_if_near_top(&signal_window, position);
            let panel_expanded = app
                .state::<Mutex<IslandState>>()
                .lock()
                .map(|mut state| {
                    state.manual_signal_position = Some(signal_position);
                    state.panel_expanded
                })
                .unwrap_or(false);

            let _ = move_island_windows_to_signal_position(&app, signal_position, panel_expanded);
        }
    });
}


pub(crate) fn get_or_create_panel_window<R: Runtime + 'static>(
    app: &AppHandle<R>,
) -> Result<WebviewWindow<R>, String> {
    if let Some(window) = app.get_webview_window(PANEL_LABEL) {
        return Ok(window);
    }

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == PANEL_LABEL)
        .ok_or_else(|| "panel window configuration is unavailable".to_string())?;
    let builder = WebviewWindowBuilder::from_config(app, config).map_err(|e| e.to_string())?;
    match builder.build() {
        Ok(window) => Ok(window),
        Err(error) => app
            .get_webview_window(PANEL_LABEL)
            .ok_or_else(|| format!("panel window could not be created: {error}")),
    }
}

pub(crate) fn set_panel_lifecycle_state(state: &State<'_, Mutex<IslandState>>, expanded: bool) -> bool {
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    state.panel_expanded = expanded;
    state.panel_ready = expanded;
    state.signal_ready
}

pub(crate) fn destroy_panel_transport<R: Runtime + 'static>(app: &AppHandle<R>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(PANEL_LABEL) {
        window
            .destroy()
            .map_err(|error| format!("panel WebView could not be destroyed: {error}"))?;
    }
    Ok(())
}

pub(crate) fn restore_panel_fail_visible<R: Runtime + 'static>(
    app: &AppHandle<R>,
    state: &State<'_, Mutex<IslandState>>,
) -> Vec<String> {
    let signal_ready = set_panel_lifecycle_state(state, true);
    [
        sync_island_visibility_from_values(app, signal_ready, true, true).err(),
        arrange_island_windows(app, true)
            .map_err(|error| error.to_string())
            .err(),
    ]
    .into_iter()
    .flatten()
    .collect()
}

pub(crate) fn rollback_panel_expansion<R: Runtime + 'static>(
    app: &AppHandle<R>,
    state: &State<'_, Mutex<IslandState>>,
    expansion_error: String,
) -> String {
    let destroy_error = destroy_panel_transport(app).err();
    if let Some(destroy_error) = destroy_error {
        let mut rollback_errors = vec![destroy_error];
        rollback_errors.extend(restore_panel_fail_visible(app, state));
        return format!(
            "panel expansion failed: {expansion_error}; surviving panel remains active; rollback failed: {}",
            rollback_errors.join("; ")
        );
    }

    let signal_ready = set_panel_lifecycle_state(state, false);
    let visibility_error =
        sync_island_visibility_from_values(app, signal_ready, false, false).err();
    let arrange_error = arrange_island_windows(app, false)
        .map_err(|error| error.to_string())
        .err();

    let rollback_errors = [visibility_error, arrange_error]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    if rollback_errors.is_empty() {
        format!("panel expansion failed and was rolled back: {expansion_error}")
    } else {
        format!(
            "panel expansion failed: {expansion_error}; rollback failed: {}",
            rollback_errors.join("; ")
        )
    }
}

pub(crate) fn rollback_panel_collapse<R: Runtime + 'static>(
    app: &AppHandle<R>,
    state: &State<'_, Mutex<IslandState>>,
    collapse_error: String,
) -> String {
    let rollback_errors = restore_panel_fail_visible(app, state);

    if rollback_errors.is_empty() {
        format!("panel collapse failed and was rolled back: {collapse_error}")
    } else {
        format!(
            "panel collapse failed: {collapse_error}; rollback failed: {}",
            rollback_errors.join("; ")
        )
    }
}

