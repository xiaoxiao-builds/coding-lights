use super::{
    validated_thread_id, validated_tty, TerminalApp,
    ITERM_FOCUS_SCRIPT, ITERM_VISIBLE_TTY_SCRIPT, TERMINAL_FOCUS_SCRIPT,
    TERMINAL_VISIBLE_TTY_SCRIPT,
};

#[test]
fn terminal_identifier_is_narrow_and_normalized() {
    assert_eq!(validated_tty(Some("/dev/ttys001")).unwrap(), "ttys001");
    assert!(validated_tty(Some("ttys001\" & do shell script \"id")).is_err());
    assert!(validated_tty(Some("../ttys001")).is_err());
    assert!(validated_tty(None).is_err());
}

#[test]
fn codex_thread_requires_one_plain_uuid() {
    let id = "00000001-0000-7000-9000-000000000001";
    assert_eq!(validated_thread_id(Some(id)).unwrap(), id);
    assert!(validated_thread_id(Some(&format!("prefix-{id}"))).is_err());
    assert!(validated_thread_id(None).is_err());
}

#[test]
fn claude_app_focus_is_not_accepted_as_a_conversation_jump() {
    assert!(serde_json::from_value::<super::ResolvedJumpTarget>(serde_json::json!({
        "kind": "claude_application"
    }))
    .is_err());
}

fn target(fields: serde_json::Value) -> super::ResolvedJumpTarget {
    let mut fields = fields;
    fields["handle"] = "a".repeat(64).into();
    fields["target_label"] = "Fixture".into();
    fields["planned_precision"] = "exact_session".into();
    serde_json::from_value(fields).unwrap()
}

#[cfg(target_os = "macos")]
#[test]
fn jump_error_payload_only_exposes_the_code_and_application_name() {
    let error = super::JumpError::AutomationPermissionRequired { target: "iTerm2" };
    assert_eq!(serde_json::to_value(error).unwrap(),
        serde_json::json!({"code": "automation_permission_required", "target": "iTerm2"}));
}

#[test]
fn untrusted_actions_fail_before_os_calls() {
    use serde_json::json;
    for fields in [
        json!({"kind":"app_window","bundle_id":"foreign.app"}),
        json!({"kind":"ax_focus","bundle_id":"foreign.app","detail":"safe"}),
        json!({"kind":"ax_focus","bundle_id":super::CURSOR_BUNDLE_ID,"detail":"aaaa0006-0000-4000-8000-000000000006"}),
        json!({"kind":"ax_focus","bundle_id":super::ANTIGRAVITY_BUNDLE_ID,"detail":"../unsafe"}),
        json!({"kind":"ax_focus","bundle_id":super::ANTIGRAVITY_BUNDLE_ID,"detail":"safe","sidebarProjectId":"not-a-uuid"}),
        json!({"kind":"deep_link_uri","uri":"https://example.invalid"}),
        json!({"kind":"deep_link_uri","uri":"codex://threads/../other"}),
        json!({"kind":"deep_link_uri","uri":"claude://code/continue?session=last"}),
        json!({"kind":"deep_link_uri","uri":"cursor://anysphere.cursor-deeplink/agent?id=../other"}),
        json!({"kind":"deep_link_uri","uri":"cursor://anysphere.cursor-deeplink/agent?id=bc-00000001-0000-7000-9000-000000000001"}),
        json!({"kind":"terminal_tty","terminalApp":"terminal","detail":"tty/path"}),
    ] {
        assert!(super::perform_jump_sync(target(fields)).is_err());
    }
}

