use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::Path,
    sync::Mutex,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, WebviewWindow};

pub(crate) const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub(crate) const RELEASES_PAGE_URL: &str =
    "https://github.com/xiaoxiao-builds/coding-lights/releases/latest";
const UPDATE_SETTINGS_FILE: &str = "update-settings.json";
const AUTO_CHECK_INITIAL_DELAY: Duration = Duration::from_secs(15);
const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
#[cfg(target_os = "macos")]
const MAX_RELEASE_JSON_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct UpdateSettings {
    auto_check: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct UpdateStatus {
    pub(crate) current_version: String,
    pub(crate) latest_version: Option<String>,
    pub(crate) update_available: bool,
    pub(crate) auto_check: bool,
    pub(crate) checking: bool,
    pub(crate) last_error: Option<String>,
    pub(crate) checked_at_ms: Option<u64>,
    pub(crate) releases_url: &'static str,
}

impl UpdateStatus {
    fn new(auto_check: bool) -> Self {
        Self {
            current_version: CURRENT_VERSION.to_string(),
            latest_version: None,
            update_available: false,
            auto_check,
            checking: false,
            last_error: None,
            checked_at_ms: None,
            releases_url: RELEASES_PAGE_URL,
        }
    }
}

pub(crate) struct UpdateState {
    status: Mutex<UpdateStatus>,
    check_lock: Mutex<()>,
}

impl UpdateState {
    pub(crate) fn load(running_from_dmg: bool) -> Self {
        let auto_check = if running_from_dmg {
            false
        } else {
            load_settings_default()
        };
        Self {
            status: Mutex::new(UpdateStatus::new(auto_check)),
            check_lock: Mutex::new(()),
        }
    }

    fn snapshot(&self) -> UpdateStatus {
        self.status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn parse_semver(raw: &str) -> Option<(u32, u32, u32)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return None;
    }
    let bare = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let mut parts = bare.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub(crate) fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver(current), parse_semver(candidate)) {
        (Some(cur), Some(next)) => next > cur,
        _ => false,
    }
}

pub(crate) fn extract_latest_tag(json_bytes: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(json_bytes).ok()?;
    let tag = value.get("tag_name")?.as_str()?;
    let (major, minor, patch) = parse_semver(tag)?;
    Some(format!("v{major}.{minor}.{patch}"))
}

fn read_settings_at(support: &Path) -> UpdateSettings {
    let path = support.join(UPDATE_SETTINGS_FILE);
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<UpdateSettings>(&raw).ok())
        .unwrap_or_default()
}

