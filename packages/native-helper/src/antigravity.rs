use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fmt;
use std::io;
use std::path::Path;
use std::time::Instant;

use crate::process::AntigravitySource;
use crate::support::{HookConfig, HookUse};
pub use coding_lights_native_helper::managed_hooks::ANTIGRAVITY_EVENTS as EVENTS;

pub fn publish(hook: &str, fixture: bool, deadline: Instant, timestamp: String) -> io::Result<()> {
    // The host repeats input in lifecycle envelopes. Even a normal code review
    // can exceed the default hook buffer. Keep the same deadline and discard
    // the envelope before doing any process or network work.
    let bytes = crate::input::read_bounded(deadline, 1024 * 1024)?;
    let payload = decode(hook, &bytes)?;
    drop(bytes);
    if payload.is_subagent {
        return Ok(());
    }
    let (origin, orchestrator, worker) = if fixture { (AntigravitySource::Unknown, None, None) }
        else { crate::process::antigravity_source() };
    if let (AntigravitySource::BackgroundCli, Some(caller), Some(worker)) = (&origin, orchestrator, worker.as_deref())
        && matches!(hook, "PreInvocation" | "Stop") {
        let config = HookConfig::load(fixture, HookUse::Antigravity)?;
        let project = workspace(&payload).and_then(|cwd| crate::project::resolve_workspace(cwd, &config.support));
        let _ = crate::delegation::Invocation {
            agent: "antigravity", caller, worker, model: payload.model.as_deref(),
            finished: hook == "Stop", project: project.as_ref().map(|p| p.id.as_str()), timestamp: &timestamp,
        }.publish(&config, deadline);
    }
    let Some(surface) = hook_surface(&origin, fixture, hook, &payload, orchestrator) else { return Ok(()); };
    let config = HookConfig::load(fixture, HookUse::Antigravity)?;
    let event = build_event(hook, payload, &config.support, timestamp, surface, orchestrator);
    let mut connection = crate::http::Connection::open(config.port, &config.token()?, deadline)?;
    connection.request(crate::http::Request::Event(None), &serde_json::to_vec(&event)?, deadline)?;
    Ok(())
}

#[derive(Default)]
struct Payload {
    conversation_id: String,
    model: Option<String>,
    is_subagent: bool,
    user_initiated: bool,
    cwd: Option<String>,
    workspace_paths: Option<WorkspacePaths>,
    termination_reason: Option<StopReason>,
    fully_idle: Option<bool>,
    execution_num: Option<u32>,
    continuation_active: Option<bool>,
}

// Inspect only whether a JSON string contains non-whitespace characters without
// allocating, storing, or forwarding any prompt content.
struct HasNonWhitespaceText;

impl<'de> DeserializeSeed<'de> for HasNonWhitespaceText {
    type Value = bool;
    fn deserialize<D: de::Deserializer<'de>>(self, decoder: D) -> Result<bool, D::Error> {
        decoder.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for HasNonWhitespaceText {
    type Value = bool;
    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("optional string")
    }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<bool, E> {
        Ok(!value.trim().is_empty())
    }
    fn visit_unit<E: de::Error>(self) -> Result<bool, E> {
        Ok(false)
    }
}

enum WorkspacePaths {
    Empty,
    Single(String),
    Ambiguous,
}

impl<'de> serde::Deserialize<'de> for WorkspacePaths {
    fn deserialize<D: de::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        struct Paths;
        impl<'de> Visitor<'de> for Paths {
            type Value = WorkspacePaths;
            fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
                out.write_str("workspace path list")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let Some(first) = seq.next_element::<String>()? else {
                    return Ok(WorkspacePaths::Empty);
                };
                let mut multiple = false;
                while seq.next_element_seed(SkipJson)?.is_some() {
                    multiple = true;
                }
                Ok(if multiple { WorkspacePaths::Ambiguous } else { WorkspacePaths::Single(first) })
            }
        }
        decoder.deserialize_seq(Paths)
    }
}

enum StopReason {
    NoToolCall,
    Failure,
    Other,
}

impl From<&str> for StopReason {
    fn from(reason: &str) -> Self {
        match reason {
            "NO_TOOL_CALL" => Self::NoToolCall,
            "ERROR" | "MAX_INVOCATIONS" | "MAX_FORCED_INVOCATIONS" | "MAX_TOKEN_BUDGET_EXCEEDED" => Self::Failure,
            _ => Self::Other,
        }
    }
}

use crate::input::{SkipJson, unique};

