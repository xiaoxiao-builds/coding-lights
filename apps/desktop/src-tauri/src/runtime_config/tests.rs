use super::{
    cleanup_previous_managed_video, import_break_video_from, load_runtime_config_from,
    private_media_scope_dir_from, private_support_dir_from, runtime_config_path_from,
    use_bundled_break_video_from, RuntimeFeatureConfig, CustomMediaCapability,
    probe_custom_media_capability, prepare_backend_support, prepare_private_directory,
    parse_break_settings, parse_runtime_config,
};
use std::{ffi::OsString, fs, path::PathBuf};

#[test]
fn custom_media_failure_hides_path_and_recovers_without_changing_configuration() {
    let mut original = RuntimeFeatureConfig::disabled("ready");
    original.break_video_path = Some("/synthetic-managed-media/custom-break-video.mp4".into());
    original.break_video_configured = true;
    original.codex_session_access_enabled = true;
    let unavailable = probe_custom_media_capability(|| Err("private diagnostic must not escape".into()));
    let failed = original.clone().with_custom_media_capability(unavailable);
    assert_eq!(failed.custom_media_capability, CustomMediaCapability::CustomMediaUnavailable);
    assert!(failed.break_video_path.is_none());
    assert!(failed.break_video_configured);
    assert!(failed.codex_session_access_enabled);
    let serialized = serde_json::to_string(&failed).unwrap();
    assert!(serialized.contains("custom_media_unavailable"));
    assert!(!serialized.contains("synthetic-managed-media"));
    assert!(!serialized.contains("private diagnostic"));
    let available = probe_custom_media_capability(|| Ok(()));
    let recovered = original.with_custom_media_capability(available);
    assert_eq!(recovered.custom_media_capability, CustomMediaCapability::Available);
    assert!(recovered.break_video_path.is_some());
}

#[cfg(unix)]
#[test]
fn preferences_leave_unrelated_or_unsafe_directories_untouched() {
    let root = test_root("preferences-no-chmod");
    fs::create_dir_all(&root).unwrap();
    make_private_directory(&root);
    let owner = expected_owner(&root);
    let support = root.join("support");
    super::prepare_config_directory(&root.join("custom.json"), &support, owner).unwrap();
    assert!(!support.exists());
    fs::create_dir(&support).unwrap();
    fs::set_permissions(&support, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(super::prepare_config_directory(&support.join("runtime.json"), &support, owner).is_err());
    assert_eq!(fs::metadata(&support).unwrap().mode() & 0o777, 0o755);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn backend_support_probe_does_not_repair_an_existing_unsafe_directory() {
    let root = test_root("control-parent-no-chmod");
    fs::create_dir_all(&root).unwrap();
    for mode in [0o777, 0o500, 0o2700] {
        fs::set_permissions(&root, fs::Permissions::from_mode(mode)).unwrap();
        assert!(prepare_backend_support(&root).is_err());
        assert_eq!(fs::metadata(&root).unwrap().permissions().mode() & 0o7777, mode);
    }
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(prepare_backend_support(&root).is_ok());
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn backend_support_concurrent_creation_never_repairs_the_other_object() {
    let root = test_root("control-parent-create-race");
    fs::create_dir_all(&root).unwrap();
    let target = root.join("control");
    let result = prepare_private_directory(&target, expected_owner(&root), || {
        fs::create_dir(&target).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
    });
    assert!(result.is_err());
    assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o7777, 0o755);
    fs::remove_dir(&target).unwrap();
    let outside = root.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(prepare_private_directory(&target, expected_owner(&root), || {
        std::os::unix::fs::symlink(&outside, &target).unwrap();
    }).is_err());
    assert!(fs::symlink_metadata(&target).unwrap().file_type().is_symlink());
    assert_eq!(fs::metadata(&outside).unwrap().permissions().mode() & 0o7777, 0o755);
    fs::remove_file(&target).unwrap();
    prepare_backend_support(&target).unwrap();
    assert_eq!(fs::metadata(&target).unwrap().permissions().mode() & 0o7777, 0o700);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};

#[test]
fn language_round_trips_without_touching_the_schedule() {
    use super::{language_file, LanguagePreference::*};
    let root = test_root("language");
    fs::create_dir_all(&root).unwrap();
    make_private_directory(&root);
    let owner = expected_owner(&root);
    let schedule = root.join("runtime.json");
    fs::write(&schedule, b"untouched").unwrap();
    let read = || language_file(&root, owner, None).unwrap();
    assert_eq!(read(), System);
    let file = root.join("ui-language.json");
    assert!(!file.exists());
    for value in [En, Zh, System] {
        language_file(&root, owner, Some(value)).unwrap();
        assert_eq!(read(), value);
    }
    fs::write(&file, b"invalid").unwrap();
    assert_eq!(read(), System);
    #[cfg(unix)]
    {
        fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(&schedule, &file).unwrap();
        assert!(language_file(&root, owner, Some(En)).is_err());
    }
    assert_eq!(fs::read(&schedule).unwrap(), b"untouched");
    fs::remove_dir_all(root).unwrap();
}

fn test_root(case: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "coding-lights-runtime-config-{case}-{}",
        std::process::id()
    ))
}

