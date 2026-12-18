use crate::http::{Connection, Request};
use crate::support::HookConfig;
use serde_json::{Value, json};
use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

pub use coding_lights_native_helper::managed_hooks::GROK_BUILD_EVENTS as EVENTS;

pub fn publish(event: &str, config: HookConfig, deadline: Instant, fixture: bool) -> io::Result<()> {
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

fn is_subagent_payload(payload: &Value) -> bool {
    !first(payload, &["parent_composer_id", "parentComposerId", "subagent_type", "subagentType"], 256).is_empty()
        || payload.get("is_subagent").and_then(Value::as_bool) == Some(true)
        || payload.get("isSubagent").and_then(Value::as_bool) == Some(true)
}

#[cfg(test)]
fn build_event(event: &str, payload: &Value, support: &Path) -> Option<Value> {
    build_event_with_orchestrator(event, payload, support, || None)
}

fn build_event_with_orchestrator(
    event: &str,
    payload: &Value,
    support: &Path,
    orchestrator: impl FnOnce() -> Option<&'static str>,
) -> Option<Value> {
    if first(payload, &["hook_event_name", "hookEventName"], 128) != event || is_subagent_payload(payload) {
        return None;
    }

    let (status, message, source) = match event {
        "beforeSubmitPrompt" => ("running", "Grok Build 开始处理请求", "grok_build_hook_user_prompt_submit"),
        "sessionEnd" => ("inactive", "Grok Build 会话已结束", "grok_build_hook_session_end"),
        "stop" => match first(payload, &["status"], 128).to_ascii_lowercase().as_str() {
            "error" | "failed" | "failure" => ("failed", "Grok Build 执行失败", "grok_build_hook_stop"),
            "aborted" | "cancelled" | "canceled" => ("idle", "Grok Build 已停止", "grok_build_hook_stop"),
            "completed" | "done" | "success" => ("waiting_confirm", "Grok Build 已完成，等待你查看", "grok_build_hook_stop"),
            _ => return None,
        },
        "preToolUse" if tool(payload) == "askquestion" => ("waiting_input", "Grok Build 等待你回答", "grok_build_hook_attention"),
        "preToolUse" | "postToolUse" | "afterAgentThought" => (
            "running", "Grok Build 会话运行中", "grok_build_hook_activity",
        ),
        _ => return None,
    };

    let session = first(payload, &["conversation_id", "conversationId", "session_id", "sessionId"], 256);
    let generation = first(payload, &["generation_id", "generationId"], 256);
    let key = [session, generation].into_iter().find(|value| !value.is_empty())?;
    let workspace = payload.get("workspace_roots").and_then(Value::as_array)
        .or_else(|| payload.get("workspaceRoots").and_then(Value::as_array));
    let fallback = std::env::var("CURSOR_PROJECT_DIR").ok();
    let directory = workspace.into_iter().flatten().take(16).filter_map(Value::as_str)
        .chain(payload.get("cwd").and_then(Value::as_str))
        .chain(fallback.as_deref())
        .find_map(path_from_payload);
    let project = directory.as_deref().and_then(|path| crate::project::resolve_workspace(path, support));
    let (id, name, path) = match &project {
        Some(project) => (project.id.as_str(), project.name.as_str(), project.path.as_str()),
        None => ("grok-build-unlinked", "未关联项目", ""),
    };
    let slug = slug(key);
    let mut event = serde_json::Map::from_iter([
        ("project_id".into(), json!(id)),
        ("project_name".into(), json!(name)),
        ("agent".into(), json!("grok-build")),
        ("task_id".into(), json!(format!("grok-build-hook-{slug}"))),
        ("status".into(), json!(status)),
        ("message".into(), json!(message)),
        ("cwd".into(), json!(path)),
        ("source".into(), json!(source)),
        ("platform".into(), json!(if cfg!(windows) { "windows" } else { "macos" })),
        ("timestamp".into(), json!(crate::now_iso())),
    ]);
    if let Some(orchestrator) = orchestrator() {
        // An outer agent executor may allocate a PTY (e.g. Antigravity run_command);
        // it is still a delegated background worker, not a user-opened interactive terminal.
        event.insert("client_surface".into(), json!("unknown"));
        event.insert("orchestrator_agent".into(), json!(orchestrator));
        event.insert("delegation_origin".into(), json!("agent_executor"));
    }
    Some(Value::Object(event))
}

fn first<'a>(payload: &'a Value, keys: &[&str], limit: usize) -> &'a str {
    keys.iter().find_map(|key| {
        let value = payload.get(key)?.as_str()?;
        (value.encode_utf16().count() <= limit && !value.trim().is_empty()).then(|| value.trim())
    }).unwrap_or("")
}

fn tool(payload: &Value) -> String {
    first(payload, &["tool_name", "toolName", "tool"], 128)
        .chars().filter(char::is_ascii_alphanumeric).map(|value| value.to_ascii_lowercase()).collect()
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
    let mut local = if let Some(url_path) = value.strip_prefix("file://") {
        url_path.strip_prefix("localhost").filter(|part| part.starts_with('/'))
            .or_else(|| url_path.starts_with('/').then_some(url_path))?
    } else {
        value
    };
    if cfg!(windows) && value.starts_with("file:///") {
        local = local.strip_prefix('/')?;
    }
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
        if value.starts_with("file://") && (byte == b'/' || (cfg!(windows) && byte == b'\\')) {
            return None;
        }
        decoded.push(byte);
    }
    let path = String::from_utf8(decoded).ok()?;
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
            assert_eq!(event["project_name"], "Grok Build Project");
            assert_eq!(event["cwd"], project.to_str().unwrap());
        }

        let padded = format!("{}/", project.to_str().unwrap());
        let padded = format!("{padded}{}", "/".repeat(4096 - padded.len()));
        let event = build_event("beforeSubmitPrompt", &json!({
            "hook_event_name": "beforeSubmitPrompt", "session_id": "fixture", "workspace_roots": [padded],
        }), &support).unwrap();
        assert_eq!(event["cwd"], project.to_str().unwrap());
    }

    #[test]
    fn stop_requires_conversation_identity_and_explicit_outcome() {
        let support = Path::new("/");
        for payload in [
            json!({"hook_event_name":"stop", "status":"completed", "project_id":"same"}),
            json!({"hook_event_name":"stop", "generation_id":"turn", "status":"unknown"}),
            json!({"hook_event_name":"stop", "session_id":"thread"}),
            json!({"hook_event_name":"stop", "session_id":"thread", "status":""}),
        ] {
            assert!(build_event("stop", &payload, support).is_none());
        }
        for (input, expected) in [
            ("completed", "waiting_confirm"), ("done", "waiting_confirm"), ("success", "waiting_confirm"),
            ("error", "failed"), ("failed", "failed"), ("failure", "failed"),
            ("aborted", "idle"), ("cancelled", "idle"), ("canceled", "idle"),
        ] {
            let event = build_event("stop", &json!({
                "hook_event_name":"stop", "generation_id":"turn", "status":input,
            }), support).unwrap();
            assert_eq!(event["task_id"], "grok-build-hook-turn");
            assert_eq!(event["status"], expected);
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
            json!({ "isSubagent": true }),
            json!({ "is_subagent": true }),
            json!({ "subagentType": "research" }),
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
            || Some("antigravity"),
        ).unwrap();
        assert_eq!(event["client_surface"], "unknown");
        assert_eq!(event["orchestrator_agent"], "antigravity");
        assert_eq!(event["delegation_origin"], "agent_executor");
    }
}
