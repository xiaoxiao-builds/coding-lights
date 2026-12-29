use serde::{Deserialize, Serialize};

#[cfg(target_os = "macos")]
use std::{
    collections::HashSet,
    env,
    ffi::CString,
    fs,
    path::{Path, PathBuf},
};

#[cfg(target_os = "macos")]
pub(crate) const CONNECTIONS_FILE: &str = "connections.json";
#[cfg(target_os = "macos")]
pub(crate) const CONNECTIONS_SCHEMA_VERSION: u8 = 1;
#[cfg(target_os = "macos")]
const CONNECTIONS_MAX_BYTES: u64 = 64 * 1024;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SetupState {
    NeedsSetup,
    Ready,
    CorruptConfig,
    RunningFromDmg,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ManagedHost {
    Claude,
    Codex,
    Antigravity,
    GrokBuild,
}

#[cfg(target_os = "macos")]
impl ManagedHost {
    pub(crate) const ALL: [Self; 4] = [
        Self::Claude,
        Self::Codex,
        Self::Antigravity,
        Self::GrokBuild,
    ];

    pub(crate) const fn as_lane(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::GrokBuild => "grok-build",
        }
    }

    pub(crate) const fn relative_settings_file(self) -> &'static str {
        match self {
            Self::Claude => ".claude/settings.json",
            Self::Codex => ".codex/hooks.json",
            Self::Antigravity => ".gemini/config/hooks.json",
            Self::GrokBuild => ".cursor/hooks.json",
        }
    }

    pub(crate) const fn display_settings_file(self) -> &'static str {
        match self {
            Self::Claude => "~/.claude/settings.json",
            Self::Codex => "~/.codex/hooks.json",
            Self::Antigravity => "~/.gemini/config/hooks.json",
            Self::GrokBuild => "~/.cursor/hooks.json",
        }
    }

    pub(crate) const fn supports_quota(self) -> bool {
        !matches!(self, Self::GrokBuild)
    }

    #[cfg(test)]
    pub(crate) fn is_reserved_connector_label(label: &str) -> bool {
        coding_lights_core::connector::is_reserved_connector_label(label)
    }
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HostAccessPolicy {
    /// Local source development (prior to `connections.json`): monitor all supported lanes.
    AllLanes,
    /// Explicit per-host authorization from `connections.json`: monitor, wake,
    /// and acquire leases ONLY for the listed hosts.
    Restricted(Vec<ManagedHost>),
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct CustomConnectorInfo {
    pub(crate) id: String,
    pub(crate) name: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct SetupStatus {
    pub(crate) state: SetupState,
    pub(crate) enabled_hosts: Vec<ManagedHost>,
    pub(crate) custom_connectors: Vec<CustomConnectorInfo>,
    pub(crate) bundled_app: bool,
    pub(crate) detail: Option<String>,
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ConnectionsFile {
    pub(crate) schema_version: u8,
    pub(crate) enabled_hosts: Vec<ManagedHost>,
}

impl SetupStatus {
    pub(crate) fn dev_ready() -> Self {
        Self {
            state: SetupState::Ready,
            enabled_hosts: Vec::new(),
            custom_connectors: Vec::new(),
            bundled_app: false,
            detail: None,
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub(crate) fn external_runtime_ready(official: bool) -> Self {
        Self {
            state: SetupState::Ready,
            enabled_hosts: Vec::new(),
            custom_connectors: Vec::new(),
            bundled_app: official,
            detail: Some("external-runtime".to_string()),
        }
    }

    #[cfg(target_os = "macos")]
    fn corrupt(enabled_hosts: Vec<ManagedHost>, detail: impl Into<String>) -> Self {
        Self {
            state: SetupState::CorruptConfig,
            enabled_hosts,
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: Some(detail.into()),
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn host_access_policy(&self) -> Option<HostAccessPolicy> {
        if self.state != SetupState::Ready {
            return None;
        }
        if !self.bundled_app && self.enabled_hosts.is_empty() && self.custom_connectors.is_empty() {
            return Some(HostAccessPolicy::AllLanes);
        }
        if self.enabled_hosts.is_empty() && self.custom_connectors.is_empty() {
            return None;
        }
        Some(HostAccessPolicy::Restricted(self.enabled_hosts.clone()))
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn allows_builtin_lanes(&self) -> bool {
        match self.host_access_policy() {
            Some(HostAccessPolicy::AllLanes) => true,
            Some(HostAccessPolicy::Restricted(hosts)) => !hosts.is_empty(),
            None => false,
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn allows_lane(&self, lane: &str) -> bool {
        match self.host_access_policy() {
            Some(HostAccessPolicy::AllLanes) => true,
            Some(HostAccessPolicy::Restricted(hosts)) => {
                hosts.iter().any(|host| host.as_lane() == lane)
            }
            None => false,
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn app_bundle_root_from_exe(exe_path: &Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent().filter(|p| p.ends_with("Contents/MacOS"))?;
    let contents_dir = macos_dir.parent()?;
    let app_dir = contents_dir
        .parent()
        .filter(|app| app.extension() == Some(std::ffi::OsStr::new("app")))?;
    Some(app_dir.to_path_buf())
}

#[cfg(target_os = "macos")]
pub(crate) fn is_running_from_dmg_at(
    exe_path: &Path,
    is_readonly_volume: impl Fn(&Path) -> Result<bool, String>,
) -> Result<bool, String> {
    let has_translocation = exe_path
        .components()
        .any(|component| component.as_os_str() == "AppTranslocation");
    if has_translocation {
        return Ok(true);
    }
    let Some(app_root) = app_bundle_root_from_exe(exe_path) else {
        return Ok(false);
    };
    is_readonly_volume(&app_root)
}

#[cfg(target_os = "macos")]
pub(crate) fn path_is_on_readonly_volume(path: &Path) -> Result<bool, String> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "application path contains invalid byte".to_string())?;
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    let result = unsafe { libc::statfs(c_path.as_ptr(), &mut stat) };
    if result != 0 {
        return Err("application volume status is unavailable".to_string());
    }
    Ok((stat.f_flags & (libc::MNT_RDONLY as u32)) != 0)
}

#[cfg(target_os = "macos")]
pub(crate) fn parse_connections_json(raw: &str) -> Result<Vec<ManagedHost>, String> {
    // Reject non-object sequence encodings (`[1, ["codex"]]`), floats (`1.0`),
    // and non-string enum representations (`[{"codex": null}]`) before struct
    // deserialization (which also enforces `deny_unknown_fields` and rejects
    // duplicate object keys).
    let value = crate::runtime_config::parse_strict_json_value(raw)
        .map_err(|_| "invalid connections configuration".to_string())?;
    let Some(obj) = value.as_object() else {
        return Err("connections configuration must be a JSON object".to_string());
    };
    if obj.len() != 2 {
        return Err("invalid connections configuration fields".to_string());
    }
    if obj.get("schema_version").and_then(serde_json::Value::as_u64)
        != Some(u64::from(CONNECTIONS_SCHEMA_VERSION))
    {
        return Err("unsupported connections schema version".to_string());
    }
    let Some(host_items) = obj.get("enabled_hosts").and_then(serde_json::Value::as_array) else {
        return Err("invalid enabled_hosts field".to_string());
    };
    if !host_items.iter().all(serde_json::Value::is_string) {
        return Err("enabled_hosts must contain only host name strings".to_string());
    }

    let parsed: ConnectionsFile =
        serde_json::from_str(raw).map_err(|_| "invalid connections configuration".to_string())?;
    if parsed.schema_version != CONNECTIONS_SCHEMA_VERSION {
        return Err("unsupported connections schema version".to_string());
    }
    let mut seen = HashSet::with_capacity(parsed.enabled_hosts.len());
    let mut hosts = Vec::with_capacity(parsed.enabled_hosts.len());
    for host in parsed.enabled_hosts {
        if !seen.insert(host) {
            return Err("duplicate host in connections configuration".to_string());
        }
        hosts.push(host);
    }
    hosts.sort();
    Ok(hosts)
}

#[cfg(all(test, target_os = "macos"))]
fn parse_custom_connector(expected_id: &str, raw: &str) -> Option<CustomConnectorInfo> {
    let manifest = coding_lights_os_lite::connectors::parse_connector(raw).ok()?;
    (manifest.id == expected_id).then_some(CustomConnectorInfo {
        id: manifest.id,
        name: manifest.name,
    })
}

#[cfg(target_os = "macos")]
fn is_strict_private_dir(path: &Path) -> bool {
    coding_lights_os_lite::connectors::is_strict_private_dir(path)
}

#[cfg(target_os = "macos")]
pub(crate) fn scan_verified_custom_connectors(
    support: &Path,
) -> Vec<(CustomConnectorInfo, Vec<u8>)> {
    coding_lights_os_lite::connectors::scan_verified_custom_connectors(support)
        .into_iter()
        .map(|entry| {
            (
                CustomConnectorInfo {
                    id: entry.manifest.id,
                    name: entry.manifest.name,
                },
                entry.raw_bytes,
            )
        })
        .collect()
}

#[cfg(target_os = "macos")]
pub(crate) fn list_verified_custom_connectors(support: &Path) -> Vec<CustomConnectorInfo> {
    scan_verified_custom_connectors(support)
        .into_iter()
        .map(|(info, _)| info)
        .collect()
}

/// Fail-closed check used by uninstall preview/reporting and dev-mode gating: returns true
/// whenever `support/connectors` holds any entry, has unsafe permissions, or cannot be verified cleanly empty.
#[cfg(target_os = "macos")]
pub(crate) fn has_any_custom_connector_entries(support: &Path) -> bool {
    coding_lights_os_lite::connectors::has_any_custom_connector_entries(support)
}

/// Snapshot raw connector file bytes (sorted by filename) so any addition, edit,
/// or removal in `support/connectors` forces daemon reconfiguration on Re-check.
#[cfg(all(test, target_os = "macos"))]
pub(crate) fn custom_connector_fingerprints(support: &Path) -> Vec<(String, Vec<u8>)> {
    use coding_lights_core::connector::{CONNECTOR_LIMIT, CONNECTOR_SUFFIX};
    if !is_strict_private_dir(support) {
        return Vec::new();
    }
    let connectors_dir = support.join("connectors");
    if !is_strict_private_dir(&connectors_dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&connectors_dir) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.ends_with(CONNECTOR_SUFFIX) {
            continue;
        }
        names.push(name_str.to_string());
    }
    names.sort();
    names.truncate(CONNECTOR_LIMIT + 1);
    names
        .into_iter()
        .map(|name| {
            let path = connectors_dir.join(&name);
            let bytes = crate::runtime_config::read_strict_rw_private_file(&path, CONNECTIONS_MAX_BYTES)
                .ok()
                .flatten()
                .map(String::into_bytes)
                .unwrap_or_default();
            (name, bytes)
        })
        .collect()
}

#[cfg(target_os = "macos")]
pub(crate) fn evaluate_setup_at(
    bundled_app: bool,
    running_from_dmg: bool,
    support: &Path,
) -> SetupStatus {
    if !bundled_app && !running_from_dmg {
        // A checkout defaults to all lanes only until the first explicit built-in
        // or custom connector authorization exists. Once `connectors/` holds any entry
        // or has unsafe permissions, never escalate back to AllLanes when validation fails.
        if matches!(fs::symlink_metadata(support.join(CONNECTIONS_FILE)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound)
            && !has_any_custom_connector_entries(support)
        {
            return SetupStatus::dev_ready();
        }
        let mut status = evaluate_setup_at(true, false, support);
        status.bundled_app = false;
        return status;
    }
    if running_from_dmg {
        return SetupStatus {
            state: SetupState::RunningFromDmg,
            enabled_hosts: Vec::new(),
            custom_connectors: Vec::new(),
            bundled_app: true,
            detail: Some("application is running from a mounted disk image".to_string()),
        };
    }

    match crate::runtime_config::private_support_dir_is_safe(support) {
        Ok(true) => {}
        Ok(false) => {
            return SetupStatus::corrupt(Vec::new(), "support directory permissions are unsafe");
        }
        Err(detail) => {
            return SetupStatus::corrupt(Vec::new(), detail);
        }
    }

    let custom_connectors = list_verified_custom_connectors(support);
    let connections_path = support.join(CONNECTIONS_FILE);
    match crate::runtime_config::read_strict_private_file(&connections_path, CONNECTIONS_MAX_BYTES)
    {
        Err(detail) => SetupStatus::corrupt(Vec::new(), detail),
        Ok(Some(raw)) => match parse_connections_json(&raw) {
            Err(detail) => SetupStatus::corrupt(Vec::new(), detail),
            Ok(enabled_hosts) if enabled_hosts.is_empty() && custom_connectors.is_empty() => {
                SetupStatus {
                    state: SetupState::NeedsSetup,
                    enabled_hosts,
                    custom_connectors,
                    bundled_app: true,
                    detail: None,
                }
            }
            Ok(enabled_hosts) => SetupStatus {
                state: SetupState::Ready,
                enabled_hosts,
                custom_connectors,
                bundled_app: true,
                detail: None,
            },
        },
        Ok(None) if !custom_connectors.is_empty() => SetupStatus {
            state: SetupState::Ready,
            enabled_hosts: Vec::new(),
            custom_connectors,
            bundled_app: true,
            detail: None,
        },
        Ok(None) => SetupStatus {
            state: SetupState::NeedsSetup,
            enabled_hosts: Vec::new(),
            custom_connectors,
            bundled_app: true,
            detail: None,
        },
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn evaluate_setup_from_exe(
    official: bool,
    exe_path: Option<&Path>,
    canonical_exe: Option<&Path>,
    is_readonly_volume: impl Fn(&Path) -> Result<bool, String>,
    resolve_support: impl FnOnce() -> Result<PathBuf, String>,
    validate_backend_env: impl FnOnce(&Path) -> Result<(), String>,
) -> SetupStatus {
    let Some(exe_path) = exe_path else {
        return SetupStatus::corrupt(Vec::new(), "application executable path is unavailable");
    };

    let app_root = app_bundle_root_from_exe(exe_path);
    let canonical_app_root = canonical_exe.and_then(app_bundle_root_from_exe);
    let in_app_bundle = app_root.is_some() || canonical_app_root.is_some();

    // Only genuine non-official checkout builds running outside an `.app` bundle
    // may enter local source development mode. Official builds and `.app` bundles
    // never fall back to dev_ready().
    if !official && !in_app_bundle {
        return match resolve_support() {
            Ok(support) => evaluate_setup_at(false, false, &support),
            Err(_) => SetupStatus::dev_ready(),
        };
    }

    let primary_dmg = match is_running_from_dmg_at(exe_path, &is_readonly_volume) {
        Ok(flag) => flag,
        Err(detail) => return SetupStatus::corrupt(Vec::new(), detail),
    };
    let canonical_dmg = match canonical_exe {
        Some(path) => match is_running_from_dmg_at(path, &is_readonly_volume) {
            Ok(flag) => flag,
            Err(detail) => return SetupStatus::corrupt(Vec::new(), detail),
        },
        None => false,
    };
    if primary_dmg || canonical_dmg {
        return evaluate_setup_at(true, true, Path::new("/"));
    }

    let Some(bundle_root) = app_root.as_ref().or(canonical_app_root.as_ref()) else {
        return SetupStatus::corrupt(Vec::new(), "bundled application runtime is missing");
    };
    let runtime_root = bundle_root.join("Contents/Resources/runtime");
    if let Err(detail) = crate::bundle::validate_bundled_runtime_dir(&runtime_root) {
        return SetupStatus::corrupt(Vec::new(), detail);
    }

    match resolve_support() {
        Ok(support) => {
            if let Err(detail) = validate_backend_env(&support) {
                return SetupStatus::corrupt(Vec::new(), detail);
            }
            evaluate_setup_at(true, false, &support)
        }
        Err(detail) => SetupStatus::corrupt(Vec::new(), detail),
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn evaluate_current_setup(official: bool) -> SetupStatus {
    let exe_path = env::current_exe().ok();
    let canonical_exe = exe_path
        .as_deref()
        .map(|path| fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()));
    evaluate_setup_from_exe(
        official,
        exe_path.as_deref(),
        canonical_exe.as_deref(),
        path_is_on_readonly_volume,
        crate::coding_lights_app_support_dir,
        |support| crate::bundle::validate_backend_env_and_paths(support).map(|_| ()),
    )
}

#[cfg(target_os = "macos")]
const MANAGED_HELPER_DIR: &str = "native-hook-bin";
#[cfg(target_os = "macos")]
const MANAGED_HELPER_NAME: &str = "coding-lights-native-helper";
#[cfg(target_os = "macos")]
const MAX_HELPER_SYNC_BYTES: u64 = 128 * 1024 * 1024;

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HelperSyncOutcome {
    AlreadyCurrent,
    Updated,
    SkippedActiveTransaction,
    SkippedUnsafeTarget,
    SkippedInvalidBundle,
}

#[cfg(target_os = "macos")]
fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    unsafe extern "C" {
        fn CC_SHA256(data: *const libc::c_void, len: u32, output: *mut u8) -> *mut u8;
    }
    let mut out = [0u8; 32];
    unsafe { CC_SHA256(bytes.as_ptr().cast(), bytes.len() as u32, out.as_mut_ptr()) };
    let mut hex = String::with_capacity(64);
    for byte in out {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// Automatically refresh the product-owned managed helper inside App Support on startup
/// when a bundled app has authorized built-in hosts. Never touches any host settings file
/// (`~/.claude`, `~/.codex`, `~/.cursor`, `~/.gemini`) and never blocks startup on error.
#[cfg(target_os = "macos")]
pub(crate) fn sync_managed_native_helper_at(
    bundled_helper: &Path,
    approved_digest: &str,
    support: &Path,
) -> Result<HelperSyncOutcome, String> {
    use std::io::Write as _;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

    if !is_strict_private_dir(support) {
        return Ok(HelperSyncOutcome::SkippedUnsafeTarget);
    }
    if support.join("connection-transactions/active").exists() {
        return Ok(HelperSyncOutcome::SkippedActiveTransaction);
    }

    let source_meta = fs::symlink_metadata(bundled_helper)
        .map_err(|_| "bundled native helper is unavailable".to_string())?;
    if !source_meta.file_type().is_file()
        || source_meta.len() == 0
        || source_meta.len() > MAX_HELPER_SYNC_BYTES
    {
        return Ok(HelperSyncOutcome::SkippedInvalidBundle);
    }
    let bundled_bytes =
        fs::read(bundled_helper).map_err(|_| "bundled native helper is unreadable".to_string())?;
    if sha256_hex(&bundled_bytes) != approved_digest {
        return Ok(HelperSyncOutcome::SkippedInvalidBundle);
    }

    let bin_dir = support.join(MANAGED_HELPER_DIR);
    match fs::symlink_metadata(&bin_dir) {
        Ok(_) => {
            if !is_strict_private_dir(&bin_dir) {
                return Ok(HelperSyncOutcome::SkippedUnsafeTarget);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(&bin_dir)
                .map_err(|_| "managed helper directory creation failed".to_string())?;
            fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o700))
                .map_err(|_| "managed helper directory permissions failed".to_string())?;
        }
        Err(_) => return Ok(HelperSyncOutcome::SkippedUnsafeTarget),
    }

    let dest = bin_dir.join(MANAGED_HELPER_NAME);
    match fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                return Ok(HelperSyncOutcome::SkippedUnsafeTarget);
            }
            if (meta.mode() & 0o7777) == 0o500
                && meta.len() == bundled_bytes.len() as u64
                && fs::read(&dest).is_ok_and(|current| sha256_hex(&current) == approved_digest)
            {
                return Ok(HelperSyncOutcome::AlreadyCurrent);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Ok(HelperSyncOutcome::SkippedUnsafeTarget),
    }

    let tmp = bin_dir.join(format!(".{MANAGED_HELPER_NAME}.tmp.{}", std::process::id()));
    let write_result = (|| -> Result<(), String> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|_| "failed to stage managed helper".to_string())?;
        file.write_all(&bundled_bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| "failed to write managed helper".to_string())?;
        drop(file);
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o500))
            .map_err(|_| "failed to protect managed helper".to_string())?;
        fs::rename(&tmp, &dest).map_err(|_| "failed to replace managed helper".to_string())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    Ok(HelperSyncOutcome::Updated)
}

#[cfg(target_os = "macos")]
pub(crate) fn sync_managed_native_helper_on_startup(status: &SetupStatus) {
    if status.state != SetupState::Ready || !status.bundled_app || status.enabled_hosts.is_empty() {
        return;
    }
    let Some(exe) = env::current_exe().ok() else {
        return;
    };
    let canonical = fs::canonicalize(&exe).unwrap_or(exe);
    let Some(bundle) = app_bundle_root_from_exe(&canonical) else {
        return;
    };
    let runtime_root = bundle.join("Contents/Resources/runtime");
    let Ok((bundled_helper, approved_digest)) =
        crate::bundle::validate_bundled_runtime_dir(&runtime_root)
    else {
        return;
    };
    let Ok(support) = crate::coding_lights_app_support_dir() else {
        return;
    };
    let _ = sync_managed_native_helper_at(&bundled_helper, &approved_digest, &support);
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn evaluate_current_setup(official: bool) -> SetupStatus {
    if official {
        SetupStatus::external_runtime_ready(true)
    } else {
        SetupStatus::dev_ready()
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!(
            "coding-lights-setup-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    fn write_private_file(path: &Path, content: &str) {
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }

    fn make_private_subdir(parent: &Path, name: &str) -> PathBuf {
        let dir = parent.join(name);
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    #[test]
    fn clean_install_without_config_enters_needs_setup() {
        let root = make_temp_dir("clean");
        let missing_support = root.join("CodingLights");
        let status = evaluate_setup_at(true, false, &missing_support);
        assert_eq!(status.state, SetupState::NeedsSetup);
        assert!(status.enabled_hosts.is_empty());
        assert!(status.host_access_policy().is_none());
        assert!(!missing_support.exists(), "must not create support dir during probe");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn support_dir_requires_strict_0700_matching_backend_preparation() {
        let support = make_temp_dir("support-perms");
        write_private_file(
            &support.join(CONNECTIONS_FILE),
            r#"{"schema_version":1,"enabled_hosts":["codex"]}"#,
        );
        for bad_mode in [0o755, 0o750, 0o500, 0o2700, 0o777] {
            fs::set_permissions(&support, fs::Permissions::from_mode(bad_mode)).unwrap();
            let status = evaluate_setup_at(true, false, &support);
            assert_eq!(
                status.state,
                SetupState::CorruptConfig,
                "mode {:o} must fail closed",
                bad_mode
            );
            assert!(status.host_access_policy().is_none());
        }
        fs::set_permissions(&support, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(evaluate_setup_at(true, false, &support).state, SetupState::Ready);
        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn running_from_readonly_volume_or_translocation_is_detected() {
        let dmg_exe =
            Path::new("/Volumes/Coding Lights/Coding Lights.app/Contents/MacOS/coding-lights");
        assert_eq!(is_running_from_dmg_at(dmg_exe, |_| Ok(true)), Ok(true));
        assert_eq!(
            is_running_from_dmg_at(dmg_exe, |_| Ok(false)),
            Ok(false),
            "read-write external volume should not be treated as a DMG"
        );
        // Custom mountpoints (outside /Volumes) on read-only volumes must also be detected.
        let custom_mount_exe =
            Path::new("/private/tmp/CLMount/Coding Lights.app/Contents/MacOS/coding-lights");
        assert_eq!(is_running_from_dmg_at(custom_mount_exe, |_| Ok(true)), Ok(true));
        assert_eq!(is_running_from_dmg_at(custom_mount_exe, |_| Ok(false)), Ok(false));
        assert!(is_running_from_dmg_at(custom_mount_exe, |_| Err("statfs failed".into())).is_err());

        let translocated = Path::new(
            "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/Coding Lights.app/Contents/MacOS/coding-lights",
        );
        assert_eq!(is_running_from_dmg_at(translocated, |_| Ok(false)), Ok(true));

        let status = evaluate_setup_at(true, true, Path::new("/nonexistent"));
        assert_eq!(status.state, SetupState::RunningFromDmg);
        assert!(status.host_access_policy().is_none());
    }

    fn populate_valid_bundled_runtime(app_dir: &Path) {
        let runtime = app_dir.join("Contents/Resources/runtime");
        fs::create_dir_all(runtime.join("config")).unwrap();
        fs::create_dir_all(runtime.join("native-helper")).unwrap();
        fs::create_dir_all(runtime.join("bin")).unwrap();
        fs::write(runtime.join("config/native-helper.sha256"), format!("{}\n", "a".repeat(64)))
            .unwrap();
        fs::write(runtime.join("native-helper/coding-lights-native-helper"), "helper").unwrap();
        fs::write(runtime.join("bin/node"), "node").unwrap();
    }

    #[test]
    fn formal_or_bundled_app_never_falls_back_to_dev_ready_and_matches_backend_preflight() {
        // Missing current_exe fails closed even for non-official builds.
        let missing_exe = evaluate_setup_from_exe(
            true,
            None,
            None,
            |_| Ok(false),
            || Ok(PathBuf::from("/")),
            |_| Ok(()),
        );
        assert_eq!(missing_exe.state, SetupState::CorruptConfig);
        assert!(missing_exe.bundled_app);

        // Official build outside .app fails closed (missing bundled runtime).
        let loose_official = evaluate_setup_from_exe(
            true,
            Some(Path::new("/tmp/coding-lights")),
            None,
            |_| Ok(false),
            || Ok(PathBuf::from("/tmp")),
            |_| Ok(()),
        );
        assert_eq!(loose_official.state, SetupState::CorruptConfig);
        assert!(loose_official.bundled_app);

        // Bundled .app missing Contents/Resources/runtime or native-helper.sha256 fails closed.
        let tmp = make_temp_dir("missing-runtime");
        let app_dir = tmp.join("Coding Lights.app");
        let app_exe = app_dir.join("Contents/MacOS/CodingLights");
        fs::create_dir_all(app_exe.parent().unwrap()).unwrap();
        let no_runtime = evaluate_setup_from_exe(
            true,
            Some(&app_exe),
            Some(&app_exe),
            |_| Ok(false),
            || Ok(tmp.join("support")),
            |_| Ok(()),
        );
        assert_eq!(no_runtime.state, SetupState::CorruptConfig);

        // Runtime dir present without native-helper.sha256 still fails closed.
        fs::create_dir_all(app_dir.join("Contents/Resources/runtime")).unwrap();
        let incomplete_runtime = evaluate_setup_from_exe(
            true,
            Some(&app_exe),
            Some(&app_exe),
            |_| Ok(false),
            || Ok(tmp.join("support")),
            |_| Ok(()),
        );
        assert_eq!(incomplete_runtime.state, SetupState::CorruptConfig);

        // Complete runtime dir + failing backend env preflight (e.g. CODING_LIGHT_ACCESS_TOKEN set) fails closed.
        populate_valid_bundled_runtime(&app_dir);
        let support = make_private_subdir(&tmp, "support");
        write_private_file(
            &support.join(CONNECTIONS_FILE),
            r#"{"schema_version":1,"enabled_hosts":["codex"]}"#,
        );
        let bad_env = evaluate_setup_from_exe(
            true,
            Some(&app_exe),
            Some(&app_exe),
            |_| Ok(false),
            || Ok(support.clone()),
            |_| Err("backend runtime environment configuration is unsafe".into()),
        );
        assert_eq!(bad_env.state, SetupState::CorruptConfig);

        // Unverifiable volume status fails closed (never assumes writable).
        let statfs_failed = evaluate_setup_from_exe(
            true,
            Some(&app_exe),
            Some(&app_exe),
            |_| Err("application volume status is unavailable".into()),
            || panic!("must not resolve support dir when volume status fails"),
            |_| panic!("must not validate backend env when volume status fails"),
        );
        assert_eq!(statfs_failed.state, SetupState::CorruptConfig);

        // Symlinked ancestor of support dir fails closed (aligned with wake-server/publisher lease).
        let alias_parent = tmp.join("support-alias");
        symlink(&tmp, &alias_parent).unwrap();
        let aliased_support = alias_parent.join("support");
        assert_eq!(
            evaluate_setup_at(true, false, &aliased_support).state,
            SetupState::CorruptConfig
        );

        // Valid runtime + valid env + canonical support -> Ready.
        let ok_status = evaluate_setup_from_exe(
            true,
            Some(&app_exe),
            Some(&app_exe),
            |_| Ok(false),
            || Ok(support.clone()),
            |_| Ok(()),
        );
        assert_eq!(ok_status.state, SetupState::Ready);

        // DMG check runs BEFORE runtime dir check, even on custom mountpoints.
        let dmg_exe =
            Path::new("/private/tmp/CustomDmg/Coding Lights.app/Contents/MacOS/CodingLights");
        let dmg_status = evaluate_setup_from_exe(
            true,
            Some(dmg_exe),
            Some(dmg_exe),
            |_| Ok(true),
            || panic!("must not resolve support dir when running from DMG"),
            |_| panic!("must not validate backend env when running from DMG"),
        );
        assert_eq!(dmg_status.state, SetupState::RunningFromDmg);

        // A checkout without a resolvable support path keeps the source defaults.
        let dev_status = evaluate_setup_from_exe(
            false,
            Some(Path::new("/repo/target/debug/coding-lights")),
            None,
            |_| Ok(false),
            || Err("support unavailable".into()),
            |_| panic!("dev checkout should not validate bundled backend env"),
        );
        assert_eq!(dev_status, SetupStatus::dev_ready());

        let _ = fs::remove_dir_all(tmp);
    }

    #[test]
    fn checkout_from_exe_honors_explicit_hosts_and_revocation() {
        let support = make_temp_dir("checkout-authorization");
        let exe = support.join("coding-lights");
        let evaluate = || {
            evaluate_setup_from_exe(
                false,
                Some(&exe),
                Some(&exe),
                |_| Ok(false),
                || Ok(support.clone()),
                |_| panic!("checkout should not validate bundled backend env"),
            )
        };
        let path = support.join(CONNECTIONS_FILE);
        assert_eq!(evaluate(), SetupStatus::dev_ready());
        assert!(!path.exists());

        write_private_file(&path, r#"{"schema_version":1,"enabled_hosts":["codex"]}"#);
        let connected = evaluate();
        assert!(!connected.bundled_app);
        assert_eq!(
            connected.host_access_policy(),
            Some(HostAccessPolicy::Restricted(vec![ManagedHost::Codex]))
        );

        write_private_file(&path, r#"{"schema_version":1,"enabled_hosts":[]}"#);
        let revoked = evaluate();
        assert!(!revoked.bundled_app);
        assert_eq!(revoked.state, SetupState::NeedsSetup);
        assert!(revoked.host_access_policy().is_none());

        write_private_file(&path, "[]");
        let invalid = evaluate();
        assert_eq!(invalid.state, SetupState::CorruptConfig);
        assert!(invalid.host_access_policy().is_none());
        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn codex_only_connections_is_ready_without_claude_roots() {
        let support = make_temp_dir("codex-only");
        write_private_file(
            &support.join(CONNECTIONS_FILE),
            r#"{"schema_version":1,"enabled_hosts":["codex"]}"#,
        );
        let status = evaluate_setup_at(true, false, &support);
        assert_eq!(status.state, SetupState::Ready);
        assert_eq!(status.enabled_hosts, vec![ManagedHost::Codex]);
        assert_eq!(
            status.host_access_policy(),
            Some(HostAccessPolicy::Restricted(vec![ManagedHost::Codex]))
        );
        assert!(status.allows_lane("codex"));
        assert!(!status.allows_lane("claude"));
        assert!(!status.allows_lane("grok-build"));
        assert!(!status.allows_lane("antigravity"));
        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn claude_connection_is_ready_without_roots_and_ignores_residual_roots_file() {
        let support = make_temp_dir("claude-no-roots");
        write_private_file(
            &support.join(CONNECTIONS_FILE),
            r#"{"schema_version":1,"enabled_hosts":["claude"]}"#,
        );
        let ready = evaluate_setup_at(true, false, &support);
        assert_eq!(ready.state, SetupState::Ready);
        assert_eq!(
            ready.host_access_policy(),
            Some(HostAccessPolicy::Restricted(vec![ManagedHost::Claude]))
        );
        assert!(ready.allows_lane("claude"));
        assert!(!ready.allows_lane("codex"));

        // Corrupt or symlinked legacy native-hook-roots.json must never block startup.
        write_private_file(&support.join("native-hook-roots.json"), "{not-json");
        assert_eq!(evaluate_setup_at(true, false, &support).state, SetupState::Ready);
        fs::remove_file(support.join("native-hook-roots.json")).unwrap();
        symlink(support.join("missing"), support.join("native-hook-roots.json")).unwrap();
        assert_eq!(evaluate_setup_at(true, false, &support).state, SetupState::Ready);

        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn existing_unsafe_daemon_access_token_is_rejected_while_absent_token_is_allowed() {
        let support = make_temp_dir("token-preflight");
        let token_path = support.join("daemon-access-token");
        // Missing token on first run is allowed.
        assert!(crate::bundle::validate_existing_token_file_if_present(&token_path).is_ok());

        // Unsafe 0644 token fails closed.
        fs::write(&token_path, format!("{}\n", "A".repeat(43))).unwrap();
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(crate::bundle::validate_existing_token_file_if_present(&token_path).is_err());

        // Valid 0600 token passes.
        fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(crate::bundle::validate_existing_token_file_if_present(&token_path).is_ok());

        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn empty_connections_list_returns_needs_setup() {
        let support = make_temp_dir("disconnected");
        write_private_file(
            &support.join(CONNECTIONS_FILE),
            r#"{"schema_version":1,"enabled_hosts":[]}"#,
        );
        let status = evaluate_setup_at(true, false, &support);
        assert_eq!(status.state, SetupState::NeedsSetup);
        assert!(status.enabled_hosts.is_empty());
        assert!(status.host_access_policy().is_none());
        assert!(!status.allows_lane("claude"));
        assert!(!status.allows_lane("codex"));
        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn corrupt_or_unsafe_connections_file_fails_closed() {
        let support = make_temp_dir("corrupt-connections");
        for bad_json in [
            r#"{"schema_version":1,"enabled_hosts":["claude","claude"]}"#,
            r#"[1, ["codex"]]"#,
            r#"{"schema_version":1,"enabled_hosts":[],"enabled_hosts":["codex"]}"#,
            r#"{"schema_version":1.0,"enabled_hosts":["codex"]}"#,
            r#"{"schema_version":1,"enabled_hosts":[{"codex":null}]}"#,
            r#"{"schema_version":1,"enabled_hosts":["codex"],"extra":true}"#,
        ] {
            write_private_file(&support.join(CONNECTIONS_FILE), bad_json);
            assert_eq!(
                evaluate_setup_at(true, false, &support).state,
                SetupState::CorruptConfig,
                "bad connections payload must fail closed: {bad_json}"
            );
        }

        write_private_file(
            &support.join(CONNECTIONS_FILE),
            r#"{"schema_version":1,"enabled_hosts":["codex"]}"#,
        );
        for bad_mode in [0o644, 0o700, 0o640, 0o666] {
            fs::set_permissions(
                support.join(CONNECTIONS_FILE),
                fs::Permissions::from_mode(bad_mode),
            )
            .unwrap();
            assert_eq!(
                evaluate_setup_at(true, false, &support).state,
                SetupState::CorruptConfig,
                "connections mode {:o} must fail closed",
                bad_mode
            );
        }
        // Read-only 0400 and private 0600 are accepted.
        for good_mode in [0o400, 0o600] {
            fs::set_permissions(
                support.join(CONNECTIONS_FILE),
                fs::Permissions::from_mode(good_mode),
            )
            .unwrap();
            assert_eq!(
                evaluate_setup_at(true, false, &support).state,
                SetupState::Ready,
                "connections mode {:o} should be accepted",
                good_mode
            );
        }
        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn unrelated_directories_without_connections_file_never_grant_authorization() {
        let support = make_temp_dir("no-connections");
        let old_dir = make_private_subdir(&support, "single-app-transactions");
        let tx = make_private_subdir(&old_dir, "00000001");
        write_private_file(&tx.join("installed"), "{}\n");
        write_private_file(&support.join("native-hook-roots.json"), "{}\n");

        let status = evaluate_setup_at(true, false, &support);
        assert_eq!(status.state, SetupState::NeedsSetup);
        assert!(status.enabled_hosts.is_empty());
        assert!(status.host_access_policy().is_none());
        assert!(!status.allows_lane("claude"));
        assert!(!status.allows_lane("codex"));

        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn antigravity_and_grok_build_enable_without_claude_roots_and_isolate_other_lanes() {
        let support = make_temp_dir("anti-grok-ready");
        write_private_file(
            &support.join(CONNECTIONS_FILE),
            r#"{"schema_version":1,"enabled_hosts":["grok-build","antigravity"]}"#,
        );
        let status = evaluate_setup_at(true, false, &support);
        assert_eq!(status.state, SetupState::Ready);
        assert_eq!(
            status.enabled_hosts,
            vec![ManagedHost::Antigravity, ManagedHost::GrokBuild]
        );
        assert!(status.allows_lane("antigravity"));
        assert!(status.allows_lane("grok-build"));
        assert!(!status.allows_lane("claude"));
        assert!(!status.allows_lane("codex"));
        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn verified_custom_connector_enables_standalone_ready_without_builtin_lanes() {
        let support = make_temp_dir("custom-connector-standalone");
        let connectors = make_private_subdir(&support, "connectors");
        write_private_file(
            &connectors.join("opencode.coding-lights.json"),
            r#"{"version":1,"id":"opencode","name":"OpenCode","events":{"TurnStarted":"running","ReplyReady":"waiting_confirm"}}"#,
        );

        let status = evaluate_setup_at(true, false, &support);
        assert_eq!(status.state, SetupState::Ready);
        assert!(status.enabled_hosts.is_empty());
        assert_eq!(
            status.custom_connectors,
            vec![CustomConnectorInfo {
                id: "opencode".to_string(),
                name: "OpenCode".to_string(),
            }]
        );
        assert_eq!(
            status.host_access_policy(),
            Some(HostAccessPolicy::Restricted(Vec::new()))
        );
        assert!(!status.allows_builtin_lanes());
        assert!(!status.allows_lane("claude"));
        assert!(!status.allows_lane("codex"));

        // Corrupt connections.json must STILL fail closed even with a valid connector.
        write_private_file(&support.join(CONNECTIONS_FILE), "{bad json");
        assert_eq!(evaluate_setup_at(true, false, &support).state, SetupState::CorruptConfig);

        // Loose connector directory or conflicting built-in connector ID must not authorize.
        let _ = fs::remove_file(support.join(CONNECTIONS_FILE));
        fs::set_permissions(&connectors, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(evaluate_setup_at(true, false, &support).state, SetupState::NeedsSetup);

        fs::set_permissions(&connectors, fs::Permissions::from_mode(0o700)).unwrap();
        let _ = fs::remove_file(connectors.join("opencode.coding-lights.json"));
        write_private_file(
            &connectors.join("claude.coding-lights.json"),
            r#"{"version":1,"id":"claude","name":"Claude","events":{"TurnStarted":"running"}}"#,
        );
        assert_eq!(evaluate_setup_at(true, false, &support).state, SetupState::NeedsSetup);

        // Built-in aliases (e.g. openai-codex, anti, grok) must also be rejected,
        // and checkout dev mode must not escalate to AllLanes once a custom connector exists.
        write_private_file(
            &connectors.join("openai-codex.coding-lights.json"),
            r#"{"version":1,"id":"openai-codex","name":"My Tool","events":{"TurnStarted":"running"}}"#,
        );
        assert_eq!(evaluate_setup_at(true, false, &support).state, SetupState::NeedsSetup);
        assert!(has_any_custom_connector_entries(&support));

        let _ = fs::remove_file(connectors.join("claude.coding-lights.json"));
        let _ = fs::remove_file(connectors.join("openai-codex.coding-lights.json"));
        write_private_file(
            &connectors.join("eclair-a.coding-lights.json"),
            r#"{"version":1,"id":"eclair-a","name":"Éclair","events":{"TurnStarted":"running"}}"#,
        );
        write_private_file(
            &connectors.join("eclair-b.coding-lights.json"),
            r#"{"version":1,"id":"eclair-b","name":"éclair","events":{"TurnStarted":"running"}}"#,
        );
        let dev_status = evaluate_setup_at(false, false, &support);
        assert_eq!(dev_status.state, SetupState::Ready);
        assert_eq!(
            dev_status.host_access_policy(),
            Some(HostAccessPolicy::Restricted(Vec::new())),
            "dev mode with explicit custom connector must not escalate to AllLanes"
        );
        assert_eq!(
            dev_status.custom_connectors.len(),
            1,
            "Unicode case-colliding connector name must be rejected"
        );

        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn managed_host_metadata_and_connector_validation_match_node_parity_rules() {
        // 1. ManagedHost metadata table covers all 4 hosts with unique lanes & paths and quota support.
        let lanes: HashSet<_> = ManagedHost::ALL.iter().map(|h| h.as_lane()).collect();
        let rels: HashSet<_> = ManagedHost::ALL.iter().map(|h| h.relative_settings_file()).collect();
        let displays: HashSet<_> = ManagedHost::ALL.iter().map(|h| h.display_settings_file()).collect();
        assert_eq!(lanes.len(), ManagedHost::ALL.len());
        assert_eq!(rels.len(), ManagedHost::ALL.len());
        assert_eq!(displays.len(), ManagedHost::ALL.len());
        assert!(ManagedHost::Claude.supports_quota());
        assert!(ManagedHost::Codex.supports_quota());
        assert!(ManagedHost::Antigravity.supports_quota());
        assert!(!ManagedHost::GrokBuild.supports_quota());
        for reserved in ["cursor", "cursor / grok build", "claude-code", "openai-codex", "anti"] {
            assert!(ManagedHost::is_reserved_connector_label(reserved), "{reserved}");
        }

        // 2. Connector validation parity: integer version, Unicode names, reserved labels, and exact 0600 mode.
        assert!(parse_custom_connector(
            "unicode-ok",
            r#"{"version":1,"id":"unicode-ok","name":"Éclair","events":{"Open":"running"}}"#,
        ).is_some());
        assert!(parse_custom_connector(
            "nfd-ok",
            "{\"version\":1,\"id\":\"nfd-ok\",\"name\":\"E\u{0301}clair\",\"events\":{\"Open\":\"running\"}}",
        ).is_some());
        assert!(parse_custom_connector(
            "cjk-ok",
            r#"{"version":1,"id":"cjk-ok","name":"本地工具","events":{"Open":"running"}}"#,
        ).is_some());
        assert!(parse_custom_connector(
            "devanagari-ok",
            "{\"version\":1,\"id\":\"devanagari-ok\",\"name\":\"क\u{093e}\",\"events\":{\"Open\":\"running\"}}",
        ).is_some());
        for bad_json in [
            "\u{feff}{\"version\":1,\"id\":\"bom-ver\",\"name\":\"Bom\",\"events\":{\"Open\":\"running\"}}",
            r#"{"version":1.0,"id":"float-ver","name":"Float","events":{"Open":"running"}}"#,
            r#"{"version":1e0,"id":"exp-ver","name":"Exp","events":{"Open":"running"}}"#,
            r#"{"version":1,"id":"cursor","name":"Other","events":{"Open":"running"}}"#,
            r#"{"version":1,"id":"other-c","name":"Cursor / Grok Build","events":{"Open":"running"}}"#,
            "{\"version\":1,\"id\":\"comb-first\",\"name\":\"\u{0345}Tool\",\"events\":{\"Open\":\"running\"}}",
            "{\"version\":1,\"id\":\"var-sel\",\"name\":\"Tool\u{fe0f}\",\"events\":{\"Open\":\"running\"}}",
            r#"{"version":1,"id":"trail-sp","name":"Tool ","events":{"Open":"running"}}"#,
            &format!(r#"{{"version":1,"id":"too-long","name":"{}","events":{{"Open":"running"}}}}"#, "a".repeat(33)),
        ] {
            let trimmed = bad_json.trim_start_matches('\u{feff}');
            let id = serde_json::from_str::<serde_json::Value>(trimmed)
                .ok()
                .and_then(|v| v.get("id")?.as_str().map(str::to_owned))
                .unwrap_or_default();
            assert!(parse_custom_connector(&id, bad_json).is_none(), "must reject {bad_json}");
        }

        // 3. Connector files require exact 0600 (matching Node readPrivateTextFile): 0400 and 01600 fail closed.
        // In dev mode, valid -> invalid (0400 / unsafe dir / corrupt JSON / >32 files) -> recovered must
        // NEVER escalate back to AllLanes.
        let support = make_temp_dir("connector-mode-parity");
        let connectors = make_private_subdir(&support, "connectors");
        let path = connectors.join("strict-cli.coding-lights.json");
        let valid_body = r#"{"version":1,"id":"strict-cli","name":"Strict CLI","events":{"Open":"running"}}"#;
        write_private_file(&path, valid_body);
        assert_eq!(list_verified_custom_connectors(&support).len(), 1);
        assert_eq!(
            evaluate_setup_at(false, false, &support).host_access_policy(),
            Some(HostAccessPolicy::Restricted(Vec::new()))
        );
        for bad_mode in [0o400, 0o1600, 0o644] {
            fs::set_permissions(&path, fs::Permissions::from_mode(bad_mode)).unwrap();
            assert!(
                list_verified_custom_connectors(&support).is_empty(),
                "connector mode {:o} must be rejected",
                bad_mode
            );
            assert_eq!(custom_connector_fingerprints(&support), vec![("strict-cli.coding-lights.json".to_string(), Vec::new())]);
            let dev_invalid = evaluate_setup_at(false, false, &support);
            assert_eq!(dev_invalid.state, SetupState::NeedsSetup, "mode {:o} must not escalate to AllLanes", bad_mode);
            assert!(dev_invalid.host_access_policy().is_none());
        }
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        // Unsafe connectors directory mode (0755) must also stay closed in dev mode.
        fs::set_permissions(&connectors, fs::Permissions::from_mode(0o755)).unwrap();
        let dev_unsafe_dir = evaluate_setup_at(false, false, &support);
        assert_eq!(dev_unsafe_dir.state, SetupState::NeedsSetup);
        assert!(dev_unsafe_dir.host_access_policy().is_none());
        fs::set_permissions(&connectors, fs::Permissions::from_mode(0o700)).unwrap();
        // Corrupt JSON must also stay closed in dev mode.
        write_private_file(&path, "{broken");
        let dev_corrupt = evaluate_setup_at(false, false, &support);
        assert_eq!(dev_corrupt.state, SetupState::NeedsSetup);
        assert!(dev_corrupt.host_access_policy().is_none());
        // Restoring valid 0600 recovers cleanly to Restricted([]).
        write_private_file(&path, valid_body);
        let dev_recovered = evaluate_setup_at(false, false, &support);
        assert_eq!(dev_recovered.state, SetupState::Ready);
        assert_eq!(dev_recovered.host_access_policy(), Some(HostAccessPolicy::Restricted(Vec::new())));
        assert_eq!(list_verified_custom_connectors(&support).len(), 1);
        let _ = fs::remove_dir_all(support);
    }

    #[test]
    fn startup_helper_sync_atomically_updates_stale_or_missing_helper_and_skips_when_current() {
        use std::os::unix::fs::MetadataExt;

        let root = make_temp_dir("helper-sync");
        let support = make_private_subdir(&root, "support");
        let bundled = root.join("bundled-helper");
        let new_bytes = b"#!/bin/sh\necho new-helper-v2\n";
        fs::write(&bundled, new_bytes).unwrap();
        fs::set_permissions(&bundled, fs::Permissions::from_mode(0o555)).unwrap();
        let digest = sha256_hex(new_bytes);

        // 1. Missing native-hook-bin -> creates 0700 dir and 0500 helper.
        assert_eq!(
            sync_managed_native_helper_at(&bundled, &digest, &support),
            Ok(HelperSyncOutcome::Updated)
        );
        let dest = support.join("native-hook-bin/coding-lights-native-helper");
        assert_eq!(fs::read(&dest).unwrap(), new_bytes);
        assert_eq!(fs::symlink_metadata(&dest).unwrap().mode() & 0o7777, 0o500);
        assert_eq!(
            fs::symlink_metadata(support.join("native-hook-bin")).unwrap().mode() & 0o7777,
            0o700
        );

        // 2. Identical digest + 0500 mode -> fast no-op.
        assert_eq!(
            sync_managed_native_helper_at(&bundled, &digest, &support),
            Ok(HelperSyncOutcome::AlreadyCurrent)
        );

        // 3. Stale 0500 binary (simulating app upgrade) -> atomically replaced with 0500 new binary.
        let old_tmp = support.join("native-hook-bin/.old");
        fs::write(&old_tmp, b"old-helper-v1").unwrap();
        fs::set_permissions(&old_tmp, fs::Permissions::from_mode(0o500)).unwrap();
        fs::rename(&old_tmp, &dest).unwrap();
        assert_eq!(
            sync_managed_native_helper_at(&bundled, &digest, &support),
            Ok(HelperSyncOutcome::Updated)
        );
        assert_eq!(fs::read(&dest).unwrap(), new_bytes);
        assert_eq!(fs::symlink_metadata(&dest).unwrap().mode() & 0o7777, 0o500);

        // 4. Active pending Setup transaction -> skipped safely.
        let tx_root = make_private_subdir(&support, "connection-transactions");
        let active = make_private_subdir(&tx_root, "active");
        write_private_file(&active.join("plan"), "{}");
        assert_eq!(
            sync_managed_native_helper_at(&bundled, &digest, &support),
            Ok(HelperSyncOutcome::SkippedActiveTransaction)
        );
        fs::remove_dir_all(&tx_root).unwrap();

        // 5. Digest mismatch on bundle -> skipped without modifying managed helper.
        assert_eq!(
            sync_managed_native_helper_at(&bundled, &"0".repeat(64), &support),
            Ok(HelperSyncOutcome::SkippedInvalidBundle)
        );
        assert_eq!(fs::read(&dest).unwrap(), new_bytes);

        // 6. Symlink target -> skipped safely without following or replacing.
        fs::remove_file(&dest).unwrap();
        symlink(&bundled, &dest).unwrap();
        assert_eq!(
            sync_managed_native_helper_at(&bundled, &digest, &support),
            Ok(HelperSyncOutcome::SkippedUnsafeTarget)
        );
        assert!(fs::symlink_metadata(&dest).unwrap().file_type().is_symlink());

        let _ = fs::remove_dir_all(root);
    }
}