fn expected_owner(path: &std::path::Path) -> Option<u32> {
    #[cfg(unix)]
    {
        Some(fs::metadata(path).unwrap().uid())
    }

    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

fn make_private(path: &std::path::Path) {
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    #[cfg(not(unix))]
    let _ = path;
}

fn make_private_directory(path: &std::path::Path) {
    #[cfg(unix)]
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    #[cfg(not(unix))]
    let _ = path;
}

#[test]
fn changing_the_schedule_survives_reload_and_keeps_unrelated_preferences() {
    let dir = test_root("schedule");
    fs::create_dir_all(&dir).unwrap();
    make_private_directory(&dir);
    let path = dir.join("runtime.json");
    let break_path = dir.join(super::BREAK_CONFIG_FILE);
    let owner = expected_owner(&dir);
    fs::write(&path, r#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":true}}"#).unwrap();
    make_private(&path);
    fs::write(&break_path, r#"{"schemaVersion":1,"break":{"videoMuted":true}}"#).unwrap();
    make_private(&break_path);
    let read = || load_runtime_config_from(&path, &dir, owner);
    assert_eq!(read().schedule, super::BreakSchedule::default());
    let plan = super::BreakSchedule { eye_enabled: false, eye_minutes: vec![30, 945],
        dance_enabled: true, dance_minutes: vec![0, 480, 1439] };
    use super::{update_break_preference, BreakPreference};
    let save = |plan: &super::BreakSchedule| update_break_preference(&path, &dir, owner, BreakPreference::Schedule(plan));
    save(&plan).unwrap();
    let loaded = read();
    assert_eq!(loaded.schedule,plan);
    assert!(loaded.dance_enabled && loaded.video_muted && loaded.codex_session_access_enabled);
    for times in [vec![],vec![1,1],vec![0],vec![1440],vec![3,2]] {
        let invalid = super::BreakSchedule { eye_minutes: times, ..plan.clone() };
        assert!(save(&invalid).is_err());
        assert_eq!(read().schedule,plan);
    }
    update_break_preference(&path, &dir, owner, BreakPreference::DanceEnabled(false)).unwrap();
    update_break_preference(&path, &dir, owner, BreakPreference::VideoMuted(false)).unwrap();
    let updated = read();
    assert_eq!(updated.schedule, super::BreakSchedule { dance_enabled: false, ..plan });
    assert!(!updated.video_muted && !updated.dance_enabled && updated.codex_session_access_enabled);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn break_preferences_preserve_other_fields_and_invalid_original() {
    use super::{update_break_preference, BreakPreference};
    let dir = test_root("break-prefs");
    fs::create_dir_all(&dir).unwrap();
    make_private_directory(&dir);
    let path = dir.join("runtime.json");
    let break_path = dir.join(super::BREAK_CONFIG_FILE);
    let owner = expected_owner(&dir);
    let original = r#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":true}}"#;
    fs::write(&path, original).unwrap();
    make_private(&path);
    assert!(!load_runtime_config_from(&path, &dir, owner).video_muted);
    update_break_preference(&path, &dir, owner, BreakPreference::VideoMuted(true)).unwrap();
    update_break_preference(&path, &dir, owner, BreakPreference::DanceEnabled(true)).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), original);
    let config = load_runtime_config_from(&path, &dir, owner);
    assert!(config.video_muted && config.dance_enabled && config.codex_session_access_enabled);
    for invalid in ["{", r#"{"schemaVersion":1,"break":{"videoFile":"/invalid"}}"#,
        r#"{"schemaVersion":1,"break":{"videoMuted":"false"}}"#] {
        fs::write(&break_path, invalid).unwrap();
        make_private(&break_path);
        assert!(update_break_preference(&path, &dir, owner, BreakPreference::DanceEnabled(false)).is_err());
        assert_eq!(fs::read_to_string(&break_path).unwrap(), invalid);
        // Corrupt break settings must never wipe unrelated adapter permissions in runtime.json.
        let isolated = load_runtime_config_from(&path, &dir, owner);
        assert!(isolated.codex_session_access_enabled);
        assert!(!isolated.dance_enabled && !isolated.video_muted);
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn missing_config_disables_every_private_capability() {
    let root = test_root("missing");
    fs::create_dir_all(&root).unwrap();
    let config = load_runtime_config_from(
        &root.join("missing.json"),
        &root.join("media"),
        expected_owner(&root),
    );
    assert_eq!(config, RuntimeFeatureConfig::disabled("missing"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn explicit_config_resolves_only_one_file_in_the_fixed_media_directory() {
    let root = test_root("valid");
    let media = root.join("media");
    fs::create_dir_all(&media).unwrap();
    make_private_directory(&media);
    let video = media.join("custom-break-video.mov");
    fs::write(&video, b"fixture").unwrap();
    make_private(&video);
    fs::write(
        root.join("runtime.json"),
        r#"{
          "schemaVersion": 1,
          "codex": {
            "sessionAccessEnabled": true,
            "quotaNetworkAccessEnabled": true
          }
        }"#,
    )
    .unwrap();
    make_private(&root.join("runtime.json"));
    fs::write(
        root.join(super::BREAK_CONFIG_FILE),
        r#"{"schemaVersion":1,"break":{"videoFile":"custom-break-video.mov"}}"#,
    )
    .unwrap();
    make_private(&root.join(super::BREAK_CONFIG_FILE));

    let config =
        load_runtime_config_from(&root.join("runtime.json"), &media, expected_owner(&root));
    assert_eq!(config.config_state, "ready");
    assert_eq!(
        config.break_video_path,
        Some(media.join("custom-break-video.mov").to_string_lossy().into_owned())
    );
    assert!(config.break_video_configured);
    assert!(config.codex_session_access_enabled);
    assert!(config.codex_quota_network_access_enabled);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn invalid_paths_unknown_fields_and_duplicate_keys_fail_closed() {
    for (case, body) in [
        ("legacy-break", r#"{"schemaVersion":1,"break":{"videoFile":null}}"#),
        ("token", r#"{"schemaVersion":1,"codex":{"accessToken":"never-accepted"}}"#),
        ("duplicate-root", r#"{"schemaVersion":1,"schemaVersion":1}"#),
        ("duplicate-codex", r#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":false,"sessionAccessEnabled":true}}"#),
    ] {
        let root = test_root(case);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("runtime.json"), body).unwrap();
        make_private(&root.join("runtime.json"));
        assert_eq!(
            load_runtime_config_from(&root.join("runtime.json"), &root.join("media"), expected_owner(&root)),
            RuntimeFeatureConfig::disabled("invalid")
        );
        fs::remove_dir_all(root).unwrap();
    }
    for bad_break in [
        r#"{"schemaVersion":1,"break":{"videoFile":"/tmp/private.mov"}}"#,
        r#"{"schemaVersion":1,"break":{"videoFile":null,"url":"https://example.invalid"}}"#,
        r#"{"schemaVersion":1,"break":{"videoFile":null,"video\u0046ile":"custom-break-video-hidden.mp4"}}"#,
    ] {
        assert!(parse_break_settings(bad_break).is_err(), "expected rejection for {bad_break}");
    }
}

#[test]
fn config_override_must_be_absolute_and_never_changes_the_media_root() {
    let support = std::env::temp_dir().join("fixed/private/support");
    let override_file = std::env::temp_dir().join("runtime.local.json");
    assert_eq!(
        runtime_config_path_from(None, support.clone()).unwrap(),
        support.join("runtime.json")
    );
    assert!(runtime_config_path_from(
        Some(OsString::from("config/runtime.local.json")),
        support.clone()
    )
    .is_err());
    assert_eq!(
        runtime_config_path_from(Some(override_file.clone().into_os_string()), support)
            .unwrap(),
        override_file
    );
}

#[test]
fn build_flavor_selects_a_non_overlapping_default_support_namespace() {
    #[cfg(feature = "official-branding")]
    {
        assert_eq!(super::DEFAULT_APP_SUPPORT_DIR_NAME, "CodingLights");
        assert_eq!(super::DEFAULT_UNIX_SUPPORT_DIR_NAME, ".coding-lights");
    }
    #[cfg(not(feature = "official-branding"))]
    {
        assert_eq!(super::DEFAULT_APP_SUPPORT_DIR_NAME, "CodingLightsSource");
        assert_eq!(
            super::DEFAULT_UNIX_SUPPORT_DIR_NAME,
            ".coding-lights-source"
        );
    }
}

#[test]
fn app_support_override_isolates_both_default_config_and_private_media() {
    let dev_support = std::env::temp_dir().join("coding-lights-dev-support");
    let support = private_support_dir_from(
        Some(OsString::from(dev_support.as_os_str())),
        Some(OsString::from("/synthetic/account")),
        None,
    )
    .unwrap();
    assert_eq!(support, dev_support);
    assert_eq!(
        runtime_config_path_from(None, support.clone()).unwrap(),
        dev_support.join("runtime.json")
    );
    assert_eq!(support.join("media"), dev_support.join("media"));

    for unsafe_override in [PathBuf::from("relative/support"), dev_support.join("../real-support")] {
        assert!(private_support_dir_from(
            Some(OsString::from(unsafe_override)),
            Some(OsString::from("/synthetic/account")),
            None,
        )
        .is_err());
    }
}

#[test]
#[cfg(any(windows, target_os = "macos"))]
fn default_reminder_directory_uses_the_platform_data_root() {
    let base = std::env::temp_dir().join("fixture");
    #[cfg(windows)]
    let (home, local, expected) = (None, Some(base.clone().into_os_string()), base);
    #[cfg(target_os = "macos")]
    let (home, local, expected) = (Some(base.clone().into_os_string()), None, base.join("Library/Application Support"));
    assert_eq!(private_support_dir_from(None, home, local).unwrap(),
        expected.join(super::DEFAULT_APP_SUPPORT_DIR_NAME));
}

#[test]
fn asset_scope_resolves_only_the_actual_non_recursive_private_media_directory() {
    let root = test_root("asset-scope");
    fs::create_dir_all(&root).unwrap();
    make_private_directory(&root);
    let owner = expected_owner(&root);
    assert_eq!(
        private_media_scope_dir_from(&root, owner).unwrap(),
        root.join("media")
    );

    fs::create_dir(root.join("media")).unwrap();
    make_private_directory(&root.join("media"));
    assert_eq!(
        private_media_scope_dir_from(&root, owner).unwrap(),
        root.join("media")
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn asset_scope_rejects_a_symlinked_media_directory() {
    use std::os::unix::fs::symlink;

    let root = test_root("asset-scope-symlink");
    let outside = test_root("asset-scope-outside");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    make_private_directory(&root);
    make_private_directory(&outside);
    symlink(&outside, root.join("media")).unwrap();
    assert!(private_media_scope_dir_from(&root, expected_owner(&root)).is_err());
    fs::remove_file(root.join("media")).unwrap();
    fs::remove_dir_all(root).unwrap();
    fs::remove_dir_all(outside).unwrap();
}

#[test]
fn media_changes_cannot_reactivate_a_rejected_config() {
    let root = test_root("invalid-media-config");
    fs::create_dir_all(&root).unwrap();
    make_private_directory(&root);
    let path = root.join("runtime.json");
    let break_path = root.join(super::BREAK_CONFIG_FILE);
    let media = root.join("media");
    let source = root.join("replacement.mp4");
    let owner = expected_owner(&root);
    let invalid_break = r#"{"schemaVersion":1,"break":{"videoFile":"../old.mp4"}}"#;
    fs::write(&path, r#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":true}}"#).unwrap();
    make_private(&path);
    fs::write(&break_path, invalid_break).unwrap();
    make_private(&break_path);
    fs::write(&source, b"sample").unwrap();
    let read = || load_runtime_config_from(&path, &media, owner);
    assert!(read().codex_session_access_enabled);
    assert!(!read().break_video_configured);
    assert!(use_bundled_break_video_from(&path, &media, owner).is_err());
    assert!(import_break_video_from(&source, &path, &media, owner).is_err());
    assert_eq!(fs::read_to_string(&break_path).unwrap(), invalid_break);
    assert!(!read().break_video_configured);
    assert!(fs::read_dir(&media).unwrap().next().is_none());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn dance_switch_persists_to_break_settings_without_resetting_other_preferences() {
    use super::{update_break_preference, BreakPreference};
    let dir = test_root("exercise-settings");
    fs::create_dir_all(&dir).unwrap();
    make_private_directory(&dir);
    let path = dir.join("runtime.json");
    let break_path = dir.join(super::BREAK_CONFIG_FILE);
    let owner = expected_owner(&dir);
    let initial_runtime = r#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":true}}"#;
    let initial_break = r#"{"schemaVersion":1,"break":{"danceEnabled":true,"danceMinutes":[945],"eyeEnabled":false}}"#;
    fs::write(&path, initial_runtime).unwrap();
    make_private(&path);
    fs::write(&break_path, initial_break).unwrap();
    make_private(&break_path);
    let read = || load_runtime_config_from(&path, &dir, owner);
    let previous = read();
    assert!(previous.dance_enabled && previous.schedule.dance_enabled && !previous.schedule.eye_enabled);
    assert_eq!(previous.schedule.dance_minutes, [945]);
    assert_eq!(fs::read_to_string(&path).unwrap(), initial_runtime);
    update_break_preference(&path, &dir, owner, BreakPreference::VideoMuted(true)).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), initial_runtime);
    let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(&break_path).unwrap()).unwrap();
    assert_eq!(saved["break"]["danceEnabled"], true);
    assert_eq!(read(), RuntimeFeatureConfig { video_muted: true, ..previous });
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn dance_switch_defaults_off_and_rejects_retired_and_invalid_fields() {
    assert!(!parse_break_settings(r#"{"schemaVersion":1}"#).unwrap().dance_enabled);
    for value in ["null", "1", "\"true\""] {
        assert!(parse_break_settings(&format!(r#"{{"schemaVersion":1,"break":{{"danceEnabled":{value}}}}}"#)).is_err());
    }
    assert!(parse_break_settings(r#"{"schemaVersion":1,"break":{"danceTodayEnabled":true}}"#).is_err());
    assert!(parse_runtime_config(r#"{"schemaVersion":1,"break":{}}"#).is_err());
    assert!(parse_runtime_config(r#"{"schemaVersion":1,"codex":{"localQuotaAccessEnabled":true}}"#).is_err());
}

#[test]
fn status_line_permissions_are_strict_and_survive_updates() {
    let raw = parse_runtime_config(r#"{"schemaVersion":1}"#).unwrap();
    assert!(!raw.claude_status_line_quota_access_enabled && !raw.antigravity_cli_status_line_quota_access_enabled);
    let raw = parse_runtime_config(r#"{"schemaVersion":1,"claude":{"statusLineQuotaAccessEnabled":true},"antigravity":{"cliStatusLineQuotaAccessEnabled":true}}"#).unwrap();
    let copy = parse_runtime_config(&raw.to_json_string().unwrap()).unwrap();
    assert!(copy.claude_status_line_quota_access_enabled && copy.antigravity_cli_status_line_quota_access_enabled);
    assert!(parse_runtime_config(r#"{"schemaVersion":1,"grokBuild":{"statusLineQuotaAccessEnabled":true}}"#).is_err());
}

#[test]
fn antigravity_hook_opt_in_is_strict_and_default_off() {
    let defaults = parse_runtime_config(r#"{"schemaVersion":1}"#).unwrap();
    assert!(!defaults.antigravity_hook_access_enabled);
    let enabled = parse_runtime_config(r#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true}}"#).unwrap();
    assert!(parse_runtime_config(&enabled.to_json_string().unwrap()).unwrap().antigravity_hook_access_enabled);
    for text in [
        r#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":"true"}}"#,
        r#"{"schemaVersion":1,"antigravity":{"extra":true}}"#,
        r#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"hookAccessEnabled":true}}"#,
        r#"{"schemaVersion":1,"antigravity":{},"antigravity":{}}"#,
    ] {
        assert!(parse_runtime_config(text).is_err());
    }
}

#[test]
fn all_conversation_metadata_permissions_are_explicit_and_preserved() {
    let enabled = parse_runtime_config(r#"{"schemaVersion":1,"codex":{"conversationMetadataAccessEnabled":true},"grokBuild":{"conversationMetadataAccessEnabled":true},"claude":{"conversationMetadataAccessEnabled":true},"antigravity":{"conversationMetadataAccessEnabled":true}}"#).unwrap();
    assert!(enabled.codex_conversation_metadata_access_enabled);
    assert!(enabled.grok_build_conversation_metadata_access_enabled);
    assert!(enabled.claude_conversation_metadata_access_enabled);
    assert!(enabled.antigravity_conversation_metadata_access_enabled);
    let text = enabled.to_json_string().unwrap();
    let roundtrip = parse_runtime_config(&text).unwrap();
    assert!(roundtrip.codex_conversation_metadata_access_enabled);
    assert!(roundtrip.grok_build_conversation_metadata_access_enabled);
    assert!(roundtrip.antigravity_conversation_metadata_access_enabled);
    for section in ["codex", "grokBuild", "claude", "antigravity"] {
        for invalid in ["null", "1", "\"true\""] {
            assert!(parse_runtime_config(&format!(r#"{{"schemaVersion":1,"{section}":{{"conversationMetadataAccessEnabled":{invalid}}}}}"#)).is_err());
        }
    }
}

#[test]
fn claude_conversation_metadata_requires_explicit_boolean_opt_in() {
    let defaults = parse_runtime_config(r#"{"schemaVersion":1}"#).unwrap();
    assert!(!defaults.claude_conversation_metadata_access_enabled);
    let enabled = parse_runtime_config(
        r#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}"#,
    ).unwrap();
    assert!(enabled.claude_conversation_metadata_access_enabled);
    for invalid in [
        r#"{"schemaVersion":1,"claude":null}"#,
        r#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":"true"}}"#,
        r#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":1}}"#,
        r#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":null}}"#,
        r#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true,"accessToken":"PRIVATE_SENTINEL"}}"#,
        r#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":false,"conversationMetadataAccessEnabled":true}}"#,
        r#"{"schemaVersion":1,"claude":{},"claude":{"conversationMetadataAccessEnabled":true}}"#,
    ] {
        assert!(parse_runtime_config(invalid).is_err());
    }
}

#[test]
fn imports_a_private_video_atomically_and_preserves_feature_flags() {
    let root = test_root("import");
    fs::create_dir_all(&root).unwrap();
    make_private_directory(&root);
    let source = root.join("source.mp4");
    fs::write(&source, b"video fixture").unwrap();
    let old_managed = root.join("media").join("custom-break-video-previous.mp4");
    fs::create_dir(root.join("media")).unwrap();
    make_private_directory(&root.join("media"));
    fs::write(&old_managed, b"old managed fixture").unwrap();
    make_private(&old_managed);
    let config_path = root.join("runtime.json");
    fs::write(
        &config_path,
        r#"{
          "schemaVersion": 1,
          "claude": {"conversationMetadataAccessEnabled": true},
          "codex": {
            "sessionAccessEnabled": true,
            "quotaNetworkAccessEnabled": true
          }
        }"#,
    )
    .unwrap();
    make_private(&config_path);
    let break_settings_path = root.join(super::BREAK_CONFIG_FILE);
    fs::write(
        &break_settings_path,
        r#"{"schemaVersion":1,"break":{"videoFile":"custom-break-video-previous.mp4","danceEnabled":true}}"#,
    )
    .unwrap();
    make_private(&break_settings_path);
    let media = root.join("media");

    import_break_video_from(&source, &config_path, &media, expected_owner(&root)).unwrap();
    let loaded = load_runtime_config_from(&config_path, &media, expected_owner(&root));
    assert_eq!(loaded.config_state, "ready");
    assert!(loaded.break_video_configured);
    let imported = PathBuf::from(loaded.break_video_path.unwrap());
    assert_eq!(fs::read(&imported).unwrap(), b"video fixture");
    assert_eq!(fs::read(&source).unwrap(), b"video fixture");
    assert!(!old_managed.exists());
    assert!(loaded.dance_enabled);
    assert!(loaded.codex_session_access_enabled);
    assert!(loaded.codex_quota_network_access_enabled);
    assert!(loaded.claude_conversation_metadata_access_enabled);
    assert!(parse_runtime_config(&fs::read_to_string(&config_path).unwrap())
        .unwrap()
        .claude_conversation_metadata_access_enabled);
    assert!(break_settings_path.exists());

    #[cfg(unix)]
    {
        assert_eq!(fs::metadata(&config_path).unwrap().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&break_settings_path).unwrap().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&media).unwrap().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(imported).unwrap().mode() & 0o777, 0o600);
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn restoring_the_bundled_sample_keeps_other_private_flags() {
    let root = test_root("restore");
    let media = root.join("media");
    fs::create_dir_all(&media).unwrap();
    make_private_directory(&root);
    make_private_directory(&media);
    let old_managed = media.join("custom-break-video-previous.mp4");
    fs::write(&old_managed, b"fixture").unwrap();
    make_private(&old_managed);
    fs::write(media.join("manually-managed.mp4"), b"keep me").unwrap();
    fs::write(
        root.join("runtime.json"),
        r#"{
          "schemaVersion": 1,
          "codex": {
            "sessionAccessEnabled": true,
            "quotaNetworkAccessEnabled": false
          }
        }"#,
    )
    .unwrap();
    make_private(&root.join("runtime.json"));
    fs::write(
        root.join(super::BREAK_CONFIG_FILE),
        r#"{"schemaVersion":1,"break":{"videoFile":"custom-break-video-previous.mp4","danceEnabled":true}}"#,
    )
    .unwrap();
    make_private(&root.join(super::BREAK_CONFIG_FILE));

    use_bundled_break_video_from(&root.join("runtime.json"), &media, expected_owner(&root))
        .unwrap();
    let loaded =
        load_runtime_config_from(&root.join("runtime.json"), &media, expected_owner(&root));
    assert!(!loaded.break_video_configured);
    assert_eq!(loaded.break_video_path, None);
    assert!(loaded.dance_enabled);
    assert!(loaded.codex_session_access_enabled);
    assert!(!loaded.codex_quota_network_access_enabled);
    assert!(!old_managed.exists());
    assert!(media.join("manually-managed.mp4").exists());
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn rejected_source_does_not_replace_the_existing_video_or_config() {
    let root = test_root("rejected-source");
    let media = root.join("media");
    fs::create_dir_all(&media).unwrap();
    make_private_directory(&root);
    make_private_directory(&media);
    let current = media.join("custom-break-video-current.mp4");
    fs::write(&current, b"current").unwrap();
    make_private(&current);
    let config_path = root.join("runtime.json");
    let break_path = root.join(super::BREAK_CONFIG_FILE);
    fs::write(&config_path, r#"{"schemaVersion":1}"#).unwrap();
    make_private(&config_path);
    fs::write(
        &break_path,
        r#"{"schemaVersion":1,"break":{"videoFile":"custom-break-video-current.mp4"}}"#,
    )
    .unwrap();
    make_private(&break_path);
    let original_break = fs::read(&break_path).unwrap();
    let source = root.join("source.mp4");
    fs::write(&source, b"new").unwrap();
    fs::hard_link(&source, root.join("source-copy.mp4")).unwrap();

    assert!(
        import_break_video_from(&source, &config_path, &media, expected_owner(&root),).is_err()
    );
    assert_eq!(fs::read(&break_path).unwrap(), original_break);
    assert_eq!(fs::read(current).unwrap(), b"current");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn update_refuses_duplicate_key_config_without_importing_a_copy() {
    let root = test_root("duplicate-update");
    let media = root.join("media");
    fs::create_dir_all(&media).unwrap();
    make_private_directory(&root);
    make_private_directory(&media);
    let config_path = root.join("runtime.json");
    let break_path = root.join(super::BREAK_CONFIG_FILE);
    let original_break =
        br#"{"schemaVersion":1,"break":{"videoFile":null,"videoFile":"custom-break-video-hidden.mp4"}}"#;
    fs::write(&break_path, original_break).unwrap();
    make_private(&break_path);
    let source = root.join("source.mp4");
    fs::write(&source, b"new video").unwrap();

    assert!(
        import_break_video_from(&source, &config_path, &media, expected_owner(&root)).is_err()
    );
    assert_eq!(fs::read(&break_path).unwrap(), original_break);
    assert_eq!(fs::read(&source).unwrap(), b"new video");
    assert!(fs::read_dir(&media).unwrap().next().is_none());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn managed_video_cleanup_stops_when_the_committed_config_has_drifted() {
    let root = test_root("cleanup-drift");
    let media = root.join("media");
    fs::create_dir_all(&media).unwrap();
    make_private_directory(&root);
    make_private_directory(&media);
    let previous = media.join("custom-break-video-previous.mp4");
    fs::write(&previous, b"previous").unwrap();
    make_private(&previous);
    let break_path = root.join(super::BREAK_CONFIG_FILE);
    fs::write(
        &break_path,
        r#"{"schemaVersion":1,"break":{"videoFile":"custom-break-video-concurrent.mp4"}}"#,
    )
    .unwrap();
    make_private(&break_path);

    cleanup_previous_managed_video(
        Some("custom-break-video-previous.mp4"),
        Some("custom-break-video-expected.mp4"),
        &break_path,
        &media,
        expected_owner(&root),
    );
    assert!(previous.exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn managed_video_cleanup_stops_when_config_has_duplicate_keys() {
    let root = test_root("cleanup-duplicate");
    let media = root.join("media");
    fs::create_dir_all(&media).unwrap();
    make_private_directory(&root);
    make_private_directory(&media);
    let previous = media.join("custom-break-video-previous.mp4");
    fs::write(&previous, b"previous").unwrap();
    make_private(&previous);
    let break_path = root.join(super::BREAK_CONFIG_FILE);
    fs::write(
        &break_path,
        r#"{"schemaVersion":1,"break":{"videoFile":"custom-break-video-expected.mp4","videoFile":"custom-break-video-expected.mp4"}}"#,
    )
    .unwrap();
    make_private(&break_path);

    cleanup_previous_managed_video(
        Some("custom-break-video-previous.mp4"),
        Some("custom-break-video-expected.mp4"),
        &break_path,
        &media,
        expected_owner(&root),
    );
    assert!(previous.exists());
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn group_readable_or_hard_linked_config_files_fail_closed() {
    let root = test_root("permissions");
    fs::create_dir_all(&root).unwrap();
    let config_path = root.join("runtime.json");
    fs::write(&config_path, r#"{"schemaVersion":1}"#).unwrap();
    fs::set_permissions(&config_path, fs::Permissions::from_mode(0o640)).unwrap();
    assert_eq!(
        load_runtime_config_from(&config_path, &root.join("media"), expected_owner(&root),),
        RuntimeFeatureConfig::disabled("invalid")
    );

    make_private(&config_path);
    fs::hard_link(&config_path, root.join("runtime-copy.json")).unwrap();
    assert_eq!(
        load_runtime_config_from(&config_path, &root.join("media"), expected_owner(&root),),
        RuntimeFeatureConfig::disabled("invalid")
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn unsafe_managed_video_files_fall_back_without_exposing_the_path() {
    use std::os::unix::fs::symlink;

    let root = test_root("unsafe-managed-video");
    let media = root.join("media");
    fs::create_dir_all(&media).unwrap();
    make_private_directory(&root);
    make_private_directory(&media);
    let config_path = root.join("runtime.json");
    fs::write(&config_path, r#"{"schemaVersion":1}"#).unwrap();
    make_private(&config_path);
    let break_path = root.join(super::BREAK_CONFIG_FILE);
    fs::write(
        &break_path,
        r#"{"schemaVersion":1,"break":{"videoFile":"custom-break-video-current.mp4"}}"#,
    )
    .unwrap();
    make_private(&break_path);
    let managed = media.join("custom-break-video-current.mp4");
    fs::write(&managed, b"managed video").unwrap();
    fs::set_permissions(&managed, fs::Permissions::from_mode(0o644)).unwrap();

    let readable = load_runtime_config_from(&config_path, &media, expected_owner(&root));
    assert!(readable.break_video_configured);
    assert_eq!(readable.break_video_path, None);

    make_private(&managed);
    let hard_link = media.join("managed-video-copy.mp4");
    fs::hard_link(&managed, &hard_link).unwrap();
    let linked = load_runtime_config_from(&config_path, &media, expected_owner(&root));
    assert!(linked.break_video_configured);
    assert_eq!(linked.break_video_path, None);
    fs::remove_file(hard_link).unwrap();

    fs::remove_file(&managed).unwrap();
    let outside = root.join("outside.mp4");
    fs::write(&outside, b"outside").unwrap();
    make_private(&outside);
    symlink(&outside, &managed).unwrap();
    let symlinked = load_runtime_config_from(&config_path, &media, expected_owner(&root));
    assert!(symlinked.break_video_configured);
    assert_eq!(symlinked.break_video_path, None);

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn invalid_break_settings_never_disable_adapter_permissions() {
    let root = test_root("invalid-break-settings-isolated");
    fs::create_dir_all(&root).unwrap();
    make_private_directory(&root);
    let config_path = root.join("runtime.json");
    let break_path = root.join(super::BREAK_CONFIG_FILE);
    fs::write(&config_path, r#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":true}}"#).unwrap();
    make_private(&config_path);
    for payload in [
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":null}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":[-1]}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":[1.5]}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":["09:30"]}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":[99999]}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":[]}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":[600,600]}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":[900,600]}}"#,
        r#"{"schemaVersion":1,"break":{"eyeEnabled":true,"eyeMinutes":[600],"danceMinutes":[600]}}"#,
    ] {
        fs::write(&break_path, payload).unwrap();
        make_private(&break_path);
        let loaded = load_runtime_config_from(&config_path, &root.join("media"), expected_owner(&root));
        assert_eq!(loaded.config_state, "ready", "payload={payload}");
        assert!(loaded.codex_session_access_enabled, "payload={payload}");
        assert_eq!(loaded.schedule, super::BreakSchedule::default(), "payload={payload}");
        assert!(!loaded.schedule.eye_enabled, "payload={payload}");
    }
    fs::remove_dir_all(root).unwrap();
}

#[cfg(target_os = "macos")]
#[test]
fn private_support_dir_is_safe_accepts_physical_paths_and_rejects_symlinks_and_non_normalized() {
    use std::os::unix::fs::symlink;

    let root = test_root("support-dir-safety");
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    let canonical_root = fs::canonicalize(&root).unwrap();
    let support = canonical_root.join("support");
    fs::create_dir_all(&support).unwrap();
    make_private_directory(&support);

    assert!(super::private_support_dir_is_safe(&support).unwrap());
    assert!(
        super::private_support_dir_is_safe(&canonical_root.join("missing-support")).unwrap()
    );

    let alias = canonical_root.join("alias-support");
    symlink(&support, &alias).unwrap();
    let dangling = canonical_root.join("dangling-alias");
    symlink(canonical_root.join("nonexistent-target"), &dangling).unwrap();
    let base_str = canonical_root.to_str().unwrap();
    for bad in [
        alias.to_str().unwrap().to_string(),
        alias.join("missing-child").to_str().unwrap().to_string(),
        dangling.join("missing-child").to_str().unwrap().to_string(),
        format!("{base_str}//missing-child"),
        format!("{base_str}/./missing-child"),
        format!("{base_str}/missing-child/"),
    ] {
        assert!(
            !super::private_support_dir_is_safe(std::path::Path::new(&bad)).unwrap(),
            "expected rejection for {bad}"
        );
    }

    fs::remove_dir_all(&canonical_root).unwrap();
}

#[test]
fn runtime_config_rejects_array_encoded_structs() {
    for bad in [
        r#"[1]"#,
        r#"{"schemaVersion":1,"codex":[true,true,true]}"#,
        r#"{"schemaVersion":1,"claude":[true,true]}"#,
        r#"{"schemaVersion":1,"antigravity":[true,true,true]}"#,
        r#"{"schemaVersion":1,"grokBuild":[true]}"#,
    ] {
        assert!(parse_runtime_config(bad).is_err(), "expected rejection for {bad}");
    }
    assert!(parse_break_settings(r#"{"schemaVersion":1,"break":[true,true]}"#).is_err());
}

#[cfg(unix)]
#[test]
fn read_private_config_rejects_symlinks_hardlinks_fifos_special_modes_and_oversized_files() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{symlink, PermissionsExt};

    let root = test_root("read-private-config-safety");
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    make_private_directory(&root);
    let owner = expected_owner(&root);

    let valid_path = root.join("valid.json");
    fs::write(&valid_path, r#"{"schemaVersion":1}"#).unwrap();
    fs::set_permissions(&valid_path, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        super::fs_ops::read_private_config(&valid_path, owner).unwrap().as_deref(),
        Some(r#"{"schemaVersion":1}"#)
    );

    // Symlink must fail closed without following target.
    let link_path = root.join("link.json");
    symlink(&valid_path, &link_path).unwrap();
    assert!(super::fs_ops::read_private_config(&link_path, owner).is_err());

    // Hardlink (nlink > 1) must fail closed.
    let hardlink_source = root.join("hardlink-src.json");
    let hardlink_alias = root.join("hardlink-alias.json");
    fs::write(&hardlink_source, r#"{"schemaVersion":1}"#).unwrap();
    fs::set_permissions(&hardlink_source, fs::Permissions::from_mode(0o600)).unwrap();
    fs::hard_link(&hardlink_source, &hardlink_alias).unwrap();
    assert!(super::fs_ops::read_private_config(&hardlink_source, owner).is_err());

    // FIFO / non-regular file must fail closed immediately without blocking.
    let fifo_path = root.join("config.fifo");
    let c_fifo = CString::new(fifo_path.as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);
    assert!(super::fs_ops::read_private_config(&fifo_path, owner).is_err());

    // Group/other permissions and special bits must fail closed.
    let group_readable = root.join("group.json");
    fs::write(&group_readable, r#"{"schemaVersion":1}"#).unwrap();
    fs::set_permissions(&group_readable, fs::Permissions::from_mode(0o640)).unwrap();
    assert!(super::fs_ops::read_private_config(&group_readable, owner).is_err());

    let sticky = root.join("sticky.json");
    fs::write(&sticky, r#"{"schemaVersion":1}"#).unwrap();
    for bad_mode in [0o1600, 0o400, 0o700] {
        fs::set_permissions(&sticky, fs::Permissions::from_mode(bad_mode)).unwrap();
        assert!(
            super::fs_ops::read_private_config(&sticky, owner).is_err(),
            "runtime.json mode {:o} must fail closed matching Node private-config",
            bad_mode
        );
    }

    // Oversized file (> 64 KiB) must fail closed.
    let oversized = root.join("oversized.json");
    fs::write(&oversized, vec![b' '; (64 * 1024) + 1]).unwrap();
    fs::set_permissions(&oversized, fs::Permissions::from_mode(0o600)).unwrap();
    assert!(super::fs_ops::read_private_config(&oversized, owner).is_err());

    // Wrong owner must fail closed.
    let wrong_owner = owner.map(|uid| uid.wrapping_add(1));
    assert!(super::fs_ops::read_private_config(&valid_path, wrong_owner).is_err());

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn break_ipc_view_redacts_filesystem_paths_and_host_privacy_flags() {
    let mut cfg = super::RuntimeFeatureConfig::disabled("ready");
    cfg.custom_media_capability = super::CustomMediaCapability::Available;
    cfg.break_video_path = Some("/Users/example/Library/Application Support/CodingLights/media/custom.mp4".into());
    cfg.break_video_configured = true;
    cfg.antigravity_hook_access_enabled = true;
    cfg.codex_quota_network_access_enabled = true;
    cfg.claude_conversation_metadata_access_enabled = true;

    let ipc_view = cfg.into_break_ipc_view();
    let json_text = serde_json::to_string(&ipc_view).unwrap();
    assert!(!json_text.contains("/Users/example"), "break IPC must never leak filesystem paths: {json_text}");
    assert!(!json_text.contains("Application Support"), "break IPC must never leak filesystem paths: {json_text}");
    assert!(!json_text.contains("custom.mp4"), "break IPC must never leak managed media filename: {json_text}");
    assert!(!json_text.contains("antigravityHookAccessEnabled"), "break IPC must omit host privacy flags: {json_text}");
    assert!(!json_text.contains("codexQuotaNetworkAccessEnabled"), "break IPC must omit quota flags: {json_text}");
    assert!(!json_text.contains("claudeConversationMetadataAccessEnabled"), "break IPC must omit metadata flags: {json_text}");
    let url = ipc_view.break_video_path.unwrap();
    assert!(
        url.starts_with("break-media://localhost/custom?v=") || url.starts_with("http://break-media.localhost/custom?v="),
        "expected opaque break-media URL, got {url}"
    );
}