#[test]
fn antigravity_conversation_requires_one_safe_path_segment() {
    use super::validated_antigravity_conversation_id as validate;
    let max = "a".repeat(256);
    for valid in ["Antigravity_fixture-1.2", "00000001-0000-7000-9000-000000000001", max.as_str()] {
        assert_eq!(validate(Some(valid)).unwrap(), valid);
    }
    for invalid in ["", " unknown", "unknown", ".", "..", "test..id", "../test", "test/other",
        "test\\other", "test id", "test%2fother", "test?other", "test#other", " test", "test\n", "会话",
        "antigravity-app", "antigravity-app-process-50-fixture", &"a".repeat(257)] {
        assert!(validate(Some(invalid)).is_err(), "{invalid:?}");
    }
    assert!(validate(None).is_err());
    let selected = target(serde_json::json!({
        "kind": "ax_focus", "bundle_id": super::ANTIGRAVITY_BUNDLE_ID, "detail": "fixture",
        "sidebarProjectId": "38e2f1c0-aef6-4700-8768-33073bc0854f",
        "unlinked": true,
    }));
    assert!(matches!(selected.action, super::JumpAction::AxFocus {
        unlinked: true, project_name: None, workspace_name: None,
        sidebar_project_id: Some(ref id), ..
    } if id == "38e2f1c0-aef6-4700-8768-33073bc0854f"));
}

#[test]
fn antigravity_two_local_conversations_require_the_clicked_destination() {
    let page = "http://127.0.0.1:12345/c/first?project=sample";
    let link = "http://127.0.0.1:12345/c/second";
    assert_eq!(super::antigravity_page_origin(page), Some("http://127.0.0.1:12345"));
    assert!(super::antigravity_link_matches(link, "second"));
    assert_ne!(super::antigravity_web_area_conversation_from_url(page), Some("second"));
    assert_eq!(super::antigravity_web_area_conversation_from_url(link), Some("second"));
}

#[test]
fn antigravity_url_matches_only_the_complete_loopback_conversation_path() {
    let id = "Thread-1._x";
    for href in [
        "/c/Thread-1._x",
        "/c/Thread-1._x?workspaceUri=file%3A%2F%2F%2FUsers%2Fdemo",
        "https://127.0.0.1:12345/c/Thread-1._x",
        "https://127.0.0.1:12345/c/Thread-1._x?workspaceUri=file%3A%2F%2F%2FUsers%2Fdemo&project=outside-of-project",
        "https://[::1]:65535/c/Thread-1._x",
        "https://127.0.0.1/c/Thread-1._x",
        "https://[::1]/c/Thread-1._x",
    ] {
        assert!(super::antigravity_link_matches(href, id), "{href:?}");
    }
    for href in [
        "/c/Thread-1._x?mode=hub#entry",
        "/c/Thread-1._x?mode=hub",
        "/c/Thread-1._x?",
        "https://127.0.0.1:12345/c/Thread-1._x#entry",
        "http://127.0.0.1/c/Thread-1._x", "https://localhost:12345/c/Thread-1._x",
        "http://localhost/c/Thread-1._x",
        "", "/c/thread-1._x", "/c/Thread-1._x-extra", "/c/Thread-1._x/", "/c/../c/Thread-1._x",
        "/c/%54hread-1._x", "/path/c/Thread-1._x", "/history?next=/c/Thread-1._x",
        "/c/Thread-1._x\0extra", "/c/Thread-1._x\n", " /c/Thread-1._x",
        "https://example.invalid/c/Thread-1._x", "https://127.0.0.1.example.invalid/c/Thread-1._x",
        "https://localhost.example.invalid/c/Thread-1._x", "https://localhost@example.invalid/c/Thread-1._x",
        "https://127.0.0.1@example.invalid/c/Thread-1._x", "//example.invalid/c/Thread-1._x",
        "ftp://127.0.0.1:12345/c/Thread-1._x", "https://127.0.0.1:0/c/Thread-1._x",
        "https://127.0.0.1:65536/c/Thread-1._x", "https://127.0.0.1:12345//c/Thread-1._x",
        "https://127.0.0.1/c/../c/Thread-1._x", "https://127.0.0.1\\evil.invalid/c/Thread-1._x",
    ] {
        assert!(!super::antigravity_link_matches(href, id), "{href:?}");
    }
    let exact_label = |label, project| super::project_label_rank(label, &[project], false) == 2;
    assert!(exact_label("immersive_creator", "immersive_creator"));
    assert!(exact_label("  folder immersive_creator ", "immersive_creator"));
    assert!(exact_label("folder immersive_creator keyboard_arrow_down", "immersive_creator"));
    assert!(exact_label("cloud immersive_creator", "immersive_creator"));
    assert!(exact_label("Conversations", "Conversations"));
    assert!(exact_label("Conversations keyboard_arrow_down", "Conversations"));
    assert!(exact_label("Conversationskeyboard_arrow_down", "Conversations"));
    assert!(exact_label("Conversations chevron_right", "Conversations"));
    assert!(exact_label("Standalone keyboard_arrow_down", "Standalone"));
    assert!(!exact_label("Pinned Conversations", "Conversations"));
    assert!(!exact_label("Pinned Conversations keyboard_arrow_down", "Conversations"));
    assert!(!exact_label("folder immersive_creator_v2", "immersive_creator"));
    assert!(!exact_label("folder_open immersive_creator", "immersive_creator"));
}

