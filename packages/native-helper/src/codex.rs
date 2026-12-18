use serde::de::{self, DeserializeSeed, Error, MapAccess, Visitor};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fmt, io, time::Instant};

use crate::input::{SkipJson, unique};
use crate::process::CodexSource;
use crate::support::{HookConfig, HookUse};
pub use coding_lights_native_helper::managed_hooks::CODEX_EVENTS as EVENTS;

struct SubagentSourceSeed;
impl<'de> DeserializeSeed<'de> for SubagentSourceSeed {
    type Value = bool;
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        struct SourceVisitor;
        impl<'de> Visitor<'de> for SourceVisitor {
            type Value = bool;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("Codex hook source") }
            fn visit_unit<E: Error>(self) -> Result<bool, E> { Ok(false) }
            fn visit_none<E: Error>(self) -> Result<bool, E> { Ok(false) }
            fn visit_some<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
                deserializer.deserialize_any(self)
            }
            fn visit_str<E: Error>(self, value: &str) -> Result<bool, E> {
                Ok(matches!(value, "subagent" | "guardian_review" | "guardian"))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
                let mut found = false;
                let mut keys = HashSet::new();
                while let Some(key) = map.next_key::<String>()? {
                    if key == "subagent" { found = true; }
                    map.next_value_seed(SkipJson)?;
                    unique(&mut keys, key)?;
                }
                Ok(found)
            }
        }
        deserializer.deserialize_any(SourceVisitor)
    }
}

#[derive(Default)]
struct Payload {
    session: String,
    cwd: String,
    turn: Option<String>,
    event: String,
    subagent: bool,
    ephemeral: bool,
    request_input: bool,
    sampling: bool,
    thread: Option<String>,
    model: Option<String>,
}

pub(crate) fn canonical_uuid(value: &str) -> bool {
    value.len() == 36 && value.bytes().enumerate().all(|(i, b)| match i {
        8 | 13 | 18 | 23 => b == b'-',
        _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
    })
}

fn decode(hook: &str, bytes: &[u8]) -> io::Result<Payload> {
    struct Fields { model_request: bool }
    impl<'de> Visitor<'de> for Fields {
        type Value = Payload;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("Codex hook object") }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Payload, A::Error> {
            let mut fields = Payload::default();
            let mut keys = HashSet::new();
            while let Some(key) = map.next_key::<String>()? {
                match key.as_str() {
                    "session_id" => fields.session = map.next_value()?,
                    "thread_id" if self.model_request => fields.thread = map.next_value()?,
                    "model" if self.model_request => fields.model = map.next_value()?,
                    "kind" if self.model_request => fields.sampling = map.next_value::<String>()? == "sampling",
                    "hook_event_name" => fields.event = map.next_value()?,
                    "cwd" => fields.cwd = map.next_value()?,
                    // The host's opaque turn id is only used for equality. Never forward its text.
                    "turn_id" => if let Some(value) = map.next_value::<Option<String>>()? {
                        if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
                            return Err(A::Error::custom("invalid turn id"));
                        }
                        fields.turn = Some(format!("{:x}", Sha256::digest(value.as_bytes())));
                    },
                    "is_subagent" => fields.subagent |= map.next_value::<Option<bool>>()?.unwrap_or(false),
                    "agent_id" | "agent_type" | "parent_thread_id" => {
                        fields.subagent |= map.next_value::<Option<String>>()?.is_some_and(|s| !s.is_empty());
                    }
                    "source" => {
                        fields.subagent |= map.next_value_seed(SubagentSourceSeed)?;
                    }
                    "thread_source" => {
                        fields.subagent |= matches!(
                            map.next_value::<Option<String>>()?.as_deref(),
                            Some("subagent" | "guardian_review")
                        );
                    }
                    "reason" => {
                        fields.subagent |= map.next_value::<Option<String>>()?.as_deref() == Some("subagent");
                    }
                    // Codex Desktop internal ephemeral threads (not persisted to rollout/state DB)
                    // send transcript_path: null; check emptiness only and never retain the path.
                    "transcript_path" => {
                        fields.ephemeral = map.next_value::<Option<String>>()?.as_deref().is_none_or(str::is_empty);
                    }
                    "tool_name" => fields.request_input = map.next_value::<Option<String>>()?.as_deref() == Some("request_user_input"),
                    _ => map.next_value_seed(SkipJson)?,
                }
                unique(&mut keys, key)?;
            }
            Ok(fields)
        }
    }
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let payload = de::Deserializer::deserialize_map(&mut decoder, Fields { model_request: hook == "PreModelRequest" })?;
    decoder.end()?;
    if !canonical_uuid(&payload.session) || payload.event != hook || !EVENTS.contains(&hook)
        || !std::path::Path::new(&payload.cwd).is_absolute() || payload.cwd.len() > 4096
        || payload.cwd.chars().any(char::is_control) || (hook == "PreToolUse" && !payload.request_input) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(payload)
}