fn decode(hook: &str, bytes: &[u8]) -> io::Result<Payload> {
    if !EVENTS.contains(&hook) { return Err(io::ErrorKind::InvalidInput.into()); }
    struct Fields<'a>(&'a str);
    impl<'de> Visitor<'de> for Fields<'_> {
        type Value = Payload;
        fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
            out.write_str("Antigravity event")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Payload, A::Error> {
            use de::Error;
            let mut fields = Payload::default();
            let mut root_conversation_id: Option<String> = None;
            let mut keys = HashSet::new();
            let stop = self.0 == "Stop";
            while let Some(key) = map.next_key::<String>()? {
                match key.as_str() {
                    "conversationId" => fields.conversation_id = map.next_value()?,
                    "modelName" if self.0 == "PreInvocation" => fields.model = map.next_value()?,
                    "parentConversationId" => {
                        if map.next_value_seed(HasNonWhitespaceText)? {
                            fields.is_subagent = true;
                        }
                    }
                    "rootConversationId" => {
                        let root = map.next_value::<Option<String>>()?;
                        if let Some(root) = root.filter(|value| !value.trim().is_empty()) {
                            root_conversation_id = Some(root);
                        }
                    }
                    "lastUserInput" => {
                        fields.user_initiated = map.next_value_seed(HasNonWhitespaceText)?;
                    }
                    "cwd" => fields.cwd = Some(map.next_value()?),
                    "workspacePaths" => fields.workspace_paths = Some(map.next_value()?),
                    "hookEventName" => {
                        if map.next_value::<String>()? != self.0 {
                            return Err(A::Error::custom("event mismatch"));
                        }
                    }
                    "terminationReason" if stop => {
                        let reason = map.next_value::<String>()?;
                        fields.termination_reason = Some(StopReason::from(reason.as_str()));
                    }
                    "fullyIdle" if stop => fields.fully_idle = Some(map.next_value()?),
                    "executionNum" if stop => {
                        let value = map.next_value::<u32>()?;
                        if value > i32::MAX as u32 { return Err(A::Error::custom("invalid execution number")); }
                        fields.execution_num = Some(value);
                    }
                    "continuationActive" if stop => fields.continuation_active = Some(map.next_value()?),
                    _ => map.next_value_seed(SkipJson)?,
                }
                unique(&mut keys, key)?;
            }
            if !bounded(&fields.conversation_id, 256) || fields.conversation_id == "unknown"
                || fields.conversation_id.starts_with("antigravity-app-process-")
            {
                return Err(A::Error::custom("invalid conversation ID"));
            }
            if root_conversation_id.as_deref().is_some_and(|root| root != fields.conversation_id) {
                fields.is_subagent = true;
            }
            Ok(fields)
        }
    }
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let payload = de::Deserializer::deserialize_map(&mut decoder, Fields(hook))?;
    decoder.end()?;
    Ok(payload)
}

fn bounded(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.trim() == value && value.encode_utf16().count() <= limit
        && !value.chars().any(char::is_control)
}

fn workspace(payload: &Payload) -> Option<&str> {
    let candidate = match (payload.cwd.as_deref(), &payload.workspace_paths) {
        (cwd, None | Some(WorkspacePaths::Empty)) => cwd?,
        (None, Some(WorkspacePaths::Single(path))) => path,
        (Some(cwd), Some(WorkspacePaths::Single(path))) if cwd == path => cwd,
        _ => return None,
    };
    (bounded(candidate, 4096) && Path::new(candidate).is_absolute()).then_some(candidate)
}

fn hook_surface<'a>(
    origin: &'a AntigravitySource, fixture: bool, hook: &str, payload: &Payload, orchestrator: Option<&str>,
) -> Option<(&'static str, Option<&'a str>)> {
    match origin {
        AntigravitySource::Desktop => Some(("desktop", None)),
        AntigravitySource::Terminal(tty) => Some(("terminal", Some(tty))),
        AntigravitySource::Unknown if fixture => Some(("desktop", None)),
        AntigravitySource::BackgroundCli if orchestrator.is_some() && hook == "Stop"
            && matches!(payload.termination_reason, Some(StopReason::Failure)) => Some(("unknown", None)),
        _ => None,
    }
}