#[test]
fn antigravity_web_area_filter_requires_numeric_loopback_and_explicit_http_port() {
    for allowed in [
        "http://127.0.0.1:43127/",
        "http://[::1]:43127/",
        "https://127.0.0.1:58370/",
        "https://127.0.0.1:58370/c/Thread-1._x",
        "https://127.0.0.1:58370/c/Thread-1._x?project=abc",
        "https://127.0.0.1/c/Thread-1._x#section",
        "https://[::1]:58370/custom",
        "https://[::1]/",
    ] {
        assert!(super::antigravity_page_origin(allowed).is_some(), "{allowed:?}");
    }
    for rejected in [
        "",
        "/c/Thread-1._x",
        "http://127.0.0.1/",
        "http://[::1]/",
        "http://localhost:43127/",
        "http://127.0.0.1:0/",
        "http://127.0.0.1:65536/",
        "http://127.0.0.1:43127@other.invalid/",
        "http://127.0.0.1.example.invalid:43127/",
        "data:text/html,<html></html>",
        "about:blank",
        "https://localhost:58370/",
        "https://example.invalid/c/Thread-1._x",
        "https://127.0.0.1:0/",
        "https://127.0.0.1:65536/",
        "https://127.0.0.1:58370/c/Thread-1._x\n",
        "https://127.0.0.1\\evil.invalid/",
    ] {
        assert!(super::antigravity_page_origin(rejected).is_none(), "{rejected:?}");
    }
    assert_eq!(
        super::antigravity_web_area_conversation_from_url("https://127.0.0.1:58370/c/Thread-1._x?view=split#msg"),
        Some("Thread-1._x"),
    );
    assert_eq!(
        super::antigravity_web_area_conversation_from_url("https://[::1]:58370/c/Thread-1._x#top"),
        Some("Thread-1._x"),
    );
    for non_matching in [
        "https://127.0.0.1:58370/",
        "https://127.0.0.1:58370/c/Thread-1._x/extra",
        "https://127.0.0.1:58370/c/../c/Thread-1._x",
        "http://127.0.0.1:58370/c/Thread-1._x/other",
        "https://example.invalid/c/Thread-1._x",
        "/c/Thread-1._x",
    ] {
        assert_eq!(super::antigravity_web_area_conversation_from_url(non_matching), None, "{non_matching:?}");
    }
}

