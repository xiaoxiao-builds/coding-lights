use coding_lights_os_lite::private_files::{
    parse_runtime_config_text, parse_strict_json, RuntimeConfig, RUNTIME_CONFIG_SCHEMA_VERSION,
};
use serde::{de::Error as DeError, Deserialize, Serialize};
use std::{
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

pub(crate) const RUNTIME_CONFIG_FILE: &str = "runtime.json";
pub(crate) const BREAK_CONFIG_FILE: &str = "break-settings.json";
pub(crate) const PRIVATE_MEDIA_DIR: &str = "media";
pub(crate) const RUNTIME_CONFIG_FILE_ENV: &str = "CODING_LIGHT_RUNTIME_CONFIG_FILE";
pub(crate) const APP_SUPPORT_DIR_ENV: &str = "CODING_LIGHT_APP_SUPPORT_DIR";
#[cfg(feature = "official-branding")]
pub(crate) const DEFAULT_APP_SUPPORT_DIR_NAME: &str = "CodingLights";
#[cfg(not(feature = "official-branding"))]
pub(crate) const DEFAULT_APP_SUPPORT_DIR_NAME: &str = "CodingLightsSource";
#[cfg(all(
    feature = "official-branding",
    any(not(any(target_os = "macos", target_os = "windows")), test)
))]
pub(crate) const DEFAULT_UNIX_SUPPORT_DIR_NAME: &str = ".coding-lights";
#[cfg(all(
    not(feature = "official-branding"),
    any(not(any(target_os = "macos", target_os = "windows")), test)
))]
pub(crate) const DEFAULT_UNIX_SUPPORT_DIR_NAME: &str = ".coding-lights-source";
const RUNTIME_CONFIG_MAX_BYTES: u64 = 64 * 1024;
const PRIVATE_MEDIA_MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;
static RUNTIME_CONFIG_WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CustomMediaCapability {
    Available,
    CustomMediaUnavailable,
}

pub(crate) fn probe_custom_media_capability(
    authorize: impl FnOnce() -> Result<(), String>,
) -> CustomMediaCapability {
    match authorize() {
        Ok(()) => CustomMediaCapability::Available,
        Err(_) => CustomMediaCapability::CustomMediaUnavailable,
    }
}

pub(crate) fn prepare_backend_support(path: &Path) -> Result<(), String> {
    prepare_private_directory(path, private_owner_id()?, || {})
}

pub(super) fn private_directory_metadata_is_strictly_safe(
    metadata: &fs::Metadata,
    expected_owner: Option<u32>,
) -> bool {
    let safe = private_media_directory_metadata_is_safe(metadata, expected_owner);
    #[cfg(unix)]
    let safe = safe && metadata.mode() & 0o7777 == 0o700;
    safe
}

