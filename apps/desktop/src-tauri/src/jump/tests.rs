use super::{
    terminal_app_from_bundle_id, validated_thread_id, validated_tty, TerminalApp,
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

#[test]
fn untrusted_actions_fail_before_os_calls() {
    use serde_json::json;
    for fields in [
        json!({"kind":"app_window","bundle_id":"foreign.app"}),
        json!({"kind":"ax_focus","bundle_id":"foreign.app","detail":"safe"}),
        json!({"kind":"ax_focus","bundle_id":super::ANTIGRAVITY_BUNDLE_ID,"detail":"../unsafe"}),
        json!({"kind":"ax_focus","bundle_id":super::ANTIGRAVITY_BUNDLE_ID,"detail":"safe","sidebarProjectId":"not-a-uuid"}),
        json!({"kind":"deep_link_uri","uri":"https://example.invalid"}),
        json!({"kind":"deep_link_uri","uri":"codex://threads/../other"}),
        json!({"kind":"deep_link_uri","uri":"claude://code/continue?session=last"}),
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
fn cursor_conversation_target_deserializes_with_uuid_and_title() {
    let selected = target(serde_json::json!({"kind":"ax_focus","bundle_id":super::CURSOR_BUNDLE_ID,
        "detail":"aaaa0006-0000-4000-8000-000000000006","conversationTitle":"Fixture","workspaceName":"/tmp/fixture"}));
    assert!(matches!(selected.action, super::JumpAction::AxFocus { conversation_title: Some(_), .. }));
    let invalid = super::grok_build::open_cursor_conversation(Some("/tmp/fixture"), Some("Fixture"), None);
    assert_eq!(invalid.unwrap_err(), "Grok Build 对话标识无效");
    #[cfg(target_os = "macos")]
    {
        assert!(super::macos_ax::grok_build::is_cursor_agents_title_text("Grok Build 3.32.24"));
        assert!(super::macos_ax::grok_build::is_cursor_agents_title_text("Grok Build"));
        assert!(super::macos_ax::grok_build::is_cursor_agents_title_text("Grok Build Agents"));
        assert!(super::macos_ax::grok_build::is_cursor_agents_title_text("Cursor Agents"));
        assert!(!super::macos_ax::grok_build::is_cursor_agents_title_text("Grok Build - project"));
        assert!(!super::macos_ax::grok_build::is_cursor_agents_title_text("project — Grok Build"));
        assert!(!super::macos_ax::grok_build::is_cursor_agents_title_text("Cursor"));
    }
}

#[test]
fn cursor_conversation_title_trims_and_bounds_utf16_and_rejects_controls() {
    use super::grok_build::validated_cursor_conversation_title as validate;
    let max = "😀".repeat(128);
    assert_eq!(validate(Some(&format!(" {max} "))), Some(max.as_str()));
    assert!(validate(Some(&format!("{max}x"))).is_none());
    for value in [None, Some(""), Some("   "), Some("\nFixture"), Some("a\u{0085}b"), Some("a\0b")] {
        assert!(validate(value).is_none());
    }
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
fn visible_terminal_query_is_exact_and_does_not_use_accessibility_automation() {
    assert!(matches!(
        terminal_app_from_bundle_id("com.apple.Terminal"),
        Some(TerminalApp::Terminal)
    ));
    assert!(matches!(
        terminal_app_from_bundle_id("com.googlecode.iterm2"),
        Some(TerminalApp::Iterm2)
    ));
    assert!(terminal_app_from_bundle_id("com.example.Terminal").is_none());
    for script in [TERMINAL_VISIBLE_TTY_SCRIPT, ITERM_VISIBLE_TTY_SCRIPT] {
        assert!(script.contains("tty"));
        assert!(script.contains("current") || script.contains("selected tab"));
        assert!(!script.contains("System Events"));
        assert!(!script.contains("do shell script"));
    }
}