#[test]
fn cursor_agent_deeplink_validates_uuid_and_schedules_grok_build_follow_up() {
    let invalid = super::grok_build::open_cursor_agent_deeplink("/tmp/fixture");
    assert_eq!(serde_json::to_value(invalid.unwrap_err()).unwrap(),
        serde_json::json!({"code": "invalid_session_id"}));

    let cursor_id = "AAAA0006-0000-4000-8000-000000000006";
    let cursor_action = target(serde_json::json!({
        "kind": "deep_link_uri",
        "uri": format!("cursor://anysphere.cursor-deeplink/agent?id={cursor_id}"),
    }))
    .action;
    assert_eq!(
        super::deep_link_follow_up(&cursor_action),
        Some(super::DeepLinkWakeLane::GrokBuild),
    );
    assert_eq!(super::DeepLinkWakeLane::GrokBuild.lane_name(), "grok-build");

    let invalid_follow_up = target(serde_json::json!({
        "kind": "deep_link_uri",
        "uri": "cursor://anysphere.cursor-deeplink/agent?id=not-a-uuid",
    }))
    .action;
    assert_eq!(super::deep_link_follow_up(&invalid_follow_up), None);
}

#[test]
fn claude_uri_requires_a_plain_local_host_uuid_and_never_imports_a_cli_session() {
    let id = "local_aaaa0006-0000-4000-8000-000000000006";
    assert_eq!(
        super::claude_session_uri(Some(id)).unwrap(),
        (id.to_string(), format!("claude://code/continue?session={id}"))
    );
    for invalid in [
        "",
        "last",
        "aaaa0006-0000-4000-8000-000000000006",
        "local_../other",
        "claude://resume?session=test",
        "local_aaaa0006-0000-4000-8000-000000000006?q=private",
        "local_AAAA0006-0000-4000-8000-000000000006",
    ] {
        assert!(super::claude_session_uri(Some(invalid)).is_err());
    }
    assert!(super::claude_session_uri(None).is_err());
}

#[test]
fn terminal_target_requires_one_explicit_terminal_host() {
    use serde_json::json;
    let fields = json!({"kind":"terminal_tty", "detail":"ttys000", "terminalApp":"terminal"});
    let selected = target(fields.clone());
    assert!(matches!(selected.action, super::JumpAction::TerminalTty {
        terminal_app: TerminalApp::Terminal, workspace_fallback: false, ..
    }));
    let mut wire = fields;
    wire["handle"] = "a".repeat(64).into();
    wire["target_label"] = "Fixture".into();
    wire["planned_precision"] = "exact_session".into();
    for (key, value) in [("command", "foreign"), ("terminalApp", "foreign")] {
        let mut invalid = wire.clone();
        invalid[key] = value.into();
        assert!(serde_json::from_value::<super::ResolvedJumpTarget>(invalid).is_err());
    }
    wire.as_object_mut().unwrap().remove("terminalApp");
    assert!(serde_json::from_value::<super::ResolvedJumpTarget>(wire).is_err());
}

#[test]
fn terminal_scripts_receive_the_tty_as_data() {
    for script in [TERMINAL_FOCUS_SCRIPT, ITERM_FOCUS_SCRIPT] {
        assert!(script.contains("item 1 of argv"));
        assert!(!script.contains("System Events"));
        assert!(!script.contains("do shell script"));
    }
    assert!(TERMINAL_FOCUS_SCRIPT.contains("application id \"com.apple.Terminal\""));
    assert!(ITERM_FOCUS_SCRIPT.contains("application id \"com.googlecode.iterm2\""));
    assert!(!ITERM_FOCUS_SCRIPT.contains("application \"iTerm2\""));
    assert_eq!(TerminalApp::Terminal.display_name(), "Terminal");
    assert_eq!(TerminalApp::Iterm2.display_name(), "iTerm2");
    assert_eq!(TerminalApp::Terminal.bundle_id(), "com.apple.Terminal");
    assert_eq!(TerminalApp::Iterm2.bundle_id(), "com.googlecode.iterm2");
    assert!(TERMINAL_FOCUS_SCRIPT.contains("set miniaturized of w to false"));
    assert!(ITERM_FOCUS_SCRIPT.contains("set miniaturized of w to false"));
}