fn write_settings_at(support: &Path, settings: &UpdateSettings) -> Result<(), String> {
    #[cfg(unix)]
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    if !support.exists() {
        fs::create_dir_all(support).map_err(|_| "update settings directory unavailable".to_string())?;
        #[cfg(unix)]
        let _ = fs::set_permissions(support, fs::Permissions::from_mode(0o700));
    }
    let path = support.join(UPDATE_SETTINGS_FILE);
    let tmp = support.join(format!(".{UPDATE_SETTINGS_FILE}.tmp.{}", std::process::id()));
    let payload =
        serde_json::to_vec(settings).map_err(|_| "failed to encode update settings".to_string())?;
    let write_res = (|| -> Result<(), String> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut file = opts
            .open(&tmp)
            .map_err(|_| "failed to stage update settings".to_string())?;
        file.write_all(&payload)
            .and_then(|_| file.sync_all())
            .map_err(|_| "failed to write update settings".to_string())?;
        drop(file);
        fs::rename(&tmp, &path).map_err(|_| "failed to save update settings".to_string())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

fn load_settings_default() -> bool {
    crate::coding_lights_app_support_dir()
        .map(|support| read_settings_at(&support).auto_check)
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn fetch_latest_release_tag() -> Result<String, String> {
    use std::process::{Command, Stdio};

    let output = Command::new("/usr/bin/curl")
        .args([
            "-q",
            "-fsSL",
            "--max-time",
            "6",
            "-H",
            "Accept: application/json",
            "-H",
            "User-Agent: CodingLights",
            RELEASES_PAGE_URL,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| "check_failed".to_string())?;
    if !output.status.success() || output.stdout.len() > MAX_RELEASE_JSON_BYTES {
        return Err("check_failed".to_string());
    }
    extract_latest_tag(&output.stdout).ok_or_else(|| "check_failed".to_string())
}

#[cfg(not(target_os = "macos"))]
fn fetch_latest_release_tag() -> Result<String, String> {
    Err("unsupported".to_string())
}

fn perform_check<R: Runtime>(app: &AppHandle<R>, manual: bool) -> UpdateStatus {
    let state = app.state::<UpdateState>();
    let _guard = state
        .check_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    {
        let mut status = state
            .status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        status.checking = true;
        if manual {
            status.last_error = None;
        }
    }
    let _ = app.emit("update-status-changed", state.snapshot());

    let result = fetch_latest_release_tag();
    let updated = {
        let mut status = state
            .status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        status.checking = false;
        match result {
            Ok(tag) => {
                status.update_available = is_newer_version(&status.current_version, &tag);
                status.latest_version = Some(tag);
                status.last_error = None;
                status.checked_at_ms = Some(now_ms());
            }
            Err(code) => {
                if manual {
                    status.last_error = Some(code);
                }
            }
        }
        status.clone()
    };
    let _ = app.emit("update-status-changed", &updated);
    updated
}

pub(crate) fn start_auto_update_checker<R: Runtime + 'static>(
    app: AppHandle<R>,
    bundled_app: bool,
    running_from_dmg: bool,
) {
    if !bundled_app || running_from_dmg {
        return;
    }
    thread::spawn(move || {
        thread::sleep(AUTO_CHECK_INITIAL_DELAY);
        loop {
            let should_check = crate::setup_is_ready(&app)
                && app
                    .try_state::<UpdateState>()
                    .is_some_and(|state| state.snapshot().auto_check);
            if should_check {
                let _ = perform_check(&app, false);
            }
            thread::sleep(AUTO_CHECK_INTERVAL);
        }
    });
}

fn allowed_window(window: &WebviewWindow) -> bool {
    matches!(window.label(), crate::SETUP_LABEL | crate::PANEL_LABEL)
}

#[tauri::command]
pub(crate) fn get_update_status(
    window: WebviewWindow,
    state: State<'_, UpdateState>,
) -> Result<UpdateStatus, String> {
    if !allowed_window(&window) {
        return Err("update status requires the setup or panel window".into());
    }
    Ok(state.snapshot())
}

#[tauri::command]
pub(crate) fn set_auto_update_check(
    app: AppHandle,
    window: WebviewWindow,
    enabled: bool,
) -> Result<UpdateStatus, String> {
    if !allowed_window(&window) {
        return Err("update settings require the setup or panel window".into());
    }
    if !crate::setup_is_bundled_app(&app) || crate::setup_is_running_from_dmg(&app) {
        return Err("update checks are only available in installed app builds".into());
    }
    let support = crate::coding_lights_app_support_dir()?;
    write_settings_at(&support, &UpdateSettings { auto_check: enabled })?;
    let state = app.state::<UpdateState>();
    let updated = {
        let mut status = state
            .status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        status.auto_check = enabled;
        status.clone()
    };
    let _ = app.emit("update-status-changed", &updated);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn check_for_updates(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<UpdateStatus, String> {
    if !allowed_window(&window) {
        return Err("update check requires the setup or panel window".into());
    }
    if !crate::setup_is_bundled_app(&app) || crate::setup_is_running_from_dmg(&app) {
        return Err("update checks are only available in installed app builds".into());
    }
    tauri::async_runtime::spawn_blocking(move || perform_check(&app, true))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) fn open_releases_page(window: WebviewWindow) -> Result<(), String> {
    if !allowed_window(&window) {
        return Err("opening releases requires the setup or panel window".into());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg(RELEASES_PAGE_URL)
            .status()
            .map_err(|_| "failed to open releases page".to_string())
            .and_then(|status| {
                if status.success() {
                    Ok(())
                } else {
                    Err("failed to open releases page".to_string())
                }
            })
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("opening releases is only supported on macOS".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn semver_parsing_and_comparison_reject_malformed_tags() {
        assert_eq!(parse_semver("0.1.0"), Some((0, 1, 0)));
        assert_eq!(parse_semver("v0.2.1"), Some((0, 2, 1)));
        assert_eq!(parse_semver("V1.10.0"), Some((1, 10, 0)));
        for bad in ["", "v1.0", "v1.0.0-beta.1", "v1.0.0.1", "https://evil.example", "v1.x.0"] {
            assert_eq!(parse_semver(bad), None, "{bad}");
        }
        assert!(is_newer_version("0.1.0", "v0.1.1"));
        assert!(is_newer_version("0.1.0", "v0.2.0"));
        assert!(is_newer_version("0.1.0", "v1.0.0"));
        assert!(is_newer_version("1.0.0", "v1.0.1"));
        assert!(is_newer_version("1.0.0", "v1.1.0"));
        assert!(!is_newer_version("1.0.0", "v1.0.0"));
        assert!(!is_newer_version("1.0.0", "v0.9.9"));
        assert!(!is_newer_version("0.1.0", "v0.1.0"));
        assert!(!is_newer_version("0.2.0", "v0.1.9"));
        assert!(!is_newer_version("0.1.0", "v0.2.0-rc1"));
    }

    #[test]
    fn extract_latest_tag_reads_only_valid_release_semver() {
        assert_eq!(
            extract_latest_tag(br#"{"id":1,"tag_name":"v0.2.3","html_url":"ignored"}"#),
            Some("v0.2.3".to_string())
        );
        assert_eq!(extract_latest_tag(br#"{"tag_name":"v0.2.3-rc.1"}"#), None);
        assert_eq!(extract_latest_tag(br#"{"tag_name":"bad"}"#), None);
        assert_eq!(extract_latest_tag(b"not-json"), None);
    }

    #[test]
    fn update_settings_round_trip_and_default_false() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!(
            "coding-lights-update-settings-{}-{nanos}",
            std::process::id()
        ));
        assert!(!read_settings_at(&dir).auto_check);
        write_settings_at(&dir, &UpdateSettings { auto_check: true }).unwrap();
        assert!(read_settings_at(&dir).auto_check);
        write_settings_at(&dir, &UpdateSettings { auto_check: false }).unwrap();
        assert!(!read_settings_at(&dir).auto_check);
        let _ = fs::remove_dir_all(dir);
    }
}
