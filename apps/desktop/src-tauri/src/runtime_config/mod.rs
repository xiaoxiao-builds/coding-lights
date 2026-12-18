use serde::{
    de::{Error as DeError, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use std::{
    ffi::OsString,
    fmt,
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
const RUNTIME_CONFIG_SCHEMA_VERSION: u32 = 1;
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

fn prepare_private_directory(path: &Path, owner: Option<u32>, before_create: impl FnOnce()) -> Result<(), String> {
    let validate = |metadata: fs::Metadata| {
        let safe = private_media_directory_metadata_is_safe(&metadata, owner);
        #[cfg(unix)]
        let safe = safe && metadata.mode() & 0o7777 == 0o700;
        if safe {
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
    pub(crate) antigravity_hook_access_enabled: bool,
    pub(crate) antigravity_conversation_metadata_access_enabled: bool,
    pub(crate) codex_session_access_enabled: bool,
    pub(crate) codex_quota_network_access_enabled: bool,
    pub(crate) claude_conversation_metadata_access_enabled: bool,
    pub(crate) codex_conversation_metadata_access_enabled: bool,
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

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawRuntimeConfig {
    schema_version: u32,
    #[serde(default, rename = "break")]
    break_config: RawBreakConfig,
    #[serde(default)]
    codex: RawCodexConfig,
    #[serde(default)]
    claude: RawClaudeConfig,
    #[serde(default)]
    grok_build: RawConversationConfig,
    #[serde(default)]
    antigravity: RawAntigravityConfig,
}

impl Default for RawRuntimeConfig {
    fn default() -> Self {
        Self {
            schema_version: RUNTIME_CONFIG_SCHEMA_VERSION,
            break_config: RawBreakConfig::default(),
            codex: RawCodexConfig::default(),
            claude: RawClaudeConfig::default(),
            grok_build: RawConversationConfig::default(),
            antigravity: RawAntigravityConfig::default(),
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
    #[serde(alias = "danceTodayEnabled")]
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
            schema_version: RUNTIME_CONFIG_SCHEMA_VERSION,
            break_config: RawBreakConfig::default(),
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawAntigravityConfig {
    #[serde(default)]
    cli_status_line_quota_access_enabled: bool,
    #[serde(default)]
    hook_access_enabled: bool,
    #[serde(default)]
    conversation_metadata_access_enabled: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawCodexConfig {
    #[serde(default)]
    conversation_metadata_access_enabled: bool,
    #[serde(default)]
    session_access_enabled: bool,
    #[serde(default, rename = "localQuotaAccessEnabled", skip_serializing)]
    _retired_local_quota_access_enabled: bool,
    #[serde(default)]
    quota_network_access_enabled: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawClaudeConfig {
    #[serde(default)]
    status_line_quota_access_enabled: bool,
    #[serde(default)]
    conversation_metadata_access_enabled: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawConversationConfig {
    #[serde(default)]
    conversation_metadata_access_enabled: bool,
}

/// A JSON value that rejects duplicate object keys before typed deserialization.
///
/// Serde's behavior is type-dependent, so every runtime-config read first goes
/// through this recursive representation. This keeps load, update, and cleanup
/// paths aligned with the shared runtime-config contract, including keys whose
/// spelling only becomes identical after JSON escape decoding.
struct StrictJsonValue(serde_json::Value);

impl<'de> Deserialize<'de> for StrictJsonValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct StrictJsonVisitor;

        impl<'de> Visitor<'de> for StrictJsonVisitor {
            type Value = serde_json::Value;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("JSON without duplicate object keys")
            }

            fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Bool(value))
            }

            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Number(value.into()))
            }

            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Number(value.into()))
            }

            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
            where
                E: DeError,
            {
                serde_json::Number::from_f64(value)
                    .map(serde_json::Value::Number)
                    .ok_or_else(|| E::custom("invalid JSON number"))
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: DeError,
            {
                self.visit_string(value.to_owned())
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E> {
                Ok(serde_json::Value::String(value))
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Null)
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Null)
            }

            fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut values = Vec::new();
                while let Some(value) = sequence.next_element::<StrictJsonValue>()? {
                    values.push(value.0);
                }
                Ok(serde_json::Value::Array(values))
            }

            fn visit_map<A>(self, mut object: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut values = serde_json::Map::new();
                while let Some(key) = object.next_key::<String>()? {
                    if values.contains_key(&key) {
                        return Err(A::Error::custom(format!(
                            "duplicate JSON object key: {key}"
                        )));
                    }
                    let value = object.next_value::<StrictJsonValue>()?;
                    values.insert(key, value.0);
                }
                Ok(serde_json::Value::Object(values))
            }
        }

        deserializer
            .deserialize_any(StrictJsonVisitor)
            .map(StrictJsonValue)
    }
}

fn parse_legacy_minutes(value: &serde_json::Value) -> Option<Vec<u16>> {
    let items = value.as_array()?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let number = item.as_u64()?;
        let minute = u16::try_from(number).ok()?;
        out.push(minute);
    }
    Some(out)
}

fn parse_runtime_config(content: &str) -> Result<RawRuntimeConfig, serde_json::Error> {
    let StrictJsonValue(mut value) = serde_json::from_str(content)?;
    // Isolate legacy break schedule time-list errors (e.g. null, negative, float, string,
    // overflow, duplicate, unsorted) before typed deserialization so invalid break times
    // in runtime.json never disable unrelated adapter permissions.
    let mut legacy_schedule_invalid = false;
    if let Some(break_obj) = value.get_mut("break").and_then(serde_json::Value::as_object_mut) {
        let invalid_eye = break_obj.get("eyeMinutes").is_some_and(|v| parse_legacy_minutes(v).is_none());
        let invalid_dance = break_obj.get("danceMinutes").is_some_and(|v| parse_legacy_minutes(v).is_none());
        if invalid_eye || invalid_dance {
            legacy_schedule_invalid = true;
            break_obj.remove("eyeMinutes");
            break_obj.remove("danceMinutes");
        }
    }
    let mut raw: RawRuntimeConfig = serde_json::from_value(value)?;
    // A video change must not make a previously rejected set of permissions active.
    if raw.break_config.video_file.as_deref().is_some_and(|name| !is_private_media_file_name(name)) {
        return Err(serde_json::Error::custom("invalid break video filename"));
    }
    // Keep legacy break schedule errors isolated from adapter permissions.
    if legacy_schedule_invalid || !raw.break_config.schedule().valid() {
        let defaults = RawBreakConfig::default();
        raw.break_config.eye_enabled = false;
        raw.break_config.dance_enabled = false;
        raw.break_config.eye_minutes = defaults.eye_minutes;
        raw.break_config.dance_minutes = defaults.dance_minutes;
    }
    Ok(raw)
}

fn break_config_path_for(runtime_config_path: &Path) -> PathBuf {
    runtime_config_path
        .parent()
        .map(|dir| dir.join(BREAK_CONFIG_FILE))
        .unwrap_or_else(|| PathBuf::from(BREAK_CONFIG_FILE))
}

fn parse_break_settings(content: &str) -> Result<RawBreakConfig, serde_json::Error> {
    let StrictJsonValue(value) = serde_json::from_str(content)?;
    let raw: RawBreakSettingsFile = serde_json::from_value(value)?;
    if raw.schema_version != RUNTIME_CONFIG_SCHEMA_VERSION {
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
    runtime_config_path: &Path,
    expected_owner: Option<u32>,
) -> Result<(PathBuf, RawBreakSettingsFile, Option<FileRevision>), String> {
    let break_path = break_config_path_for(runtime_config_path);
    match read_private_config_with_revision(&break_path, expected_owner)? {
        Some((content, revision)) => {
            let break_config = parse_break_settings(&content)
                .map_err(|_| "现有休息设置格式无效，已停止写入以保护配置".to_string())?;
            Ok((
                break_path,
                RawBreakSettingsFile {
                    schema_version: RUNTIME_CONFIG_SCHEMA_VERSION,
                    break_config,
                },
                Some(revision),
            ))
        }
        None => {
            let legacy = match read_private_config(runtime_config_path, expected_owner)? {
                Some(content) => {
                    let parsed = parse_runtime_config(&content)
                        .map_err(|_| "现有私有设置格式无效，已停止写入以保护配置".to_string())?;
                    if parsed.schema_version != RUNTIME_CONFIG_SCHEMA_VERSION {
                        return Err("现有私有设置版本不受支持，已停止写入".to_string());
                    }
                    parsed.break_config
                }
                None => RawBreakConfig::default(),
            };
            Ok((
                break_path,
                RawBreakSettingsFile {
                    schema_version: RUNTIME_CONFIG_SCHEMA_VERSION,
                    break_config: legacy,
                },
                None,
            ))
        }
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
    let (target_path, mut settings, revision) = break_settings_for_update(path, owner)?;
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
    write_runtime_config_atomically(&target_path, &settings, revision.as_ref(), owner)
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
            Ok(raw) if raw.schema_version == RUNTIME_CONFIG_SCHEMA_VERSION => Ok(Some(raw)),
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
        Some(Err(())) => RawBreakConfig::default(),
        None => runtime_raw.as_ref().map(|r| RawBreakConfig {
            video_file: r.break_config.video_file.clone(),
            eye_enabled: r.break_config.eye_enabled,
            eye_minutes: r.break_config.eye_minutes.clone(),
            dance_minutes: r.break_config.dance_minutes.clone(),
            dance_enabled: r.break_config.dance_enabled,
            video_muted: r.break_config.video_muted,
        }).unwrap_or_default(),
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
        Some(raw) => (
            raw.antigravity.hook_access_enabled,
            raw.antigravity.conversation_metadata_access_enabled,
            raw.codex.session_access_enabled,
            raw.codex.quota_network_access_enabled,
            raw.claude.conversation_metadata_access_enabled,
            raw.codex.conversation_metadata_access_enabled,
            raw.grok_build.conversation_metadata_access_enabled,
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


mod fs_ops;
mod media;
use self::fs_ops::*;
use self::media::*;

#[cfg(target_os = "macos")]
pub(crate) use self::fs_ops::installed_search_roots;

#[cfg(test)]
mod tests;
