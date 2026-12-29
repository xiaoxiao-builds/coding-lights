use crate::hook_runtime::{
    InteractionIdentity, OptionalField, base_event_map, canonical_uuid, delegation_hint,
    interaction_open, interaction_resolve, optional_bounded_field,
};
use crate::http::{Connection, Request};
use crate::support::HookConfig;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

pub use coding_lights_native_helper::managed_hooks::GROK_BUILD_EVENTS as EVENTS;

pub fn publish(event: &str, config: HookConfig, deadline: Instant, fixture: bool, timestamp: String) -> io::Result<()> {
    let mut random = [0u8; 16];
    getrandom::getrandom(&mut random).map_err(|_| io::ErrorKind::Other)?;
    let attempt = format!("{:032x}", u128::from_be_bytes(random));
    let receipt_deadline = deadline.min(Instant::now() + Duration::from_millis(100));
    let mut connection = Connection::open(config.port, &config.token()?, receipt_deadline)?;
    let receipt = connection.request(Request::Receipt(&attempt, "entered"), &[], receipt_deadline)?;
    if !receipt.reusable || !receipt.accepted() {
        return Ok(());
    }

    let phase = match crate::input::read(deadline).and_then(|bytes| {
        if bytes.is_empty() { Ok(json!({})) } else { crate::hook_metadata::grok(&bytes) }
    }) {
        Err(_) => "input_rejected",
        Ok(payload) => {
            let Some(event) = build_event_with_orchestrator(
                event,
                &payload,
                &config.support,
                &timestamp,
                || if fixture { None } else { crate::process::orchestrator_agent("grok-build") },
            ) else {
                connection.request(Request::Receipt(&attempt, "event_ignored"), &[], deadline)?;
                return Ok(());
            };
            let body = serde_json::to_vec(&event)?;
            let response = connection.request(Request::Event(Some(&attempt)), &body, deadline)?;
            if response.accepted() || !response.reusable || !(400..=599).contains(&response.status) {
                return Ok(());
            }
            "delivery_failed"
        }
    };
    connection.request(Request::Receipt(&attempt, phase), &[], deadline)?;
    Ok(())
}

/// Fail-closed boolean subagent flag check: only absent, `false`, or `"false"`
/// indicate a main session; null or any other value fails closed.
fn is_not_explicitly_false_flag(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Bool(false)) => false,
        Some(Value::String(text)) if text.trim().eq_ignore_ascii_case("false") => false,
        _ => true,
    }
}

/// Fail-closed string subagent marker check: only absent (`None`) indicates a main session;
/// any explicitly present value (including `null`, `""`, or whitespace) fails closed.
fn has_non_empty_or_invalid_subagent_marker(value: Option<&Value>) -> bool {
    value.is_some()
}

fn is_subagent_payload(payload: &Value) -> bool {
    ["parent_composer_id", "parentComposerId", "subagent_type", "subagentType"]
        .iter()
        .any(|key| has_non_empty_or_invalid_subagent_marker(payload.get(*key)))
        || is_not_explicitly_false_flag(payload.get("is_subagent"))
        || is_not_explicitly_false_flag(payload.get("isSubagent"))
}

#[cfg(test)]
fn build_event(event: &str, payload: &Value, support: &Path) -> Option<Value> {
    build_event_with_orchestrator(event, payload, support, &crate::now_iso(), || None)
}

fn optional_first<'a>(payload: &'a Value, keys: &[&str], limit: usize) -> OptionalField<'a> {
    let Some(fields) = payload.as_object() else { return OptionalField::Missing };
    let mut found: Option<&'a str> = None;
    for key in keys {
        match optional_bounded_field(fields, key, limit) {
            OptionalField::Missing => {}
            OptionalField::Invalid => return OptionalField::Invalid,
            OptionalField::Valid(value) => {
                if let Some(prev) = found {
                    if prev != value {
                        return OptionalField::Invalid;
                    }
                } else {
                    found = Some(value);
                }
            }
        }
    }
    match found {
        Some(value) => OptionalField::Valid(value),
        None => OptionalField::Missing,
    }
}