fn prepare_private_directory(path: &Path, owner: Option<u32>, before_create: impl FnOnce()) -> Result<(), String> {
    let validate = |metadata: fs::Metadata| {
        if private_directory_metadata_is_strictly_safe(&metadata, owner) {
            Ok(())
        } else {
            Err("private directory is unsafe".to_string())
        }
    };
    match fs::symlink_metadata(path) {
        Ok(metadata) => validate(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            before_create();
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            // Atomic create rejects a concurrent directory or symlink. Never
            // chmod a path after an absent observation or create ancestors.
            builder.create(path).map_err(|_| "private directory creation failed".to_string())?;
            validate(fs::symlink_metadata(path).map_err(|_| "private directory disappeared".to_string())?)
        }
        Err(_) => Err("private directory is unavailable".to_string()),
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeFeatureConfig {
    pub(crate) config_state: String,
    pub(crate) custom_media_capability: CustomMediaCapability,
    pub(crate) break_video_path: Option<String>,
    pub(crate) break_video_configured: bool,
    pub(crate) video_muted: bool,
    pub(crate) dance_enabled: bool,
    #[serde(skip)]
    pub(crate) schedule: BreakSchedule,
    #[serde(skip)]
    pub(crate) antigravity_hook_access_enabled: bool,
    #[serde(skip)]
    pub(crate) antigravity_conversation_metadata_access_enabled: bool,
    #[serde(skip)]
    pub(crate) codex_session_access_enabled: bool,
    #[serde(skip)]
    pub(crate) codex_quota_network_access_enabled: bool,
    #[serde(skip)]
    pub(crate) claude_conversation_metadata_access_enabled: bool,
    #[serde(skip)]
    pub(crate) codex_conversation_metadata_access_enabled: bool,
    #[serde(skip)]
    pub(crate) grok_build_conversation_metadata_access_enabled: bool,
}

impl RuntimeFeatureConfig {
    pub(crate) fn with_custom_media_capability(mut self, capability: CustomMediaCapability) -> Self {
        self.custom_media_capability = capability;
        if capability == CustomMediaCapability::CustomMediaUnavailable {
            self.break_video_path = None;
        }
        self
    }

    /// Strips the real filesystem path before returning over IPC to the `break` WebView:
    /// replaces it with an opaque custom-protocol URL (`break-media://localhost/custom?v=...`)
    /// so user directories and host paths never leave Rust.
    pub(crate) fn into_break_ipc_view(mut self) -> Self {
        if let Some(ref path) = self.break_video_path {
            let stamp = fs::metadata(path)
                .ok()
                .map(|m| {
                    let mtime = m
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map_or(0, |d| d.as_nanos());
                    format!("{:x}-{}", m.len(), mtime)
                })
                .unwrap_or_else(|| "0".to_string());
            let hash = coding_lights_core::hosts::sha256_hex(
                format!("{path}:{stamp}").as_bytes(),
            );
            let origin = if cfg!(windows) {
                "http://break-media.localhost"
            } else {
                "break-media://localhost"
            };
            self.break_video_path = Some(format!("{origin}/custom?v={}", &hash[..16]));
        }
        self
    }

    fn disabled(config_state: &str) -> Self {
        Self {
            config_state: config_state.to_string(),
            custom_media_capability: CustomMediaCapability::CustomMediaUnavailable,
            break_video_path: None,
            break_video_configured: false,
            video_muted: false,
            dance_enabled: false,
            schedule: BreakSchedule::default(),
            antigravity_hook_access_enabled: false,
            antigravity_conversation_metadata_access_enabled: false,
            codex_session_access_enabled: false,
            codex_quota_network_access_enabled: false,
            claude_conversation_metadata_access_enabled: false,
            codex_conversation_metadata_access_enabled: false,
            grok_build_conversation_metadata_access_enabled: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BreakSchedule {
    pub(crate) eye_enabled: bool,
    pub(crate) eye_minutes: Vec<u16>,
    pub(crate) dance_enabled: bool,
    pub(crate) dance_minutes: Vec<u16>,
}

impl BreakSchedule {
    pub(crate) fn valid(&self) -> bool {
        let valid = |times: &[u16]| !times.is_empty()
            && times.last().is_some_and(|m| *m < 1440)
            && times.windows(2).all(|w| w[0] < w[1]);
        valid(&self.eye_minutes) && valid(&self.dance_minutes)
            && !self.eye_minutes.iter().any(|t| self.dance_minutes.binary_search(t).is_ok())
    }
}

impl Default for BreakSchedule {
    fn default() -> Self { RawBreakConfig::default().schedule() }
}

impl RawBreakConfig {
    fn schedule(&self) -> BreakSchedule {
        BreakSchedule {
            eye_enabled: self.eye_enabled,
            eye_minutes: self.eye_minutes.clone(),
            dance_enabled: self.dance_enabled,
            dance_minutes: self.dance_minutes.clone(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct RawBreakConfig {
    video_file: Option<String>,
    eye_enabled: bool,
    eye_minutes: Vec<u16>,
    dance_minutes: Vec<u16>,
    dance_enabled: bool,
    video_muted: bool,
}

impl Default for RawBreakConfig {
    fn default() -> Self {
        Self {
            video_file: None,
            eye_enabled: false,
            eye_minutes: vec![630, 690, 870, 930, 990, 1050, 1110, 1260, 1320],
            dance_minutes: vec![1200],
            dance_enabled: false,
            video_muted: false,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawBreakSettingsFile {
    schema_version: u32,
    #[serde(default, rename = "break")]
    break_config: RawBreakConfig,
}

impl Default for RawBreakSettingsFile {
    fn default() -> Self {
        Self {
            schema_version: RUNTIME_CONFIG_SCHEMA_VERSION as u32,
            break_config: RawBreakConfig::default(),
        }
    }
}

pub(crate) fn parse_strict_json_value(content: &str) -> Result<serde_json::Value, serde_json::Error> {
    parse_strict_json(content, false).map_err(serde_json::Error::custom)
}

fn parse_runtime_config(content: &str) -> Result<RuntimeConfig, serde_json::Error> {
    let obs = parse_runtime_config_text(content);
    if obs.ok {
        Ok(obs.config)
    } else {
        Err(serde_json::Error::custom("invalid runtime config"))
    }
}

fn break_config_path_for(runtime_config_path: &Path) -> PathBuf {
    runtime_config_path
        .parent()
        .map(|dir| dir.join(BREAK_CONFIG_FILE))
        .unwrap_or_else(|| PathBuf::from(BREAK_CONFIG_FILE))
}

fn parse_break_settings(content: &str) -> Result<RawBreakConfig, serde_json::Error> {
    let value = parse_strict_json_value(content)?;
    let Some(root_obj) = value.as_object() else {
        return Err(serde_json::Error::custom("break settings must be a JSON object"));
    };
    if let Some(break_value) = root_obj.get("break") {
        if !break_value.is_object() {
            return Err(serde_json::Error::custom("break settings section must be a JSON object"));
        }
    }
    let raw: RawBreakSettingsFile = serde_json::from_value(value)?;
    if raw.schema_version != RUNTIME_CONFIG_SCHEMA_VERSION as u32 {
        return Err(serde_json::Error::custom("unsupported break settings schema version"));
    }
    if raw.break_config.video_file.as_deref().is_some_and(|name| !is_private_media_file_name(name)) {
        return Err(serde_json::Error::custom("invalid break video filename"));
    }
    if !raw.break_config.schedule().valid() {
        return Err(serde_json::Error::custom("invalid daily break times"));
    }
    Ok(raw.break_config)
}

fn break_settings_for_update(
    break_path: &Path,
    expected_owner: Option<u32>,
) -> Result<(RawBreakSettingsFile, Option<FileRevision>), String> {
    match read_private_config_with_revision(break_path, expected_owner)? {
        Some((content, revision)) => {
            let break_config = parse_break_settings(&content)
                .map_err(|_| "现有休息设置格式无效，已停止写入以保护配置".to_string())?;
            Ok((
                RawBreakSettingsFile {
                    schema_version: RUNTIME_CONFIG_SCHEMA_VERSION as u32,
                    break_config,
                },
                Some(revision),
            ))
        }
        None => Ok((RawBreakSettingsFile::default(), None)),
    }
}

pub(crate) fn load_runtime_config() -> RuntimeFeatureConfig {
    let (support_dir, config_path, expected_owner) = match active_runtime_paths() {
        Ok(paths) => paths,
        Err(_) => return RuntimeFeatureConfig::disabled("invalid"),
    };
    load_runtime_config_from(
        &config_path,
        &support_dir.join(PRIVATE_MEDIA_DIR),
        expected_owner,
    )
}

pub(crate) enum BreakPreference<'a> {
    Schedule(&'a BreakSchedule),
    DanceEnabled(bool),
    VideoMuted(bool),
}

pub(crate) fn set_break_preference(preference: BreakPreference<'_>) -> Result<(), String> {
    let _guard = RUNTIME_CONFIG_WRITE_LOCK.lock().map_err(|_| match preference {
        BreakPreference::Schedule(_) => "本机设置暂时不可用",
        _ => "私有设置暂时不可用",
    })?;
    let (support, path, owner) = active_runtime_paths()?;
    update_break_preference(&path, &support, owner, preference)
}

fn update_break_preference(path: &Path, support: &Path, owner: Option<u32>, preference: BreakPreference<'_>) -> Result<(), String> {
    if matches!(preference, BreakPreference::Schedule(plan) if !plan.valid()) {
        return Err("请为眼操和运动各保留至少一个时间，避免重复".into());
    }
    let break_path = break_config_path_for(path);
    prepare_config_directory(&break_path, support, owner)?;
    let (mut settings, revision) = break_settings_for_update(&break_path, owner)?;
    let prefs = &mut settings.break_config;
    match preference {
        BreakPreference::Schedule(plan) => {
            prefs.eye_enabled = plan.eye_enabled;
            prefs.dance_enabled = plan.dance_enabled;
            prefs.eye_minutes.clone_from(&plan.eye_minutes);
            prefs.dance_minutes.clone_from(&plan.dance_minutes);
        }
        BreakPreference::DanceEnabled(value) if value != prefs.dance_enabled => prefs.dance_enabled = value,
        BreakPreference::VideoMuted(value) if value != prefs.video_muted => prefs.video_muted = value,
        _ => return Ok(()),
    }
    write_runtime_config_atomically(&break_path, &settings, revision.as_ref(), owner)
}

pub(crate) fn import_break_video(source: &Path) -> Result<(), String> {
    let _write_guard = RUNTIME_CONFIG_WRITE_LOCK
        .lock()
        .map_err(|_| "私有媒体设置暂时不可用，请重试".to_string())?;
    let (support_dir, config_path, expected_owner) = active_runtime_paths()?;
    import_break_video_from(
        source,
        &config_path,
        &support_dir.join(PRIVATE_MEDIA_DIR),
        expected_owner,
    )
}

pub(crate) fn use_bundled_break_video() -> Result<(), String> {
    let _write_guard = RUNTIME_CONFIG_WRITE_LOCK
        .lock()
        .map_err(|_| "私有媒体设置暂时不可用，请重试".to_string())?;
    let (support_dir, config_path, expected_owner) = active_runtime_paths()?;
    use_bundled_break_video_from(
        &config_path,
        &support_dir.join(PRIVATE_MEDIA_DIR),
        expected_owner,
    )
}

pub(crate) fn private_media_scope_dir() -> Result<PathBuf, String> {
    let support_dir = fixed_private_support_dir()?;
    let expected_owner = private_owner_id()?;
    private_media_scope_dir_from(&support_dir, expected_owner)
}

fn private_media_scope_dir_from(
    support_dir: &Path,
    expected_owner: Option<u32>,
) -> Result<PathBuf, String> {
    match fs::symlink_metadata(support_dir) {
        Ok(metadata) if private_config_parent_is_safe(&metadata, expected_owner) => {}
        Ok(_) => return Err("private app support directory is unsafe".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("private app support directory is unavailable".to_string()),
    }

    let media_dir = support_dir.join(PRIVATE_MEDIA_DIR);
    match fs::symlink_metadata(&media_dir) {
        Ok(metadata) if private_media_directory_metadata_is_safe(&metadata, expected_owner) => {}
        Ok(_) => return Err("private media directory is unsafe".to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("private media directory is unavailable".to_string()),
    }
    Ok(media_dir)
}

// Kept separate from runtime.json, which is also read by older external tools.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LanguagePreference {
    #[default]
    System,
    Zh,
    En,
}

fn language_file(
    support: &Path, owner: Option<u32>, update: Option<LanguagePreference>,
) -> Result<LanguagePreference, String> {
    if update.is_some() {
        prepare_private_directory(support, owner, || {})?;
    } else {
        match fs::symlink_metadata(support) {
            Ok(meta) if private_config_parent_is_safe(&meta, owner) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(LanguagePreference::System),
            _ => return Err("Language directory unavailable".into()),
        }
    }
    let path = support.join("ui-language.json");
    let revision = match fs::symlink_metadata(&path) {
        Ok(meta) if private_config_metadata_is_safe(&meta, owner) => Some(file_revision(&meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        _ => return Err("Language file unavailable".into()),
    };
    if let Some(value) = update {
        write_runtime_config_atomically(&path, &value, revision.as_ref(), owner)?;
        return Ok(value);
    }
    Ok(read_private_config(&path, owner)?
        .and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default())
}

pub(crate) fn ui_preference(update: Option<LanguagePreference>) -> Result<LanguagePreference, String> {
    language_file(&fixed_private_support_dir()?, private_owner_id()?, update)
}

fn active_runtime_paths() -> Result<(PathBuf, PathBuf, Option<u32>), String> {
    let support_dir = fixed_private_support_dir()?;
    let config_path = runtime_config_path_from(
        std::env::var_os(RUNTIME_CONFIG_FILE_ENV),
        support_dir.clone(),
    )?;
    let expected_owner = private_owner_id()?;
    Ok((support_dir, config_path, expected_owner))
}

fn runtime_config_path_from(
    explicit_path: Option<OsString>,
    support_dir: PathBuf,
) -> Result<PathBuf, String> {
    if let Some(explicit_path) = explicit_path {
        let path = PathBuf::from(explicit_path);
        if !path.is_absolute() {
            return Err("runtime config override must be absolute".to_string());
        }
        if path.components().any(|component| {
            matches!(
                component,
                std::path::Component::CurDir | std::path::Component::ParentDir
            )
        }) {
            return Err("runtime config override must be normalized".to_string());
        }
        return Ok(path);
    }
    Ok(support_dir.join(RUNTIME_CONFIG_FILE))
}

pub(crate) fn fixed_private_support_dir() -> Result<PathBuf, String> {
    private_support_dir_from(
        std::env::var_os(APP_SUPPORT_DIR_ENV),
        std::env::var_os("HOME"),
        std::env::var_os("LOCALAPPDATA").or_else(|| std::env::var_os("APPDATA")),
    )
}

fn private_support_dir_from(
    explicit_dir: Option<OsString>,
    home_dir: Option<OsString>,
    local_data_dir: Option<OsString>,
) -> Result<PathBuf, String> {
    if let Some(explicit_dir) = explicit_dir.filter(|value| !value.is_empty()) {
        return normalized_absolute_path(PathBuf::from(explicit_dir), APP_SUPPORT_DIR_ENV);
    }

    #[cfg(target_os = "windows")]
    {
        let _ = home_dir;
        let root = local_data_dir.ok_or_else(|| "LOCALAPPDATA is not available".to_string())?;
        let root = normalized_absolute_path(PathBuf::from(root), "LOCALAPPDATA")?;
        Ok(root.join(DEFAULT_APP_SUPPORT_DIR_NAME))
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = local_data_dir;
        let home = home_dir.ok_or_else(|| "HOME is not available".to_string())?;
        let home = normalized_absolute_path(PathBuf::from(home), "HOME")?;

        #[cfg(target_os = "macos")]
        {
            Ok(home
                .join("Library")
                .join("Application Support")
                .join(DEFAULT_APP_SUPPORT_DIR_NAME))
        }

        #[cfg(not(target_os = "macos"))]
        {
            Ok(home.join(DEFAULT_UNIX_SUPPORT_DIR_NAME))
        }
    }
}

fn normalized_absolute_path(path: PathBuf, label: &str) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err(format!("{label} must be absolute"));
    }
    if path.components().any(|component| {
        matches!(
            component,
            std::path::Component::CurDir | std::path::Component::ParentDir
        )
    }) {
        return Err(format!("{label} must be normalized"));
    }
    Ok(path)
}

fn load_runtime_config_from(
    config_path: &Path,
    media_dir: &Path,
    expected_owner: Option<u32>,
) -> RuntimeFeatureConfig {
    let runtime_loaded = match read_private_config(config_path, expected_owner) {
        Ok(Some(content)) => match parse_runtime_config(&content) {
            Ok(cfg) => Ok(Some(cfg)),
            _ => Err(()),
        },
        Ok(None) => Ok(None),
        Err(_) => Err(()),
    };
    let break_path = break_config_path_for(config_path);
    let break_override = match read_private_config(&break_path, expected_owner) {
        Ok(Some(content)) => match parse_break_settings(&content) {
            Ok(parsed) => Some(Ok(parsed)),
            Err(_) => Some(Err(())),
        },
        Ok(None) => None,
        Err(_) => Some(Err(())),
    };

    let (config_state, runtime_raw) = match runtime_loaded {
        Ok(Some(raw)) => ("ready", Some(raw)),
        Ok(None) => match &break_override {
            Some(Ok(_)) => ("ready", None),
            Some(Err(())) => ("invalid", None),
            None => return RuntimeFeatureConfig::disabled("missing"),
        },
        Err(()) => match &break_override {
            Some(Ok(_)) => ("invalid", None),
            _ => return RuntimeFeatureConfig::disabled("invalid"),
        },
    };

    let break_config = match break_override {
        Some(Ok(parsed)) => parsed,
        Some(Err(())) | None => RawBreakConfig::default(),
    };

    let schedule = break_config.schedule();
    let video_file = break_config.video_file;
    let break_video_configured = video_file.is_some();
    let break_video_path = video_file.and_then(|file_name| {
        if !private_media_directory_is_safe(media_dir, expected_owner) {
            return None;
        }
        let path = media_dir.join(file_name);
        let metadata = fs::symlink_metadata(&path).ok()?;
        if !private_imported_media_file_is_safe(&metadata, expected_owner) {
            return None;
        }
        Some(path.to_string_lossy().into_owned())
    });

    let (
        antigravity_hook_access_enabled,
        antigravity_conversation_metadata_access_enabled,
        codex_session_access_enabled,
        codex_quota_network_access_enabled,
        claude_conversation_metadata_access_enabled,
        codex_conversation_metadata_access_enabled,
        grok_build_conversation_metadata_access_enabled,
    ) = match runtime_raw {
        Some(cfg) => (
            cfg.antigravity_hook_access_enabled,
            cfg.antigravity_conversation_metadata_access_enabled,
            cfg.codex_session_access_enabled,
            cfg.codex_quota_network_access_enabled,
            cfg.claude_conversation_metadata_access_enabled,
            cfg.codex_conversation_metadata_access_enabled,
            cfg.grok_build_conversation_metadata_access_enabled,
        ),
        None => (false, false, false, false, false, false, false),
    };

    RuntimeFeatureConfig {
        config_state: config_state.to_string(),
        // Configuration reading alone does not authorize the asset protocol.
        custom_media_capability: CustomMediaCapability::CustomMediaUnavailable,
        break_video_path,
        break_video_configured,
        video_muted: break_config.video_muted,
        dance_enabled: break_config.dance_enabled,
        schedule,
        antigravity_hook_access_enabled,
        antigravity_conversation_metadata_access_enabled,
        codex_session_access_enabled,
        codex_quota_network_access_enabled,
        claude_conversation_metadata_access_enabled,
        codex_conversation_metadata_access_enabled,
        grok_build_conversation_metadata_access_enabled,
    }
}


#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
pub(crate) struct HostQuotaFlags {
    pub(crate) claude: bool,
    pub(crate) codex: bool,
    pub(crate) antigravity: bool,
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HostRuntimeUpdate {
    /// Fresh connect (or repair from an unconnected/corrupt state): enable Layer 1 local-only
    /// metadata/read features and explicitly reset Layer 2 quota flags to off.
    Connect(crate::setup::ManagedHost),
    /// Repair an already-connected host with valid config: preserve existing Layer 1 local read
    /// flags and Layer 2 quota consent without re-enabling switches the user turned off.
    Repair(crate::setup::ManagedHost),
    Disconnect(crate::setup::ManagedHost),
    DisconnectAll,
    SetQuota(crate::setup::ManagedHost, bool),
}

#[cfg(target_os = "macos")]
pub(crate) fn parse_host_quota_flags(bytes: &[u8]) -> Result<HostQuotaFlags, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "invalid runtime config".to_string())?;
    let cfg = parse_runtime_config(text).map_err(|_| "invalid runtime config".to_string())?;
    Ok(HostQuotaFlags {
        claude: cfg.claude_status_line_quota_access_enabled,
        codex: cfg.codex_quota_network_access_enabled,
        antigravity: cfg.antigravity_cli_status_line_quota_access_enabled,
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn read_host_quota_flags(support_dir: &Path) -> HostQuotaFlags {
    let Ok(owner) = private_owner_id() else {
        return HostQuotaFlags::default();
    };
    let path = runtime_config_path_from(
        std::env::var_os(RUNTIME_CONFIG_FILE_ENV),
        support_dir.to_path_buf(),
    )
    .unwrap_or_else(|_| support_dir.join(RUNTIME_CONFIG_FILE));
    let Ok(Some(text)) = read_private_config(&path, owner) else {
        return HostQuotaFlags::default();
    };
    parse_host_quota_flags(text.as_bytes()).unwrap_or_default()
}

#[cfg(target_os = "macos")]
pub(crate) fn apply_host_runtime_update(
    existing: Option<&[u8]>,
    allow_reset_corrupt: bool,
    update: HostRuntimeUpdate,
) -> Result<Vec<u8>, String> {
    let mut cfg = match existing {
        Some(bytes) => {
            match std::str::from_utf8(bytes)
                .ok()
                .and_then(|s| parse_runtime_config(s).ok())
            {
                Some(parsed) => parsed,
                None if allow_reset_corrupt => RuntimeConfig::default(),
                None => return Err("invalid runtime config".to_string()),
            }
        }
        None => RuntimeConfig::default(),
    };
    use crate::setup::ManagedHost::{Antigravity, Claude, Codex, GrokBuild};
    match update {
        HostRuntimeUpdate::Connect(Claude) => {
            cfg.claude_conversation_metadata_access_enabled = true;
            cfg.claude_status_line_quota_access_enabled = false;
        }
        HostRuntimeUpdate::Connect(Codex) => {
            cfg.codex_session_access_enabled = true;
            cfg.codex_conversation_metadata_access_enabled = true;
            cfg.codex_quota_network_access_enabled = false;
        }
        HostRuntimeUpdate::Connect(GrokBuild) => {
            cfg.grok_build_conversation_metadata_access_enabled = true;
        }
        HostRuntimeUpdate::Connect(Antigravity) => {
            cfg.antigravity_hook_access_enabled = true;
            cfg.antigravity_conversation_metadata_access_enabled = true;
            cfg.antigravity_cli_status_line_quota_access_enabled = false;
        }
        HostRuntimeUpdate::Repair(Claude | Codex | GrokBuild | Antigravity) => {}
        HostRuntimeUpdate::Disconnect(Claude) => {
            cfg.claude_conversation_metadata_access_enabled = false;
            cfg.claude_status_line_quota_access_enabled = false;
        }
        HostRuntimeUpdate::Disconnect(Codex) => {
            cfg.codex_session_access_enabled = false;
            cfg.codex_conversation_metadata_access_enabled = false;
            cfg.codex_quota_network_access_enabled = false;
        }
        HostRuntimeUpdate::Disconnect(GrokBuild) => {
            cfg.grok_build_conversation_metadata_access_enabled = false;
        }
        HostRuntimeUpdate::Disconnect(Antigravity) => {
            cfg.antigravity_hook_access_enabled = false;
            cfg.antigravity_conversation_metadata_access_enabled = false;
            cfg.antigravity_cli_status_line_quota_access_enabled = false;
        }
        HostRuntimeUpdate::DisconnectAll => {
            cfg = RuntimeConfig::default();
        }
        HostRuntimeUpdate::SetQuota(Claude, enabled) => {
            cfg.claude_status_line_quota_access_enabled = enabled;
        }
        HostRuntimeUpdate::SetQuota(Codex, enabled) => {
            cfg.codex_quota_network_access_enabled = enabled;
        }
        HostRuntimeUpdate::SetQuota(Antigravity, enabled) => {
            cfg.antigravity_cli_status_line_quota_access_enabled = enabled;
        }
        HostRuntimeUpdate::SetQuota(GrokBuild, _) => {
            return Err("quota is not supported for this host".to_string());
        }
    }
    cfg.to_pretty_json_bytes().map_err(str::to_owned)
}

mod fs_ops;
mod media;
use self::fs_ops::*;
use self::media::*;

#[cfg(target_os = "macos")]
pub(crate) use self::fs_ops::{private_support_dir_is_safe, read_strict_private_file};
#[cfg(all(test, target_os = "macos"))]
pub(crate) use self::fs_ops::read_strict_rw_private_file;

#[cfg(test)]
mod tests;