#[test]
fn visible_terminal_query_does_not_use_accessibility_automation() {
    for script in [TERMINAL_VISIBLE_TTY_SCRIPT, ITERM_VISIBLE_TTY_SCRIPT] {
        assert!(script.contains("tty"));
        assert!(script.contains("current") || script.contains("selected tab"));
        assert!(!script.contains("System Events"));
        assert!(!script.contains("do shell script"));
    }
}

#[test]
fn async_deep_links_share_the_lane_wake_follow_up_without_codex_foreground_nudge() {
    let codex_id = "01A27369-A5C5-7B13-9788-4267A48F9569";
    let codex_action = target(serde_json::json!({
        "kind": "deep_link_uri",
        "uri": format!("codex://threads/{codex_id}"),
    }))
    .action;
    assert_eq!(
        super::deep_link_follow_up(&codex_action),
        Some(super::DeepLinkWakeLane::Codex),
    );
    assert_eq!(super::DeepLinkWakeLane::Codex.lane_name(), "codex");
    assert_eq!(super::DeepLinkWakeLane::Antigravity.lane_name(), "antigravity");
    assert_eq!(
        super::completion_wake_lane("codex-desktop"),
        Some(super::DeepLinkWakeLane::Codex),
    );
    assert_eq!(
        super::completion_wake_lane("claude-code"),
        Some(super::DeepLinkWakeLane::Claude),
    );
    assert_eq!(
        super::completion_wake_lane("grok-build"),
        Some(super::DeepLinkWakeLane::GrokBuild),
    );
    assert_eq!(
        super::completion_wake_lane("antigravity"),
        Some(super::DeepLinkWakeLane::Antigravity),
    );
    assert_eq!(super::completion_wake_lane("custom-agent"), None);

    let grok_id = "01a27369-a5c5-7b13-9788-4267a48f9569";
    let grok_action = target(serde_json::json!({
        "kind": "deep_link_uri",
        "uri": format!("cursor://anysphere.cursor-deeplink/agent?id={grok_id}"),
    }))
    .action;
    assert_eq!(
        super::deep_link_follow_up(&grok_action),
        Some(super::DeepLinkWakeLane::GrokBuild),
    );

    let claude_action = target(serde_json::json!({
        "kind": "deep_link_uri",
        "uri": "claude://code/continue?session=local_00000001-0000-7000-9000-000000000001",
    }))
    .action;
    assert_eq!(
        super::deep_link_follow_up(&claude_action),
        Some(super::DeepLinkWakeLane::Claude),
    );
    assert_eq!(super::DeepLinkWakeLane::Claude.lane_name(), "claude");
    assert_eq!(super::DEEP_LINK_WAKE_DELAYS_MS, [500, 1_500]);

    let terminal_action = target(serde_json::json!({
        "kind": "terminal_tty",
        "detail": "ttys001",
        "terminalApp": "terminal",
    }))
    .action;
    assert_eq!(super::deep_link_follow_up(&terminal_action), None);

    // Same-lane superseding cancels remaining wake steps, while another lane stays independent.
    let codex_counter = std::sync::atomic::AtomicU64::new(0);
    let claude_counter = std::sync::atomic::AtomicU64::new(0);
    let codex_seq = codex_counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let claude_seq = claude_counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let mut codex_wakes = 0usize;
    super::run_deep_link_wake_schedule(&codex_counter, codex_seq, &[0, 0], || {
        codex_wakes += 1;
        // Simulate a newer Codex jump superseding this schedule after the first wake.
        codex_counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    });
    assert_eq!(codex_wakes, 1);

    let mut claude_wakes = 0usize;
    super::run_deep_link_wake_schedule(&claude_counter, claude_seq, &[0, 0], || {
        claude_wakes += 1;
    });
    assert_eq!(claude_wakes, 2);
}

