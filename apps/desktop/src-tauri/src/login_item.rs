//! Native macOS Launch at Login management via `SMAppService.mainApp`.
//!
//! Uses only Apple's system `ServiceManagement.framework` — no hand-written
//! LaunchAgent plists, and only available when running from an installed `.app`
//! bundle outside a read-only DMG / AppTranslocation mount.
use serde::Serialize;
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::WebviewWindow;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LoginItemStatus {
    Enabled,
    RequiresApproval,
    Disabled,
    Unavailable,
}

#[tauri::command]
pub(crate) async fn get_login_item_status(
    window: WebviewWindow,
) -> Result<LoginItemStatus, &'static str> {
    if window.label() != crate::SETUP_LABEL {
        return Err("use_setup_window");
    }
    #[cfg(target_os = "macos")]
    {
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || mac::current_status(&app))
            .await
            .map_err(|_| "operation_interrupted")?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(LoginItemStatus::Unavailable)
    }
}

#[tauri::command(rename_all = "snake_case")]
pub(crate) async fn set_login_item_enabled(
    window: WebviewWindow,
    enabled: bool,
) -> Result<LoginItemStatus, &'static str> {
    if window.label() != crate::SETUP_LABEL {
        return Err("use_setup_window");
    }
    #[cfg(target_os = "macos")]
    {
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let transition = app.state::<crate::SetupTransitionLock>();
            let _guard = transition.lock();
            mac::set_enabled(&app, enabled)
        })
            .await
            .map_err(|_| "operation_interrupted")?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, enabled);
        Err("unsupported_platform")
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn current_status_for_app(app: &tauri::AppHandle) -> Result<LoginItemStatus, &'static str> {
    mac::current_status(app)
}

#[cfg(target_os = "macos")]
pub(crate) fn unregister_for_uninstall() -> Result<bool, &'static str> {
    mac::unregister_if_active()
}

#[cfg(target_os = "macos")]
mod mac {
    use super::LoginItemStatus;
    use crate::setup;
    use std::{
        env,
        ffi::{c_char, c_void},
        ptr,
    };
    use tauri::AppHandle;