fn build_event(
    hook: &str, payload: Payload, support: &Path, timestamp: String,
    (surface, tty): (&str, Option<&str>), orchestrator: Option<&str>,
) -> Value {
    let project = workspace(&payload).and_then(|cwd| crate::project::resolve_workspace(cwd, support));
    let (source, status, message) = match hook {
        "SessionStart" => ("session_start", if project.is_some() { "idle" } else { "presence" }, "Antigravity 会话已打开"),
        "PreInvocation" => ("pre_invocation", "running", "Antigravity 正在运行"),
        "PostToolUse" => ("post_tool_use", "running", "Antigravity 正在运行"),
        "PostInvocation" => ("post_invocation", "running", "Antigravity 正在运行"),
        "Stop" => {
            let (status, message) = stop_status(&payload);
            ("stop", status, message)
        }
        _ => unreachable!("decoded Hook allowlist"),
    };
    let mut event = json!({
        "project_id": project.as_ref().map_or("antigravity-unlinked", |p| p.id.as_str()),
        "project_name": project.as_ref().map_or("未关联项目", |p| p.name.as_str()),
        "cwd": project.as_ref().map_or("", |p| p.path.as_str()),
        "task_id": payload.conversation_id,
        "agent": "antigravity",
        "status": status,
        "message": message,
        "source": format!("antigravity_hook_{source}"),
        "platform": if cfg!(target_os = "macos") { "macos" } else { "windows" },
        "client_surface": surface,
        "antigravity_user_initiated": payload.user_initiated,
        "timestamp": timestamp,
    });
    if let Some(tty) = tty { event["terminal_tty"] = json!(tty); }
    if let Some(num) = payload.execution_num { event["antigravity_execution_num"] = json!(num); }
    if let Some(active) = payload.continuation_active { event["antigravity_continuation_active"] = json!(active); }
    if let Some(agent) = orchestrator {
        event["orchestrator_agent"] = json!(agent);
        event["delegation_origin"] = json!("agent_executor");
    }
    event
}