#[test]
fn plan_native_jump_target_maps_all_four_hosts_inside_rust() {
    use coding_lights_core::types::{ClientSurface, EventPlatform};
    use coding_lights_engine::ResolvedJumpTarget as EngineTarget;

    let handle = "b".repeat(64);
    let make = |agent: &str, task_id: &str| EngineTarget {
        engine_epoch: "engine-test".into(),
        authorization_epoch: 1,
        project_id: "proj-1".into(),
        project_name: "Demo".into(),
        task_id: task_id.into(),
        agent: agent.into(),
        target_label: agent.into(),
        current_status: "waiting_confirm".into(),
        platform: EventPlatform::Macos,
        cwd: Some("/tmp/demo".into()),
        surface: Some(ClientSurface::Desktop),
        tty: None,
        reply_origin_surface: None,
        reply_origin_tty: None,
        host_session_id: None,
        sidebar_project_id: None,
        generation: "g1".into(),
        completion_id: None,
    };

    // 1. Claude desktop requires explicit `local_<uuid>` host_session_id
    let claude_no_id = make("claude-code", "claude-1");
    assert!(super::plan_native_jump_target(&claude_no_id, &handle).is_none());
    let mut claude_ok = claude_no_id;
    claude_ok.host_session_id = Some("local_00000001-0000-4000-8000-000000000001".into());
    let planned_claude = super::plan_native_jump_target(&claude_ok, &handle).unwrap();
    assert!(matches!(
        planned_claude.action,
        super::JumpAction::DeepLinkUri { ref uri }
            if uri == "claude://code/continue?session=local_00000001-0000-4000-8000-000000000001"
    ));

    // 2. Codex desktop UUID maps directly to codex://threads/<uuid>
    let codex_ok = make("codex-desktop", "00000002-0000-4000-8000-000000000002");
    let planned_codex = super::plan_native_jump_target(&codex_ok, &handle).unwrap();
    assert!(matches!(
        planned_codex.action,
        super::JumpAction::DeepLinkUri { ref uri }
            if uri == "codex://threads/00000002-0000-4000-8000-000000000002"
    ));

    // 3. Grok Build hook UUID maps to cursor://anysphere.cursor-deeplink/agent?id=<uuid>
    let grok_ok = make("grok-build", "grok-build-hook-00000003-0000-4000-8000-000000000003");
    let planned_grok = super::plan_native_jump_target(&grok_ok, &handle).unwrap();
    assert!(matches!(
        planned_grok.action,
        super::JumpAction::DeepLinkUri { ref uri }
            if uri == "cursor://anysphere.cursor-deeplink/agent?id=00000003-0000-4000-8000-000000000003"
    ));

    // 4. Antigravity desktop conversation (UUID or valid non-UUID conversation ID) maps to AxFocus with sidebar_project_id
    let mut ag_ok = make("antigravity", "00000004-0000-4000-8000-000000000004");
    ag_ok.sidebar_project_id = Some("00000005-0000-4000-8000-000000000005".into());
    let planned_ag = super::plan_native_jump_target(&ag_ok, &handle).unwrap();
    assert!(matches!(
        planned_ag.action,
        super::JumpAction::AxFocus {
            ref bundle_id,
            ref detail,
            ref sidebar_project_id,
            ..
        }
            if bundle_id == super::ANTIGRAVITY_BUNDLE_ID
                && detail == "00000004-0000-4000-8000-000000000004"
                && sidebar_project_id.as_deref() == Some("00000005-0000-4000-8000-000000000005")
    ));

    let ag_slug = make("antigravity", "Conv_Slug-42");
    let planned_ag_slug = super::plan_native_jump_target(&ag_slug, &handle).unwrap();
    assert!(matches!(
        planned_ag_slug.action,
        super::JumpAction::AxFocus { ref bundle_id, ref detail, .. }
            if bundle_id == super::ANTIGRAVITY_BUNDLE_ID && detail == "Conv_Slug-42"
    ));
}