fn build_event_with_orchestrator(
    event: &str,
    payload: &Value,
    support: &Path,
    timestamp: &str,
    orchestrator: impl FnOnce() -> Option<&'static str>,
) -> Option<Value> {
    if !matches!(optional_first(payload, &["hook_event_name", "hookEventName"], 128), OptionalField::Valid(name) if name == event)
        || is_subagent_payload(payload)
    {
        return None;
    }

    let tool_field = optional_first(payload, &["tool_name", "toolName", "tool"], 128);
    if matches!(event, "preToolUse" | "postToolUse") && matches!(tool_field, OptionalField::Invalid) {
        return None;
    }
    let tool_name: String = match tool_field {
        OptionalField::Valid(raw) => raw
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|value| value.to_ascii_lowercase())
            .collect(),
        _ => String::new(),
    };
    let is_question = matches!(tool_name.as_str(), "askquestion" | "multiplechoice");
    let resolve_question_identity = || -> Result<Option<InteractionIdentity>, ()> {
        let call_id = match optional_first(
            payload,
            &["tool_use_id", "toolUseId", "tool_call_id", "toolCallId", "call_id", "callId"],
            256,
        ) {
            OptionalField::Missing => None,
            OptionalField::Valid(id) => Some(id),
            OptionalField::Invalid => return Err(()),
        };
        Ok(InteractionIdentity::from_ids(
            call_id,
            "grok:call",
            Some(&tool_name),
            "grok:tool",
        ))
    };
    let (kind, op, attention, failure, passive, require_existing, interaction) = match event {
        "beforeSubmitPrompt" => ("turn", "begin", None, None, false, false, None),
        "sessionEnd" => ("session", "end", None, None, false, false, None),
        "stop" => match optional_first(payload, &["status"], 128) {
            OptionalField::Valid(raw) => match raw.to_ascii_lowercase().as_str() {
                "error" | "failed" | "failure" => ("turn", "fail", None, Some("failed"), false, false, None),
                "aborted" | "cancelled" | "canceled" => ("turn", "idle", None, None, false, false, None),
                "completed" | "done" | "success" => ("turn", "reply", None, None, false, false, None),
                _ => return None,
            },
            _ => return None,
        },
        "preToolUse" if is_question => {
            let identity = resolve_question_identity().ok()?;
            ("turn", "attention", Some("input"), None, false, false, Some(interaction_open("input", identity.as_ref(), true, false, None)))
        }
        "postToolUse" if is_question => {
            let identity = resolve_question_identity().ok()?;
            ("turn", "progress", None, None, false, true, Some(interaction_resolve(Some("input"), identity.as_ref(), None)))
        }
        "preToolUse" | "postToolUse" | "afterAgentThought" => ("turn", "progress", None, None, true, true, None),
        _ => return None,
    };

    // Three-state fail-closed identity resolution: an explicitly present but malformed/null/empty
    // session or generation key fails closed instead of falling back to a secondary key.
    let session = optional_first(payload, &["conversation_id", "conversationId", "session_id", "sessionId"], 256);
    let generation = optional_first(payload, &["generation_id", "generationId"], 256);
    let key = match (session, generation) {
        (OptionalField::Invalid, _) | (_, OptionalField::Invalid) => return None,
        (OptionalField::Valid(id), _) => id,
        (OptionalField::Missing, OptionalField::Valid(id)) => id,
        (OptionalField::Missing, OptionalField::Missing) => return None,
    };
    let workspace = match (payload.get("workspace_roots"), payload.get("workspaceRoots")) {
        (Some(snake), Some(camel)) => {
            if snake == camel { Some(snake) } else { Some(&Value::Null) }
        }
        (Some(roots), None) | (None, Some(roots)) => Some(roots),
        (None, None) => None,
    };
    let fallback = std::env::var("CURSOR_PROJECT_DIR").ok();
    let project = match workspace {
        Some(Value::Array(roots)) => {
            if roots.len() > 16 {
                None
            } else {
                let mut unique: Option<crate::project::Project> = None;
                let mut ambiguous = false;
                for raw in roots {
                    let Some(path) = raw.as_str().and_then(path_from_payload) else {
                        ambiguous = true;
                        break;
                    };
                    let Some(resolved) = crate::project::resolve_workspace(&path, support) else {
                        ambiguous = true;
                        break;
                    };
                    match &unique {
                        None => unique = Some(resolved),
                        Some(existing) if existing.project_id == resolved.project_id && existing.project_path == resolved.project_path => {}
                        Some(_) => {
                            ambiguous = true;
                            break;
                        }
                    }
                }
                if ambiguous { None } else { unique }
            }
        }
        Some(_) => None,
        None => payload.get("cwd").and_then(Value::as_str)
            .into_iter()
            .chain(fallback.as_deref())
            .find_map(path_from_payload)
            .and_then(|path| crate::project::resolve_workspace(&path, support)),
    };
    let slug = task_id_slug(key);
    let task_id = format!("grok-build-hook-{slug}");
    let mut event = base_event_map(
        kind,
        op,
        "grok-build",
        &task_id,
        timestamp,
        project.as_ref(),
        "grok-build-unlinked",
    );
    if let Some(kind) = attention { event.insert("attention".into(), json!(kind)); }
    if let Some(interaction) = interaction { event.insert("interaction".into(), interaction); }
    if let Some(kind) = failure { event.insert("failure".into(), json!(kind)); }
    if passive { event.insert("passive".into(), json!(true)); }
    if require_existing { event.insert("require_existing".into(), json!(true)); }
    if let Some(orchestrator) = orchestrator() {
        // An outer agent executor may allocate a PTY (e.g. Antigravity run_command);
        // it is still a delegated background worker, not a user-opened interactive terminal.
        event.insert("session".into(), json!({ "surface": "unknown" }));
        event.insert("delegation".into(), delegation_hint(orchestrator));
    } else {
        let mut session = serde_json::Map::from_iter([("surface".into(), json!("desktop"))]);
        if !cfg!(windows) && canonical_uuid(&slug) {
            session.insert("host_session_id".into(), json!(slug));
        }
        event.insert("session".into(), Value::Object(session));
    }
    Some(Value::Object(event))
}