fn stop_status(payload: &Payload) -> (&'static str, &'static str) {
    match (&payload.termination_reason, payload.fully_idle) {
        (Some(StopReason::Failure), _) => ("failed", "Antigravity 任务异常结束"),
        (_, Some(false)) => ("running", "Antigravity 正在运行"),
        (Some(StopReason::NoToolCall), Some(true)) => ("waiting_confirm", "有回复·待查看"),
        (Some(StopReason::NoToolCall), None) => ("running", "Antigravity 正在运行"),
        _ => ("idle", "Antigravity 本轮已结束"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_invocation_model_not_a_tool_argument() {
        let input = decode("PreInvocation", br#"{"conversationId":"worker","modelName":"provider/m2:variant","toolInput":{"modelName":"ignored"}}"#).unwrap();
        assert_eq!(input.model.as_deref(), Some("provider/m2:variant"));
    }

    #[test]
    fn stop_maps_only_the_allowlisted_reasons_and_idle_evidence() {
        let cases = [
            ("NO_TOOL_CALL", true, "waiting_confirm"),
            ("NO_TOOL_CALL", false, "running"),
            ("ERROR", true, "failed"),
            ("ERROR", false, "failed"),
            ("MAX_INVOCATIONS", true, "failed"),
            ("MAX_FORCED_INVOCATIONS", true, "failed"),
            ("MAX_TOKEN_BUDGET_EXCEEDED", true, "failed"),
            ("USER_CANCELED", true, "idle"),
            ("USER_CANCELED", false, "running"),
            ("TERMINAL_STEP_TYPE", true, "idle"),
            ("INJECTED_RESPONSE", true, "idle"),
            ("TERMINAL_CUSTOM_HOOK", true, "idle"),
            ("future_reason", true, "idle"),
        ];
        for (reason, fully_idle, expected) in cases {
            let bytes = serde_json::to_vec(&json!({
                "conversationId": "synthetic", "executionNum": i32::MAX,
                "terminationReason": reason, "fullyIdle": fully_idle,
                "continuationActive": false,
            })).unwrap();
            let payload = decode("Stop", &bytes).unwrap();
            assert_eq!(stop_status(&payload).0, expected, "{reason}");
            assert_eq!(payload.execution_num, Some(i32::MAX as u32));
            assert_eq!(payload.continuation_active, Some(false));
            let fixture = crate::project::tests::Fixture::new();
            let event = build_event("Stop", payload, &fixture.directory("support"), crate::now_iso(), ("desktop", None), None);
            assert_eq!(event.get("autonomous_active"), None, "{reason} fully_idle={fully_idle}");
        }
        let no_idle_proof = decode("Stop", br#"{"conversationId":"synthetic","terminationReason":"NO_TOOL_CALL"}"#).unwrap();
        assert_eq!(stop_status(&no_idle_proof).0, "running");
    }

    #[test]
    fn headless_hooks_never_publish_normal_work_or_completion_even_with_an_executor() {
        let payload = decode("Stop", br#"{"conversationId":"synthetic","lastUserInput":"fixture","terminationReason":"NO_TOOL_CALL","fullyIdle":true}"#).unwrap();
        for hook in EVENTS {
            for parent in [None, Some("codex-desktop")] {
                assert_eq!(hook_surface(&AntigravitySource::BackgroundCli, false, hook, &payload, parent), None);
            }
        }
        assert_eq!(hook_surface(&AntigravitySource::Unknown, false, "Stop", &payload, None), None);
        assert_eq!(hook_surface(&AntigravitySource::Unknown, true, "Stop", &payload, None), Some(("desktop", None)));
        let failed = decode("Stop", br#"{"conversationId":"synthetic","terminationReason":"ERROR"}"#).unwrap();
        assert_eq!(hook_surface(&AntigravitySource::BackgroundCli, false, "Stop", &failed, Some("grok-build")), Some(("unknown", None)));
    }

    #[test]
    fn duplicate_keys_and_bad_envelopes_fail_even_in_discarded_content() {
        for bytes in [
            br#"{"conversationId":"safe","conversationId":"duplicate"}"#.as_slice(),
            br#"{"conversationId":"safe","toolCall":[{"nested":1,"neste\u0064":2}]}"#,
            br#"{"conversationId":"safe","hookEventName":"PreInvocation"}"#,
            br#"{"conversationId":"safe","executionNum":2147483648}"#,
            br#"{"conversationId":"safe","executionNum":-1}"#,
            br#"{"conversationId":"safe","fullyIdle":"true"}"#,
            br#"{"conversationId":"safe","terminationReason":{"ERROR":null}}"#,
            br#"{"conversationId":"safe"} {}"#,
        ] {
            assert!(decode("Stop", bytes).is_err());
        }
        for hook in ["PreToolUse", "Unknown", "stop"] {
            assert!(decode(hook, br#"{"conversationId":"safe"}"#).is_err());
        }
        let too_long = serde_json::to_vec(&json!({ "conversationId": "a".repeat(257) })).unwrap();
        assert!(decode("Stop", &too_long).is_err());
    }

    #[test]
    fn only_a_single_consistent_structured_workspace_can_associate() {
        let fixture = crate::project::tests::Fixture::new();
        let support = fixture.directory("support");
        let repo = fixture.directory("repo");
        std::fs::create_dir(repo.join(".git")).unwrap();
        for (metadata, linked) in [
            (json!({"cwd": repo}), true),
            (json!({"workspacePaths": [repo]}), true),
            (json!({"cwd": repo, "workspacePaths": [repo]}), true),
            (json!({"cwd": repo, "workspacePaths": ["/other"]}), false),
            (json!({"cwd": repo, "workspacePaths": [repo, "/other"]}), false),
            (json!({"cwd": "a".repeat(4097)}), false),
            (json!({"workspacePaths": ["relative"]}), false),
            (json!({}), false),
        ] {
            let mut payload = metadata;
            payload["conversationId"] = json!("safe-session");
            payload["error"] = json!({"body": "private-fixture-sentinel"});
            payload["toolCall"] = json!({"args": {"cwd": repo}});
            let bytes = serde_json::to_vec(&payload).unwrap();
            let decoded = decode("SessionStart", &bytes).unwrap();
            let event = build_event("SessionStart", decoded, &support, crate::now_iso(), ("desktop", None), None);
            assert_eq!(event["status"], if linked { "idle" } else { "presence" });
            assert_eq!(event["cwd"], if linked { repo.to_str().unwrap() } else { "" });
            assert!(!event.to_string().contains("private-fixture-sentinel"));
            assert!(event.get("toolCall").is_none());
        }
    }

    #[test]
    fn subagent_metadata_and_user_input_presence_classify_without_retaining_text() {
        let with_parent = serde_json::to_vec(&json!({
            "conversationId": "child-conv",
            "parentConversationId": "parent-conv",
            "lastUserInput": "should-not-leak",
        })).unwrap();
        let decoded_parent = decode("Stop", &with_parent).unwrap();
        assert!(decoded_parent.is_subagent);

        let mismatched_root = serde_json::to_vec(&json!({
            "conversationId": "child-conv",
            "rootConversationId": "root-conv",
        })).unwrap();
        assert!(decode("PreInvocation", &mismatched_root).unwrap().is_subagent);

        let subagent_no_input = serde_json::to_vec(&json!({
            "conversationId": "subagent-conv",
            "lastUserInput": "   ",
        })).unwrap();
        let decoded_no_input = decode("Stop", &subagent_no_input).unwrap();
        assert!(!decoded_no_input.is_subagent);
        assert!(!decoded_no_input.user_initiated);

        let main_conv = serde_json::to_vec(&json!({
            "conversationId": "main-conv",
            "rootConversationId": "main-conv",
            "lastUserInput": "PRIVATE_PROMPT_SENTINEL",
        })).unwrap();
        let decoded_main = decode("PreInvocation", &main_conv).unwrap();
        assert!(!decoded_main.is_subagent);
        assert!(decoded_main.user_initiated);
        let fixture = crate::project::tests::Fixture::new();
        let event = build_event("PreInvocation", decoded_main, &fixture.directory("support"), crate::now_iso(), ("desktop", None), None);
        assert_eq!(event["antigravity_user_initiated"], json!(true));
        assert!(!event.to_string().contains("PRIVATE_PROMPT_SENTINEL"));
    }
}
