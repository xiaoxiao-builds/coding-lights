//! macOS `NSWorkspace` application-activation and system-wake observers.

#![cfg(target_os = "macos")]

use crate::embedded_runtime::EmbeddedRuntime;
use crate::setup;
use crate::setup_is_ready;
use coding_lights_core::hosts::BuiltinHostLane;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime};

pub(crate) fn monitored_lane_for_bundle_id(bundle_id: &str) -> Option<&'static str> {
    match bundle_id {
        "com.openai.codex" | "com.openai.chat" => Some("codex"),
        "com.todesktop.230313mzl4w4u92" => Some("grok-build"),
        "com.anthropic.claudefordesktop" => Some("claude"),
        "com.google.antigravity" => Some("antigravity"),
        _ => None,
    }
}

pub(crate) fn foreground_nudge_on_activate(bundle_id: &str) -> bool {
    matches!(
        bundle_id,
        "com.apple.Terminal" | "com.googlecode.iterm2" | "com.todesktop.230313mzl4w4u92"
    )
}

pub(crate) fn sync_monitored_app_lifecycle_observer<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        use block2::RcBlock;
        use objc2_app_kit::{
            NSRunningApplication, NSWorkspace, NSWorkspaceApplicationKey,
            NSWorkspaceDidActivateApplicationNotification,
            NSWorkspaceDidLaunchApplicationNotification,
            NSWorkspaceDidTerminateApplicationNotification,
        };
        use objc2_foundation::NSNotification;
        use std::cell::RefCell;

        thread_local! {
            static OBSERVER_CLEANUPS: RefCell<Vec<Box<dyn FnOnce()>>> =
                const { RefCell::new(Vec::new()) };
        }

        OBSERVER_CLEANUPS.with(|cell| {
            let mut cleanups = cell.borrow_mut();
            if !enabled {
                for cleanup in cleanups.drain(..) {
                    cleanup();
                }
                return;
            }
            if !cleanups.is_empty() {
                return;
            }
            let center = NSWorkspace::sharedWorkspace().notificationCenter();
            let app = app_for_main.clone();
            let handler = RcBlock::new(move |notification: std::ptr::NonNull<NSNotification>| {
                let (name, running_app) = unsafe {
                    let note = notification.as_ref();
                    (
                        note.name().to_string(),
                        note.userInfo()
                            .and_then(|info| info.objectForKey(NSWorkspaceApplicationKey)),
                    )
                };
                let Some(bundle_id) = running_app
                    .as_ref()
                    .and_then(|value| value.downcast_ref::<NSRunningApplication>())
                    .and_then(|app| app.bundleIdentifier())
                    .map(|id| id.to_string())
                else {
                    return;
                };
                let is_activate = unsafe {
                    name == NSWorkspaceDidActivateApplicationNotification.to_string()
                };
                if is_activate && foreground_nudge_on_activate(&bundle_id) && setup_is_ready(&app) {
                    if let Some(rt) = app.try_state::<EmbeddedRuntime>() {
                        rt.wake_foreground_observer();
                    }
                }
                if let Some(lane_str) = monitored_lane_for_bundle_id(&bundle_id) {
                    let allowed = app
                        .try_state::<Mutex<setup::SetupStatus>>()
                        .and_then(|state| state.lock().ok().map(|s| s.allows_lane(lane_str)))
                        .unwrap_or(false);
                    if allowed {
                        if let Some(lane) = BuiltinHostLane::from_lane_str(lane_str) {
                            if let Some(rt) = app.try_state::<EmbeddedRuntime>() {
                                rt.wake_lane(lane);
                            }
                        }
                    }
                }
            });
            unsafe {
                for name in [
                    NSWorkspaceDidActivateApplicationNotification,
                    NSWorkspaceDidLaunchApplicationNotification,
                    NSWorkspaceDidTerminateApplicationNotification,
                ] {
                    let observer = center.addObserverForName_object_queue_usingBlock(
                        Some(name),
                        None,
                        None,
                        &handler,
                    );
                    cleanups.push(Box::new(move || {
                        NSWorkspace::sharedWorkspace()
                            .notificationCenter()
                            .removeObserver(observer.as_ref());
                    }));
                }
            }
        });
    });
}

/// Separate macOS `NSWorkspaceDidWakeNotification` observer (independent of
/// `NSRunningApplication` lifecycle notifications) that directly triggers `wake_all_enabled_lanes`.
pub(crate) fn sync_system_wake_observer<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        use block2::RcBlock;
        use objc2_app_kit::{NSWorkspace, NSWorkspaceDidWakeNotification};
        use objc2_foundation::NSNotification;
        use std::cell::RefCell;

        thread_local! {
            static WAKE_CLEANUP: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
        }

        WAKE_CLEANUP.with(|cell| {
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
            let center = NSWorkspace::sharedWorkspace().notificationCenter();
            let app = app_for_main.clone();
            let handler = RcBlock::new(move |_notification: std::ptr::NonNull<NSNotification>| {
                if setup_is_ready(&app) {
                    if let Some(rt) = app.try_state::<EmbeddedRuntime>() {
                        rt.wake_all_enabled_lanes();
                    }
                }
            });
            let observer = unsafe {
                center.addObserverForName_object_queue_usingBlock(
                    Some(NSWorkspaceDidWakeNotification),
                    None,
                    None,
                    &handler,
                )
            };
            *slot = Some(Box::new(move || unsafe {
                NSWorkspace::sharedWorkspace()
                    .notificationCenter()
                    .removeObserver(observer.as_ref());
            }));
        });
    });
}