fn task_id_slug(value: &str) -> String {
    let trimmed = value.trim();
    // Preserve exact canonical UUIDs and clean single-dash ASCII slugs (`[a-z0-9_-]{1,128}` without `"--"`)
    // for backwards compatibility with deep links (`host_session_id`), and append a deterministic SHA-256
    // suffix whenever normalization would otherwise rewrite characters (preventing `a.b` vs `a-b` collisions).
    let is_clean_verbatim = !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('-')
        && !trimmed.ends_with('-')
        && !trimmed.contains("--")
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_'));
    if is_clean_verbatim {
        return trimmed.to_owned();
    }
    let mut hasher = Sha256::new();
    hasher.update(b"coding-lights/grok-task-id/v1\0");
    hasher.update(trimmed.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    let prefix: String = slug(trimmed).chars().take(100).collect();
    format!("{prefix}--{}", &digest[..16])
}

fn slug(value: &str) -> String {
    let lowered = value.trim().to_lowercase();
    let mut spaces = false;
    let mut separators = false;
    let mut cleaned = String::new();
    for character in lowered.chars() {
        if character.is_whitespace() {
            if !spaces {
                cleaned.push('-');
            }
            spaces = true;
            separators = false;
        } else if character.is_alphanumeric() || matches!(character, '-' | '_') {
            cleaned.push(character);
            spaces = false;
            separators = false;
        } else {
            if !separators {
                cleaned.push('-');
            }
            spaces = false;
            separators = true;
        }
    }
    let result: String = cleaned.trim_matches('-').chars().take(128).collect();
    if result.is_empty() { "conversation".to_owned() } else { result }
}

fn path_from_payload(value: &str) -> Option<String> {
    if value.encode_utf16().count() > 4096 {
        return None;
    }
    let value = value.trim();
    let is_file_uri = value.starts_with("file://");
    let mut local = if let Some(url_path) = value.strip_prefix("file://") {
        url_path.strip_prefix("localhost").filter(|part| part.starts_with('/'))
            .or_else(|| url_path.starts_with('/').then_some(url_path))?
    } else {
        value
    };
    if cfg!(windows) && value.starts_with("file:///") {
        local = local.strip_prefix('/')?;
    }
    let path = if is_file_uri {
        let mut decoded = Vec::with_capacity(local.len());
        let mut bytes = local.bytes();
        while let Some(byte) = bytes.next() {
            if byte != b'%' {
                decoded.push(byte);
                continue;
            }
            let high = char::from(bytes.next()?).to_digit(16)?;
            let low = char::from(bytes.next()?).to_digit(16)?;
            let byte = (high * 16 + low) as u8;
            if byte == b'/' || (cfg!(windows) && byte == b'\\') {
                return None;
            }
            decoded.push(byte);
        }
        String::from_utf8(decoded).ok()?
    } else {
        local.to_owned()
    };
    (std::path::Path::new(&path).is_absolute() && !path.chars().any(char::is_control)).then_some(path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::project::tests::Fixture;
    use std::fs;
    use std::os::unix::fs::symlink;

    #[test]
    fn explicit_workspaces_outside_claude_roots_keep_one_physical_project() {
        let fixture = Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let project = fixture.directory("other-collection/grok-build-project");
        fixture.directory("claude-only");
        let alias = fixture.root.join("grok-build-alias");
        symlink(&project, &alias).unwrap();
        fs::write(
            project.join(".coding-light.json"),
            br#"{"project_id":"outside-claude","project_name":"Grok Build Project"}"#,
        ).unwrap();

        for workspace in [&project, &alias] {
            let event = build_event("beforeSubmitPrompt", &json!({
                "hook_event_name": "beforeSubmitPrompt", "session_id": "fixture", "workspace_roots": [workspace],
            }), &support).unwrap();
            assert_eq!(event["project_id"], "outside-claude");
            assert_eq!(event["workspace"]["project_name"], "Grok Build Project");
            assert_eq!(event["workspace"]["cwd"], project.to_str().unwrap());
        }

        let padded = format!("{}/", project.to_str().unwrap());
        let padded = format!("{padded}{}", "/".repeat(4096 - padded.len()));
        let event = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt", "session_id": "fixture", "workspace_roots": [padded],
        }), &support).unwrap();
        assert_eq!(event["workspace"]["cwd"], project.to_str().unwrap());

        // Multiple roots pointing to the same physical project (e.g. symlink alias) merge cleanly;
        // multiple distinct projects stay unlinked instead of guessing the first root.
        let same_project_roots = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt", "session_id": "fixture",
            "workspace_roots": [&project, &alias],
        }), &support).unwrap();
        assert_eq!(same_project_roots["project_id"], "outside-claude");
        assert_eq!(same_project_roots["workspace"]["cwd"], project.to_str().unwrap());

        let second_project = fixture.directory("other-collection/second-project");
        let multi_project = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt", "session_id": "fixture",
            "workspace_roots": [&project, &second_project],
        }), &support).unwrap();
        assert_eq!(multi_project["project_id"], "grok-build-unlinked");
        assert_eq!(multi_project["workspace"]["cwd"], "");

        // An explicitly empty workspace_roots list marks a projectless window and must not fall back to cwd.
        let unlinked = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt", "session_id": "fixture",
            "workspace_roots": [], "cwd": project,
        }), &support).unwrap();
        assert_eq!(unlinked["project_id"], "grok-build-unlinked");
        assert_eq!(unlinked["workspace"]["cwd"], "");
    }

    #[test]
    fn stop_requires_conversation_identity_and_explicit_outcome() {
        let support = Path::new("/");
        for payload in [
            json!({"hook_event_name":"stop", "status":"completed", "project_id":"same"}),
            json!({"hook_event_name":"stop", "generation_id":"turn", "status":"unknown"}),
            json!({"hook_event_name":"stop", "session_id":"thread"}),
            json!({"hook_event_name":"stop", "session_id":"thread", "status":""}),
            json!({"hook_event_name":"stop", "hookEventName":"sessionEnd", "session_id":"thread", "status":"completed"}),
            json!({"hook_event_name":"stop", "hookEventName":null, "session_id":"thread", "status":"completed"}),
        ] {
            assert!(build_event("stop", &payload, support).is_none());
        }
        for (input, expected_op, expected_failure) in [
            ("completed", "reply", None), ("done", "reply", None), ("success", "reply", None),
            ("error", "fail", Some("failed")), ("failed", "fail", Some("failed")), ("failure", "fail", Some("failed")),
            ("aborted", "idle", None), ("cancelled", "idle", None), ("canceled", "idle", None),
        ] {
            let event = build_event("stop", &json!({
                "hook_event_name":"stop", "generation_id":"turn", "status":input,
            }), support).unwrap();
            assert_eq!(event["kind"], "turn");
            assert_eq!(event["task_id"], "grok-build-hook-turn");
            assert_eq!(event["op"], expected_op);
            assert_eq!(event.get("failure").and_then(Value::as_str), expected_failure);
        }
    }

    #[test]
    fn subagent_grok_build_hooks_are_ignored() {
        let fixture = Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let project = fixture.directory("grok-build-subagent-proj");
        for extra in [
            json!({ "parentComposerId": "parent-1" }),
            json!({ "parent_composer_id": "parent-2" }),
            json!({ "parent_composer_id": "" }),
            json!({ "parent_composer_id": "   " }),
            json!({ "parent_composer_id": null }),
            json!({ "parent_composer_id": 123 }),
            json!({ "isSubagent": true }),
            json!({ "is_subagent": true }),
            json!({ "is_subagent": null }),
            json!({ "isSubagent": null }),
            json!({ "isSubagent": "true" }),
            json!({ "is_subagent": " TRUE " }),
            json!({ "is_subagent": "yes" }),
            json!({ "is_subagent": 1 }),
            json!({ "subagentType": "research" }),
            json!({ "subagent_type": "" }),
            json!({ "subagent_type": "   " }),
            json!({ "subagent_type": null }),
            json!({ "subagent_type": {"kind": "explore"} }),
        ] {
            let mut payload = json!({
                "hook_event_name": "stop",
                "conversation_id": "subagent-1",
                "workspace_roots": [project],
                "status": "completed",
            });
            payload.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            assert!(build_event("stop", &payload, &support).is_none());
        }
        // Weak progress hooks require an existing session so unmarked subagent steps cannot create tasks.
        for hook in ["preToolUse", "postToolUse", "afterAgentThought"] {
            let event = build_event(hook, &json!({
                "hook_event_name": hook,
                "conversation_id": "subagent-unmarked",
                "workspace_roots": [&project],
                "tool_name": "Read",
            }), &support).unwrap();
            assert_eq!(event["op"], "progress", "{hook}");
            assert_eq!(event["passive"], true, "{hook}");
            assert_eq!(event["require_existing"], true, "{hook}");
        }
        let begin = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "main-chat",
            "workspace_roots": [&project],
        }), &support).unwrap();
        assert_eq!(begin.get("require_existing"), None);
    }

    #[test]
    fn delegated_grok_build_hooks_always_mark_unknown_surface() {
        let fixture = Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let project = fixture.directory("grok-build-delegated-proj");
        let event = build_event_with_orchestrator(
            "beforeSubmitPrompt",
            &json!({
                "hook_event_name": "beforeSubmitPrompt",
                "conversation_id": "delegated-1",
                "workspace_roots": [project],
            }),
            &support,
            "2026-12-25T10:00:00.123456789Z",
            || Some("antigravity"),
        ).unwrap();
        assert_eq!(event["timestamp"], "2026-12-25T10:00:00.123456789Z");
        assert_eq!(event["session"]["surface"], "unknown");
        assert_eq!(event["delegation"]["orchestrator_agent"], "antigravity");
        assert_eq!(event["delegation"]["origin"], "agent_executor");
    }

    #[test]
    fn non_array_workspace_roots_and_literal_percent_paths_are_handled_safely() {
        let fixture = Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let fallback_cwd = fixture.directory("background-cwd");
        for malformed in [json!(null), json!("not-an-array"), json!(123)] {
            let event = build_event("beforeSubmitPrompt", &json!({
                "hook_event_name": "beforeSubmitPrompt",
                "conversation_id": "non-array-roots",
                "workspace_roots": malformed,
                "cwd": fallback_cwd,
            }), &support).unwrap();
            assert_eq!(event["project_id"], "grok-build-unlinked");
            assert_eq!(event["workspace"]["cwd"], "");
        }
        let literal_percent = fixture.directory("dir%20with%20percent");
        let event = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "literal-percent",
            "workspace_roots": [literal_percent],
        }), &support).unwrap();
        assert_eq!(event["workspace"]["project_name"], "dir%20with%20percent");
        assert_eq!(event["workspace"]["cwd"], literal_percent.to_str().unwrap());

        // Conflicting `workspace_roots` and `workspaceRoots` fail closed to unlinked; identical ones resolve.
        let other_dir = fixture.directory("other-workspace");
        let conflicting = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "conflicting-roots",
            "workspace_roots": [literal_percent],
            "workspaceRoots": [other_dir],
            "cwd": fallback_cwd,
        }), &support).unwrap();
        assert_eq!(conflicting["project_id"], "grok-build-unlinked");
        assert_eq!(conflicting["workspace"]["cwd"], "");

        let agreeing = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "agreeing-roots",
            "workspace_roots": [other_dir],
            "workspaceRoots": [other_dir],
        }), &support).unwrap();
        assert_eq!(agreeing["workspace"]["project_name"], "other-workspace");
        assert_eq!(agreeing["workspace"]["cwd"], other_dir.to_str().unwrap());

        // End-to-end raw JSON decode through `hook_metadata::grok`: >16 roots must never silently truncate to 16.
        let mut seventeen_roots = vec![json!(other_dir); 16];
        seventeen_roots.push(json!(literal_percent));
        let raw_payload = serde_json::to_vec(&json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "overflow-roots",
            "workspace_roots": seventeen_roots,
        })).unwrap();
        let decoded = crate::hook_metadata::grok(&raw_payload).unwrap();
        let overflow_event = build_event("beforeSubmitPrompt", &decoded, &support).unwrap();
        assert_eq!(overflow_event["project_id"], "grok-build-unlinked");
        assert_eq!(overflow_event["workspace"]["cwd"], "");
    }

    #[test]
    fn ask_question_and_multiple_choice_open_and_resolve_with_hashed_keys() {
        use crate::hook_runtime::interaction_key;
        let fixture = crate::project::tests::Fixture::new();
        let support = fixture.directory("support");
        let workspace = fixture.directory("workspace");
        for tool_name in ["AskQuestion", "MultipleChoice"] {
            let open = build_event("preToolUse", &json!({
                "hook_event_name": "preToolUse",
                "conversation_id": "00000000-0000-4000-8000-000000000001",
                "workspace_roots": [&workspace],
                "tool_name": tool_name,
                "tool_use_id": "call-q-1",
            }), &support).unwrap();
            assert_eq!(open["op"], "attention");
            assert_eq!(open["attention"], "input");
            assert_eq!(open["interaction"]["op"], "open");
            assert_eq!(open["interaction"]["key"], interaction_key("grok:call", "call-q-1"));
            assert_eq!(open["interaction"].get("reusable"), None);
            assert!(open.get("passive").is_none());
            assert!(open.get("require_existing").is_none());

            let resolved = build_event("postToolUse", &json!({
                "hook_event_name": "postToolUse",
                "conversation_id": "00000000-0000-4000-8000-000000000001",
                "workspace_roots": [&workspace],
                "tool_name": tool_name,
                "tool_use_id": "call-q-1",
            }), &support).unwrap();
            assert_eq!(resolved["op"], "progress");
            assert!(resolved.get("passive").is_none());
            assert_eq!(resolved["require_existing"], true);
            assert_eq!(resolved["interaction"]["op"], "resolve");
            assert_eq!(resolved["interaction"]["kind"], "input");
            assert_eq!(resolved["interaction"]["key"], open["interaction"]["key"]);
            assert_eq!(resolved["interaction"].get("reusable"), None);

            // Missing tool_use_id falls back to reusable tool-name key so future questions are never swallowed.
            let fallback_resolve = build_event("postToolUse", &json!({
                "hook_event_name": "postToolUse",
                "conversation_id": "00000000-0000-4000-8000-000000000001",
                "workspace_roots": [&workspace],
                "tool_name": tool_name,
            }), &support).unwrap();
            assert_eq!(fallback_resolve["require_existing"], true);
            assert_eq!(fallback_resolve["interaction"]["reusable"], true);
        }

        let sibling = build_event("postToolUse", &json!({
            "hook_event_name": "postToolUse",
            "conversation_id": "00000000-0000-4000-8000-000000000001",
            "workspace_roots": [&workspace],
            "tool_name": "Read",
            "tool_use_id": "call-read-1",
        }), &support).unwrap();
        assert_eq!(sibling["op"], "progress");
        assert_eq!(sibling["passive"], true);
        assert_eq!(sibling["require_existing"], true);
        assert!(sibling.get("interaction").is_none());

        // Malformed call_id or tool_name on question tools fail closed instead of degrading to reusable tool-class resolve.
        let long_id = "q".repeat(257);
        for bad_call in [json!(long_id), json!(""), json!("   "), json!(null), json!("bad\nid"), json!(99)] {
            assert!(build_event("postToolUse", &json!({
                "hook_event_name": "postToolUse",
                "conversation_id": "00000000-0000-4000-8000-000000000001",
                "workspace_roots": [&workspace],
                "tool_name": "AskQuestion",
                "tool_use_id": bad_call,
            }), &support).is_none());
        }
        assert!(build_event("postToolUse", &json!({
            "hook_event_name": "postToolUse",
            "conversation_id": "00000000-0000-4000-8000-000000000001",
            "workspace_roots": [&workspace],
            "tool_name": "",
        }), &support).is_none());

        // Malformed conversation_id / session_id / generation_id fail closed without falling back to other identity fields.
        for bad_identity in [
            json!({"conversation_id": null, "session_id": "fallback-sess", "generation_id": "fallback-gen"}),
            json!({"conversation_id": "", "generation_id": "fallback-gen"}),
            json!({"conversation_id": "   ", "session_id": "fallback-sess"}),
            json!({"conversation_id": long_id, "session_id": "fallback-sess"}),
            json!({"conversation_id": "bad\nid", "session_id": "fallback-sess"}),
            json!({"conversation_id": "valid-conv", "generation_id": null}),
            json!({"conversation_id": "conv-a", "session_id": "conv-b"}),
            json!({"conversation_id": "conv-a", "conversationId": "conv-b"}),
        ] {
            let mut payload = json!({
                "hook_event_name": "postToolUse",
                "workspace_roots": [&workspace],
                "tool_name": "AskQuestion",
                "tool_use_id": "call-q-1",
            });
            payload.as_object_mut().unwrap().extend(bad_identity.as_object().unwrap().clone());
            assert!(build_event("postToolUse", &payload, &support).is_none(), "{bad_identity}");
        }
        // Conflicting call-id aliases also fail closed; matching aliases succeed.
        assert!(build_event("postToolUse", &json!({
            "hook_event_name": "postToolUse",
            "conversation_id": "conv-a",
            "session_id": "conv-a",
            "workspace_roots": [&workspace],
            "tool_name": "AskQuestion",
            "tool_use_id": "call-1",
            "call_id": "call-2",
        }), &support).is_none());
        assert!(build_event("postToolUse", &json!({
            "hook_event_name": "postToolUse",
            "conversation_id": "conv-a",
            "session_id": "conv-a",
            "workspace_roots": [&workspace],
            "tool_name": "AskQuestion",
            "tool_use_id": "call-1",
            "call_id": "call-1",
        }), &support).is_some());

        // Collision-free task IDs: `a.b` and `a-b` (and `A-B` vs `a-b`) never collapse onto the same task_id.
        let dot_event = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "a.b",
            "workspace_roots": [&workspace],
        }), &support).unwrap();
        let dash_event = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "a-b",
            "workspace_roots": [&workspace],
        }), &support).unwrap();
        let upper_event = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": "A-B",
            "workspace_roots": [&workspace],
        }), &support).unwrap();
        assert_ne!(dot_event["task_id"], dash_event["task_id"]);
        assert_ne!(upper_event["task_id"], dash_event["task_id"]);
        assert_ne!(dot_event["task_id"], upper_event["task_id"]);
        // Feeding the generated hashed slug back as a raw conversation_id still stays distinct.
        let synthetic_raw = dot_event["task_id"].as_str().unwrap().strip_prefix("grok-build-hook-").unwrap();
        let nested_event = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt",
            "conversation_id": synthetic_raw,
            "workspace_roots": [&workspace],
        }), &support).unwrap();
        assert_ne!(nested_event["task_id"], dot_event["task_id"]);
    }
}