    #[link(name = "ServiceManagement", kind = "framework")]
    unsafe extern "C" {}

    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
        fn objc_getClass(name: *const c_char) -> *const c_void;
        fn sel_registerName(name: *const c_char) -> *const c_void;
        // Objective-C's `objc_msgSend` is polymorphic and must be called at each
        // selector's exact C ABI signature (another module binds a different selector).
        #[allow(clashing_extern_declarations)]
        #[link_name = "objc_msgSend"]
        fn msg_send_id(receiver: *const c_void, sel: *const c_void) -> *const c_void;
        #[allow(clashing_extern_declarations)]
        #[link_name = "objc_msgSend"]
        fn msg_send_isize(receiver: *const c_void, sel: *const c_void) -> isize;
        #[allow(clashing_extern_declarations)]
        #[link_name = "objc_msgSend"]
        fn msg_send_bool_out_err(
            receiver: *const c_void,
            sel: *const c_void,
            error: *mut *const c_void,
        ) -> u8;
    }

    struct AutoreleasePool(*mut c_void);

    impl AutoreleasePool {
        fn push() -> Self {
            // SAFETY: Apple's Objective-C runtime pairs push/pop on the same thread.
            Self(unsafe { objc_autoreleasePoolPush() })
        }
    }

    impl Drop for AutoreleasePool {
        fn drop(&mut self) {
            // SAFETY: `self.0` was returned by `objc_autoreleasePoolPush` on this thread.
            unsafe { objc_autoreleasePoolPop(self.0) };
        }
    }

    fn map_sm_status(raw: isize) -> LoginItemStatus {
        match raw {
            // SMAppServiceStatusNotRegistered (0) | SMAppServiceStatusNotFound (3)
            0 | 3 => LoginItemStatus::Disabled,
            // SMAppServiceStatusEnabled (1)
            1 => LoginItemStatus::Enabled,
            // SMAppServiceStatusRequiresApproval (2)
            2 => LoginItemStatus::RequiresApproval,
            _ => LoginItemStatus::Unavailable,
        }
    }

    fn is_installed_bundle(app: Option<&AppHandle>) -> bool {
        if app.is_some_and(crate::setup_is_running_from_dmg) {
            return false;
        }
        let Ok(exe) = env::current_exe() else {
            return false;
        };
        let Ok(physical) = exe.canonicalize() else {
            return false;
        };
        if exe != physical {
            return false;
        }
        if [&exe, &physical].into_iter().any(|p| {
            setup::is_running_from_dmg_at(p, setup::path_is_on_readonly_volume).unwrap_or(true)
        }) {
            return false;
        }
        setup::app_bundle_root_from_exe(&physical).is_some()
    }

    fn main_app_service() -> Option<*const c_void> {
        // SAFETY: `objc_getClass` and `sel_registerName` accept static C strings.
        // On macOS < 13 where `SMAppService` does not exist, `objc_getClass` returns null.
        let cls = unsafe { objc_getClass(c"SMAppService".as_ptr()) };
        if cls.is_null() {
            return None;
        }
        let sel = unsafe { sel_registerName(c"mainAppService".as_ptr()) };
        let service = unsafe { msg_send_id(cls, sel) };
        (!service.is_null()).then_some(service)
    }

    fn query_service_status(service: *const c_void) -> LoginItemStatus {
        // SAFETY: `service` is a non-null `SMAppService` instance.
        let sel = unsafe { sel_registerName(c"status".as_ptr()) };
        let raw = unsafe { msg_send_isize(service, sel) };
        map_sm_status(raw)
    }

    pub(super) fn current_status(app: &AppHandle) -> Result<LoginItemStatus, &'static str> {
        if !is_installed_bundle(Some(app)) {
            return Ok(LoginItemStatus::Unavailable);
        }
        let _pool = AutoreleasePool::push();
        let Some(service) = main_app_service() else {
            return Ok(LoginItemStatus::Unavailable);
        };
        Ok(query_service_status(service))
    }

    pub(super) fn set_enabled(app: &AppHandle, enabled: bool) -> Result<LoginItemStatus, &'static str> {
        if !is_installed_bundle(Some(app)) {
            return Err("login_item_installed_app_only");
        }
        let _pool = AutoreleasePool::push();
        let service = main_app_service().ok_or("login_item_requires_macos_13")?;
        let before = query_service_status(service);
        if enabled {
            if matches!(before, LoginItemStatus::Enabled | LoginItemStatus::RequiresApproval) {
                return Ok(before);
            }
            let sel = unsafe { sel_registerName(c"registerAndReturnError:".as_ptr()) };
            let mut err: *const c_void = ptr::null();
            let ok = unsafe { msg_send_bool_out_err(service, sel, &mut err) } != 0;
            let after = query_service_status(service);
            if ok || matches!(after, LoginItemStatus::Enabled | LoginItemStatus::RequiresApproval) {
                return Ok(after);
            }
            return Err("login_item_enable_failed");
        }

        if before == LoginItemStatus::Disabled {
            return Ok(LoginItemStatus::Disabled);
        }
        let sel = unsafe { sel_registerName(c"unregisterAndReturnError:".as_ptr()) };
        let mut err: *const c_void = ptr::null();
        let ok = unsafe { msg_send_bool_out_err(service, sel, &mut err) } != 0;
        let after = query_service_status(service);
        if ok || after == LoginItemStatus::Disabled {
            return Ok(after);
        }
        Err("login_item_disable_failed")
    }

    pub(super) fn unregister_if_active() -> Result<bool, &'static str> {
        if !is_installed_bundle(None) {
            return Ok(false);
        }
        let _pool = AutoreleasePool::push();
        let Some(service) = main_app_service() else {
            return Ok(false);
        };
        let before = query_service_status(service);
        if before == LoginItemStatus::Disabled {
            return Ok(false);
        }
        if before == LoginItemStatus::Unavailable {
            return Err("remove_login_item_manually");
        }
        let sel = unsafe { sel_registerName(c"unregisterAndReturnError:".as_ptr()) };
        let mut err: *const c_void = ptr::null();
        let _ = unsafe { msg_send_bool_out_err(service, sel, &mut err) };
        let after = query_service_status(service);
        if after == LoginItemStatus::Disabled {
            Ok(true)
        } else {
            Err("remove_login_item_manually")
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn maps_sm_app_service_status_codes_cleanly() {
            assert_eq!(map_sm_status(0), LoginItemStatus::Disabled);
            assert_eq!(map_sm_status(1), LoginItemStatus::Enabled);
            assert_eq!(map_sm_status(2), LoginItemStatus::RequiresApproval);
            assert_eq!(map_sm_status(3), LoginItemStatus::Disabled);
            assert_eq!(map_sm_status(99), LoginItemStatus::Unavailable);
            assert_eq!(map_sm_status(-1), LoginItemStatus::Unavailable);
        }

        #[test]
        fn unbundled_test_binary_reports_not_installed_and_uninstall_is_noop() {
            assert!(!is_installed_bundle(None));
            assert_eq!(unregister_if_active(), Ok(false));
        }
    }
}