pub fn publish(hook: &str, fixture: bool, deadline: Instant, timestamp: String) -> io::Result<()> {
    let payload = decode(hook, &crate::input::read(deadline)?)?;
    if payload.subagent { return Ok(()); }
    // Compaction can run after a real reply. Only foreground sampling by this
    // exact thread is evidence that it continued without another user prompt.
    if hook == "PreModelRequest" && (!payload.sampling || payload.turn.is_none()
        || payload.thread.as_deref() != Some(payload.session.as_str())) { return Ok(()); }
    let (origin, worker) = if fixture { (CodexSource::Desktop, None) } else { crate::process::codex_source() };
    if matches!(origin, CodexSource::Desktop) && payload.ephemeral { return Ok(()); }
    let surface = match &origin {
        CodexSource::Desktop => "desktop",
        CodexSource::Terminal(_) => "terminal",
        CodexSource::DelegatedBackground(_) => "unknown",
        CodexSource::Unknown => return Ok(()),
    };
    let (source, status) = match hook {
        "SessionStart" => ("session_start", "idle"),
        "UserPromptSubmit" => ("user_prompt_submit", "running"),
        "PreModelRequest" => ("pre_model_request", "running"),
        "PreToolUse" => ("pre_tool_use", "waiting_input"),
        "PostToolUse" => ("post_tool_use", "running"),
        "Stop" => ("stop", "waiting_confirm"),
        "Interrupt" => ("interrupt", "idle"),
        "SessionEnd" => ("session_end", "inactive"),
        _ => return Ok(()),
    };
    let config = HookConfig::load(fixture, HookUse::Codex)?;
    let project = if matches!(origin, CodexSource::Desktop)
        && crate::project::is_codex_projectless_workspace(&payload.cwd, &config.support)
    {
        None
    } else {
        crate::project::resolve_workspace(&payload.cwd, &config.support)
    };
    if let (CodexSource::DelegatedBackground(caller), Some(worker)) = (&origin, worker.as_deref()) {
        if matches!(hook, "PreModelRequest" | "Stop" | "Interrupt" | "SessionEnd") {
            let _ = crate::delegation::Invocation {
                agent: "codex-desktop", caller, worker, model: payload.model.as_deref(),
                finished: hook != "PreModelRequest", project: project.as_ref().map(|p| p.id.as_str()),
                timestamp: &timestamp,
            }.publish(&config, deadline);
        }
        if hook == "PreModelRequest" { return Ok(()); }
    }
    if surface == "terminal" && project.is_none() { return Ok(()); }
    let mut event = json!({
        "agent": "codex-desktop", "platform": "macos", "task_id": payload.session,
        "project_id": project.as_ref().map_or("codex-desktop-unlinked", |p| p.id.as_str()),
        "project_name": project.as_ref().map_or("未关联项目", |p| p.name.as_str()),
        "cwd": project.as_ref().map_or("", |p| p.path.as_str()),
        "source": format!("codex_hook_{source}"), "status": status,
        "timestamp": timestamp, "client_surface": surface
    });
    if let Some(turn) = payload.turn { event["codex_turn_id"] = json!(turn); }
    match origin {
        CodexSource::Terminal(cli) => {
            event["terminal_tty"] = json!(cli.tty);
            event["codex_process_instance"] = json!(format!("{}:{}", cli.pid, cli.started_at_ms));
        }
        CodexSource::DelegatedBackground(agent) => {
            event["orchestrator_agent"] = json!(agent);
            event["delegation_origin"] = json!("agent_executor");
        }
        _ => (),
    }
    let mut connection = crate::http::Connection::open(config.port, &config.token()?, deadline)?;
    connection.request(crate::http::Request::Event(None), &serde_json::to_vec(&event)?, deadline)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    const TEST_CWD: &str = r"C:\project";
    #[cfg(not(windows))]
    const TEST_CWD: &str = "/project";

    #[test]
    fn reads_the_sampling_model_from_the_host_event_only() {
        let event = json!({"hook_event_name":"PreModelRequest","cwd":TEST_CWD,
            "session_id":"00000000-0000-4000-8000-000000000001","kind":"sampling",
            "model":"provider/release+alpha","other":{"model":"ignored"}});
        let input = decode("PreModelRequest", &serde_json::to_vec(&event).unwrap()).unwrap();
        assert_eq!(input.model.as_deref(), Some("provider/release+alpha"));
    }

    #[test]
    fn requires_canonical_session_event_and_unique_keys_even_in_ignored_content() {
        let cwd_json = serde_json::to_string(TEST_CWD).unwrap();
        let other_cwd_json = serde_json::to_string(if cfg!(windows) { r"C:\other" } else { "/other" }).unwrap();
        let input = format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","tool_input":{{"nested":1}}}}"#);
        assert!(decode("Stop", input.as_bytes()).is_ok());
        assert!(decode("Interrupt", input.as_bytes()).is_err());
        for invalid in [input.replace("4000", "ABCD"), input.replace("1}", "1,\"nested\":2}"),
            input.replace("\"cwd\":", &format!("\"cwd\":{other_cwd_json},\"cwd\":"))] {
            assert!(decode("Stop", invalid.as_bytes()).is_err());
        }
        assert!(!decode("Stop", input.as_bytes()).unwrap().ephemeral);
        let persisted = format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","transcript_path":"/synthetic/rollout.jsonl"}}"#);
        assert!(!decode("Stop", persisted.as_bytes()).unwrap().ephemeral);
        for ephemeral in [
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","transcript_path":null}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","transcript_path":""}}"#),
        ] {
            assert!(decode("Stop", ephemeral.as_bytes()).unwrap().ephemeral);
        }
    }

    #[test]
    fn filters_structured_guardian_and_subagent_sources() {
        let cwd_json = serde_json::to_string(TEST_CWD).unwrap();
        for subagent_payload in [
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","source":{{"subagent":{{"other":"guardian"}}}}}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","source":"guardian_review"}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","thread_source":"guardian_review"}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","thread_source":"subagent"}}"#),
        ] {
            assert!(decode("Stop", subagent_payload.as_bytes()).unwrap().subagent);
        }
        let user_payload = format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","source":"vscode","thread_source":"user"}}"#);
        assert!(!decode("Stop", user_payload.as_bytes()).unwrap().subagent);
    }
}
