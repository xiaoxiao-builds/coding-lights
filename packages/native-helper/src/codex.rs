use serde::de::{self, DeserializeSeed, Error, MapAccess, Visitor};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fmt, io, path::{Component, Path, PathBuf}, time::Instant};

use crate::hook_runtime::{
    InteractionIdentity, base_event_map, bounded_trimmed_utf16, canonical_uuid, delegation_hint,
    has_valid_utf16_bounds, interaction_key, interaction_open, interaction_resolve, post_event,
};
use crate::input::{SkipJson, unique};
use crate::process::CodexSource;
use crate::support::{HookConfig, HookUse};
pub use coding_lights_native_helper::managed_hooks::CODEX_EVENTS as EVENTS;

#[derive(Default)]
struct DecodedSource {
    subagent: bool,
    non_interactive: bool,
    session_mode: Option<&'static str>,
}

struct CodexSourceSeed;
impl<'de> DeserializeSeed<'de> for CodexSourceSeed {
    type Value = DecodedSource;
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<DecodedSource, D::Error> {
        struct SourceVisitor;
        impl<'de> Visitor<'de> for SourceVisitor {
            type Value = DecodedSource;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("Codex hook source") }
            fn visit_str<E: Error>(self, value: &str) -> Result<DecodedSource, E> {
                let trimmed = bounded_trimmed_utf16(value, 128)
                    .ok_or_else(|| E::custom("invalid source"))?;
                match trimmed {
                    "subagent" | "guardian_review" | "guardian" => Ok(DecodedSource { subagent: true, non_interactive: false, session_mode: None }),
                    "exec" => Ok(DecodedSource { subagent: false, non_interactive: true, session_mode: None }),
                    "startup" => Ok(DecodedSource { subagent: false, non_interactive: false, session_mode: Some("startup") }),
                    "resume" => Ok(DecodedSource { subagent: false, non_interactive: false, session_mode: Some("resume") }),
                    "clear" => Ok(DecodedSource { subagent: false, non_interactive: false, session_mode: Some("clear") }),
                    _ => Ok(DecodedSource::default()),
                }
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<DecodedSource, A::Error> {
                let mut found = false;
                let mut keys = HashSet::new();
                while let Some(key) = map.next_key::<String>()? {
                    if key == "subagent" { found = true; }
                    map.next_value_seed(SkipJson)?;
                    unique(&mut keys, key)?;
                }
                Ok(DecodedSource { subagent: found, non_interactive: false, session_mode: None })
            }
        }
        deserializer.deserialize_any(SourceVisitor)
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum CodexInputTool {
    Sync,
    Async,
}

#[derive(Default)]
struct Payload {
    session: String,
    cwd: String,
    turn: Option<String>,
    event: String,
    subagent: bool,
    non_interactive: bool,
    session_mode: Option<&'static str>,
    ephemeral: bool,
    request_input: Option<CodexInputTool>,
    tool_use_id_key: Option<String>,
    call_id_key: Option<String>,
    tool_key: Option<String>,
    sampling: bool,
    thread: Option<String>,
    model: Option<String>,
}

impl Payload {
    fn interaction_identity(&self) -> Option<InteractionIdentity> {
        InteractionIdentity::from_keys(
            self.tool_use_id_key.clone().or_else(|| self.call_id_key.clone()),
            self.tool_key.clone(),
        )
    }
}

fn decode(hook: &str, bytes: &[u8]) -> io::Result<Payload> {
    struct Fields { model_request: bool }
    impl<'de> Visitor<'de> for Fields {
        type Value = Payload;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("Codex hook object") }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Payload, A::Error> {
            let mut fields = Payload::default();
            let mut explicit_mode: Option<&'static str> = None;
            let mut source_mode: Option<&'static str> = None;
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
                    // Fail closed when `turn_id` is explicitly present as null, empty, overlong, or non-string.
                    "turn_id" => {
                        let raw = map.next_value::<String>()?;
                        let trimmed = bounded_trimmed_utf16(&raw, 256)
                            .ok_or_else(|| A::Error::custom("invalid turn_id"))?;
                        fields.turn = Some(format!("{:x}", Sha256::digest(trimmed.as_bytes())));
                    }
                    "mode" => {
                        let raw = map.next_value::<String>()?;
                        explicit_mode = Some(match raw.as_str() {
                            "startup" => "startup",
                            "resume" => "resume",
                            "clear" => "clear",
                            _ => return Err(A::Error::custom("invalid mode")),
                        });
                    }
                    "is_subagent" => fields.subagent |= map.next_value::<bool>()?,
                    "agent_id" | "agent_type" | "parent_thread_id" => {
                        let raw = map.next_value::<String>()?;
                        let _ = bounded_trimmed_utf16(&raw, 256)
                            .ok_or_else(|| A::Error::custom("invalid subagent identity"))?;
                        fields.subagent = true;
                    }
                    "source" => {
                        let decoded = map.next_value_seed(CodexSourceSeed)?;
                        fields.subagent |= decoded.subagent;
                        fields.non_interactive |= decoded.non_interactive;
                        if decoded.session_mode.is_some() {
                            source_mode = decoded.session_mode;
                        }
                    }
                    "originator" => {
                        let raw = map.next_value::<String>()?;
                        let trimmed = bounded_trimmed_utf16(&raw, 128)
                            .ok_or_else(|| A::Error::custom("invalid originator"))?;
                        fields.non_interactive |= trimmed == "codex_exec";
                    }
                    "thread_source" => {
                        let raw = map.next_value::<String>()?;
                        let trimmed = bounded_trimmed_utf16(&raw, 128)
                            .ok_or_else(|| A::Error::custom("invalid thread_source"))?;
                        // Only filter proven background/internal thread sources so future interactive
                        // Codex desktop sources keep working without being silently dropped.
                        fields.subagent |= matches!(
                            trimmed,
                            "subagent" | "guardian_review" | "guardian" | "computer_history"
                        );
                    }
                    "reason" => {
                        let raw = map.next_value::<String>()?;
                        let trimmed = bounded_trimmed_utf16(&raw, 128)
                            .ok_or_else(|| A::Error::custom("invalid reason"))?;
                        fields.subagent |= trimmed == "subagent";
                    }
                    // Codex Desktop internal ephemeral threads (not persisted to rollout/state DB)
                    // send transcript_path: null; check emptiness only and never retain the path.
                    "transcript_path" => {
                        fields.ephemeral = map.next_value::<Option<String>>()?.as_deref().is_none_or(str::is_empty);
                    }
                    "tool_name" => {
                        let raw = map.next_value::<String>()?;
                        let trimmed = bounded_trimmed_utf16(&raw, 256)
                            .ok_or_else(|| A::Error::custom("invalid tool_name"))?;
                        fields.request_input = match trimmed {
                            "request_user_input" => Some(CodexInputTool::Sync),
                            "request_user_input_async" => Some(CodexInputTool::Async),
                            _ => None,
                        };
                        fields.tool_key = Some(interaction_key("codex:tool", trimmed));
                    }
                    "tool_use_id" => {
                        let raw = map.next_value::<String>()?;
                        let trimmed = bounded_trimmed_utf16(&raw, 256)
                            .ok_or_else(|| A::Error::custom("invalid tool_use_id"))?;
                        fields.tool_use_id_key = Some(interaction_key("codex:call", trimmed));
                    }
                    "call_id" => {
                        let raw = map.next_value::<String>()?;
                        let trimmed = bounded_trimmed_utf16(&raw, 256)
                            .ok_or_else(|| A::Error::custom("invalid call_id"))?;
                        fields.call_id_key = Some(interaction_key("codex:call", trimmed));
                    }
                    _ => map.next_value_seed(SkipJson)?,
                }
                unique(&mut keys, key)?;
            }
            if let (Some(explicit), Some(from_source)) = (explicit_mode, source_mode)
                && explicit != from_source
            {
                return Err(A::Error::custom("conflicting session mode"));
            }
            if let (Some(tu), Some(cid)) = (fields.tool_use_id_key.as_deref(), fields.call_id_key.as_deref())
                && tu != cid
            {
                return Err(A::Error::custom("conflicting tool call identity"));
            }
            fields.session_mode = explicit_mode.or(source_mode);
            Ok(fields)
        }
    }
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let payload = de::Deserializer::deserialize_map(&mut decoder, Fields { model_request: hook == "PreModelRequest" })?;
    decoder.end()?;
    if !canonical_uuid(&payload.session) || payload.event != hook || !EVENTS.contains(&hook)
        || !std::path::Path::new(&payload.cwd).is_absolute()
        || !has_valid_utf16_bounds(&payload.cwd, 4096)
        || (hook == "PreToolUse" && payload.request_input.is_none()) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(payload)
}

fn build_event_object(
    hook: &str,
    payload: &Payload,
    origin: &CodexSource,
    project: Option<&crate::project::Project>,
    timestamp: &str,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let surface = match origin {
        CodexSource::Desktop => "desktop",
        CodexSource::Terminal(_) => "terminal",
        CodexSource::DelegatedBackground(_) => "unknown",
        CodexSource::Unknown => return None,
    };
    if surface == "terminal" && project.is_none() { return None; }
    let identity = payload.interaction_identity();
    let (kind, op, require_existing, attention, interaction) = match hook {
        "SessionStart" => ("session", "open", false, None, None),
        "UserPromptSubmit" => ("turn", "begin", false, None, None),
        "PreModelRequest" => ("turn", "resume", true, None, Some(interaction_resolve(None, None, None))),
        "PreToolUse" => match payload.request_input {
            Some(CodexInputTool::Sync) => {
                ("turn", "attention", false, Some("input"), Some(interaction_open("input", identity.as_ref(), true, false, None)))
            }
            Some(CodexInputTool::Async) => {
                ("turn", "attention", false, Some("input"), Some(interaction_open("input", identity.as_ref(), false, false, None)))
            }
            None => return None,
        },
        "PermissionRequest" => {
            ("turn", "attention", false, Some("approval"), Some(interaction_open("approval", identity.as_ref(), true, true, None)))
        }
        "PostToolUse" => {
            let resolve = match payload.request_input {
                Some(CodexInputTool::Sync) => Some(interaction_resolve(Some("input"), identity.as_ref(), None)),
                // Non-blocking async prompts return accepted immediately; PostToolUse never proves the user answered.
                Some(CodexInputTool::Async) => None,
                None => identity.as_ref().map(|id| interaction_resolve(Some("approval"), Some(id), None)),
            };
            ("turn", "progress", true, None, resolve)
        }
        "Stop" => ("turn", "reply", false, None, None),
        "Interrupt" => ("turn", "idle", false, None, None),
        "SessionEnd" => ("session", "end", false, None, None),
        _ => return None,
    };
    let mut session = json!({ "surface": surface });
    let mut event = base_event_map(
        kind,
        op,
        "codex-desktop",
        &payload.session,
        timestamp,
        project,
        "codex-desktop-unlinked",
    );
    if kind == "session" && op == "open"
        && let Some(mode) = payload.session_mode
    {
        event.insert("mode".into(), json!(mode));
    }
    if require_existing { event.insert("require_existing".into(), json!(true)); }
    if let Some(kind) = attention { event.insert("attention".into(), json!(kind)); }
    if let Some(interaction) = interaction { event.insert("interaction".into(), interaction); }
    if kind == "turn" && let Some(turn) = &payload.turn {
        event.insert("order".into(), json!({ "turn_id": turn }));
    }
    match origin {
        CodexSource::Terminal(cli) => {
            session["terminal_tty"] = json!(cli.tty);
            session["process_instance"] = json!(format!("{}:{}", cli.pid, cli.started_at_ms));
        }
        CodexSource::DelegatedBackground(agent) => {
            event.insert("delegation".into(), delegation_hint(agent));
        }
        _ => (),
    }
    event.insert("session".into(), session);
    Some(event)
}

pub fn publish(hook: &str, fixture: bool, deadline: Instant, timestamp: String) -> io::Result<()> {
    let payload = decode(hook, &crate::input::read(deadline)?)?;
    if payload.subagent { return Ok(()); }
    // Compaction can run after a real reply. Only foreground sampling by this
    // exact thread is evidence that it continued without another user prompt.
    if hook == "PreModelRequest" && (!payload.sampling || payload.turn.is_none()
        || payload.thread.as_deref() != Some(payload.session.as_str())) { return Ok(()); }
    let (origin, worker) = if fixture { (CodexSource::Desktop, None) } else { crate::process::codex_source() };
    if matches!(origin, CodexSource::Desktop) && (payload.ephemeral || payload.non_interactive) { return Ok(()); }
    if matches!(origin, CodexSource::Unknown) { return Ok(()); }
    let config = HookConfig::load(fixture, HookUse::Codex)?;
    // Resolve workspaces (including linked Git worktree subdirs) FIRST, then
    // apply the non-authoritative desktop dated-folder fallback only if the
    // resolved target still lives inside `Documents/Codex/YYYY-MM-DD/<slot>`.
    // Codex Desktop's official SQLite global state (`local-projects`,
    // `thread-project-assignments`, `projectless-thread-ids`) remains the
    // authoritative source of truth and overrides provisional hook guesses via
    // authoritative `workspace` metadata events.
    let project = crate::project::resolve_workspace(&payload.cwd, &config.support).filter(|resolved| {
        !(matches!(origin, CodexSource::Desktop)
            && is_provisional_codex_projectless_dir(&resolved.project_path, &config.support))
    });
    if let (CodexSource::DelegatedBackground(caller), Some(worker)) = (&origin, worker.as_deref()) {
        if matches!(hook, "PreModelRequest" | "Stop" | "Interrupt" | "SessionEnd") {
            let sub_deadline = crate::hook_runtime::delegation_sub_deadline(deadline, hook != "PreModelRequest");
            let _ = crate::delegation::Invocation {
                agent: "codex-desktop", caller, worker, model: payload.model.as_deref(),
                finished: hook != "PreModelRequest", project: project.as_ref().map(|p| p.project_id.as_str()),
                timestamp: &timestamp,
            }.publish(&config, sub_deadline);
        }
        if matches!(hook, "PreModelRequest" | "SessionStart" | "UserPromptSubmit" | "Stop") { return Ok(()); }
    }
    let Some(event) = build_event_object(hook, &payload, &origin, project.as_ref(), &timestamp) else {
        return Ok(());
    };
    post_event(&config, &serde_json::to_vec(&serde_json::Value::Object(event))?, deadline)
}

fn is_provisional_codex_projectless_dir(path: &str, support: &Path) -> bool {
    is_provisional_codex_projectless_dir_in(path, support, crate::project::account_home)
}

#[cfg(test)]
fn resolve_codex_desktop_project_in(
    cwd: &str,
    support: &Path,
    lookup_home: impl FnOnce() -> Option<PathBuf>,
) -> Option<crate::project::Project> {
    crate::project::resolve_workspace(cwd, support).filter(|resolved| {
        !is_provisional_codex_projectless_dir_in(&resolved.project_path, support, lookup_home)
    })
}

fn is_provisional_codex_projectless_dir_in(
    path: &str,
    support: &Path,
    lookup_home: impl FnOnce() -> Option<PathBuf>,
) -> bool {
    let Some(raw) = crate::project::checked_absolute(path) else { return false };
    let normalized = crate::project::normalize_workspace(raw);
    let physical = crate::project::physical_path(raw).ok();
    let mut homes = Vec::new();
    #[cfg(target_os = "macos")]
    if let Some(installed) = support
        .ends_with(crate::support::MACOS_SUPPORT_SUFFIX)
        .then(|| support.ancestors().nth(3))
        .flatten()
    {
        homes.push(installed.to_path_buf());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = support;
    if let Some(home) = lookup_home() {
        if let Ok(phys_home) = crate::project::physical_path(&home) {
            homes.push(phys_home);
        }
        homes.push(home);
    }
    let candidates = [physical.as_deref(), Some(normalized.as_path())];
    for candidate in candidates.into_iter().flatten() {
        for home in &homes {
            if let Some(date_dir) = codex_projectless_date_root(candidate, home) {
                // Explicit project identity (.git or .coding-light.json) on this directory
                // or any enclosing directory under `Documents/Codex/YYYY-MM-DD/` takes precedence.
                let mut cursor = candidate;
                while !same_codex_path(cursor, &date_dir) {
                    if cursor.join(".git").exists()
                        || crate::project::configured_identity(cursor).is_some()
                    {
                        return false;
                    }
                    let Some(parent) = cursor.parent() else { break };
                    cursor = parent;
                }
                return true;
            }
        }
    }
    false
}

fn same_codex_path(left: &Path, right: &Path) -> bool {
    crate::project::workspace_within(left, right) && crate::project::workspace_within(right, left)
}

fn codex_projectless_date_root(candidate: &Path, home: &Path) -> Option<PathBuf> {
    let codex_docs = home.join("Documents").join("Codex");
    if !crate::project::workspace_within(candidate, &codex_docs) {
        return None;
    }
    let mut rest = candidate.components().skip(codex_docs.components().count());
    let Some(Component::Normal(date_dir)) = rest.next() else { return None };
    let date_str = date_dir.to_str()?;
    let bytes = date_str.as_bytes();
    let is_iso_date = bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes.iter().enumerate().all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit());
    if is_iso_date && matches!(rest.next(), Some(Component::Normal(_))) {
        Some(codex_docs.join(date_dir))
    } else {
        None
    }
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
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","thread_source":"guardian"}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","thread_source":"subagent"}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","thread_source":"computer_history"}}"#),
        ] {
            assert!(decode("Stop", subagent_payload.as_bytes()).unwrap().subagent, "{subagent_payload}");
        }
        for non_interactive_payload in [
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","source":"exec"}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","originator":"codex_exec"}}"#),
        ] {
            assert!(decode("Stop", non_interactive_payload.as_bytes()).unwrap().non_interactive, "{non_interactive_payload}");
        }
        for preserved_payload in [
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","source":"vscode","thread_source":"user"}}"#),
            format!(r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{cwd_json},"hook_event_name":"Stop","source":"future_desktop","thread_source":"future_interactive_mode"}}"#),
        ] {
            let decoded = decode("Stop", preserved_payload.as_bytes()).unwrap();
            assert!(!decoded.subagent && !decoded.non_interactive, "{preserved_payload}");
        }

        // Path length bound uses UTF-16 code units (matching project.rs & JS), not UTF-8 byte count.
        let cjk_ok = if cfg!(windows) {
            format!(r"C:\{}项目", "a".repeat(4090))
        } else {
            format!("/{}项目", "a".repeat(4093))
        };
        assert!(cjk_ok.len() > 4096);
        assert!(cjk_ok.encode_utf16().count() <= 4096);
        let cjk_ok_payload = json!({
            "session_id": "00000000-0000-4000-8000-000000000001",
            "cwd": cjk_ok,
            "hook_event_name": "Stop",
        });
        assert!(decode("Stop", &serde_json::to_vec(&cjk_ok_payload).unwrap()).is_ok());

        let over_utf16 = format!("{}{}", if cfg!(windows) { r"C:\" } else { "/" }, "a".repeat(4097));
        let over_payload = json!({
            "session_id": "00000000-0000-4000-8000-000000000001",
            "cwd": over_utf16,
            "hook_event_name": "Stop",
        });
        assert!(decode("Stop", &serde_json::to_vec(&over_payload).unwrap()).is_err());
    }

    #[test]
    fn provisional_codex_projectless_fallback_respects_explicit_repos_and_dated_layout() {
        let fixture = crate::project::tests::Fixture::new();
        let home = fixture.directory("home");
        let support = fixture.directory("support");
        let standalone = fixture.directory("home/Documents/Codex/2026-12-17/example-standalone-chat");
        let outputs = fixture.directory("home/Documents/Codex/2026-12-17/example-standalone-chat/outputs");
        let real_doc_project = fixture.directory("home/Documents/real-project");
        let non_dated = fixture.directory("home/Documents/Codex/custom-folder/repo");
        let date_root = fixture.directory("home/Documents/Codex/2026-12-17");
        let git_inside_dated = fixture.directory("home/Documents/Codex/2026-12-17/real-git-repo");
        let _ = fixture.directory("home/Documents/Codex/2026-12-17/real-git-repo/.git");
        let configured_inside_dated = fixture.directory("home/Documents/Codex/2026-12-17/configured-repo");
        std::fs::write(
            configured_inside_dated.join(".coding-light.json"),
            r#"{"project_id":"explicit-proj","project_name":"Explicit"}"#,
        ).unwrap();

        assert!(is_provisional_codex_projectless_dir_in(standalone.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(is_provisional_codex_projectless_dir_in(outputs.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_provisional_codex_projectless_dir_in(real_doc_project.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_provisional_codex_projectless_dir_in(non_dated.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_provisional_codex_projectless_dir_in(date_root.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_provisional_codex_projectless_dir_in(git_inside_dated.to_str().unwrap(), &support, || Some(home.clone())));
        let git_subdir_inside_dated = fixture.directory("home/Documents/Codex/2026-12-17/real-git-repo/src");
        assert!(!is_provisional_codex_projectless_dir_in(git_subdir_inside_dated.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_provisional_codex_projectless_dir_in(configured_inside_dated.to_str().unwrap(), &support, || Some(home.clone())));

        // A linked Git worktree subdir inside `Documents/Codex/YYYY-MM-DD/` must resolve to its
        // external main repo BEFORE the provisional dated-folder fallback is evaluated.
        let main_repo = fixture.directory("home/projects/main_repo");
        let wt_meta = fixture.directory("home/projects/main_repo/.git/worktrees/dated_wt");
        let dated_wt = fixture.directory("home/Documents/Codex/2026-12-17/dated_wt");
        let dated_wt_sub = fixture.directory("home/Documents/Codex/2026-12-17/dated_wt/packages/app");
        std::fs::write(dated_wt.join(".git"), format!("gitdir: {}\n", wt_meta.to_str().unwrap())).unwrap();
        std::fs::write(wt_meta.join("commondir"), "../..\n").unwrap();
        std::fs::write(wt_meta.join("gitdir"), format!("{}\n", dated_wt.join(".git").to_str().unwrap())).unwrap();
        let resolved = resolve_codex_desktop_project_in(dated_wt_sub.to_str().unwrap(), &support, || Some(home.clone()))
            .expect("linked worktree subdir under dated Codex folder must resolve to main repo");
        assert_eq!(resolved.project_name, "main_repo");
        assert_eq!(resolved.project_path, main_repo.to_str().unwrap());
        assert!(resolve_codex_desktop_project_in(standalone.to_str().unwrap(), &support, || Some(home)).is_none());
    }

    #[test]
    fn decodes_sync_async_input_tools_permission_request_and_hashed_call_keys() {
        let base = |hook: &str, extra: serde_json::Value| {
            let mut obj = json!({
                "session_id": "00000000-0000-4000-8000-000000000001",
                "cwd": TEST_CWD,
                "hook_event_name": hook,
            });
            for (k, v) in extra.as_object().unwrap() {
                obj[k] = v.clone();
            }
            serde_json::to_vec(&obj).unwrap()
        };
        let sync = decode("PreToolUse", &base("PreToolUse", json!({"tool_name":"request_user_input","tool_use_id":"call-1"}))).unwrap();
        assert!(sync.request_input == Some(CodexInputTool::Sync));
        assert_eq!(
            sync.interaction_identity(),
            InteractionIdentity::from_ids(Some("call-1"), "codex:call", Some("request_user_input"), "codex:tool"),
        );

        let async_q = decode("PreToolUse", &base("PreToolUse", json!({"tool_name":"request_user_input_async","call_id":"call-2"}))).unwrap();
        assert!(async_q.request_input == Some(CodexInputTool::Async));
        assert_eq!(
            async_q.interaction_identity(),
            InteractionIdentity::from_ids(Some("call-2"), "codex:call", Some("request_user_input_async"), "codex:tool"),
        );

        assert!(decode("PreToolUse", &base("PreToolUse", json!({"tool_name":"exec_command"}))).is_err());

        let perm = decode("PermissionRequest", &base("PermissionRequest", json!({"tool_name":"exec_command"}))).unwrap();
        assert_eq!(
            perm.interaction_identity(),
            InteractionIdentity::from_ids(None, "codex:call", Some("exec_command"), "codex:tool"),
        );

        // Conflicting tool_use_id vs call_id fails closed regardless of JSON key order; agreeing IDs succeed.
        let conflict_a = format!(
            r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{},"hook_event_name":"PermissionRequest","tool_name":"exec_command","tool_use_id":"tu-first","call_id":"call-second"}}"#,
            serde_json::to_string(TEST_CWD).unwrap(),
        );
        let conflict_b = format!(
            r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{},"hook_event_name":"PermissionRequest","tool_name":"exec_command","call_id":"call-second","tool_use_id":"tu-first"}}"#,
            serde_json::to_string(TEST_CWD).unwrap(),
        );
        assert!(decode("PermissionRequest", conflict_a.as_bytes()).is_err());
        assert!(decode("PermissionRequest", conflict_b.as_bytes()).is_err());
        let agreeing = format!(
            r#"{{"session_id":"00000000-0000-4000-8000-000000000001","cwd":{},"hook_event_name":"PermissionRequest","tool_name":"exec_command","call_id":"call-same","tool_use_id":"call-same"}}"#,
            serde_json::to_string(TEST_CWD).unwrap(),
        );
        assert_eq!(
            decode("PermissionRequest", agreeing.as_bytes()).unwrap().interaction_identity(),
            InteractionIdentity::from_ids(Some("call-same"), "codex:call", Some("exec_command"), "codex:tool"),
        );

        // Malformed tool_use_id / call_id / tool_name / turn_id fail closed instead of degrading to untyped or turn-less events.
        let long_id = "x".repeat(257);
        for bad in [
            json!({"tool_name": "exec_command", "tool_use_id": long_id}),
            json!({"tool_name": "exec_command", "tool_use_id": ""}),
            json!({"tool_name": "exec_command", "tool_use_id": "   "}),
            json!({"tool_name": "exec_command", "tool_use_id": null}),
            json!({"tool_name": "exec_command", "call_id": "bad\ncall"}),
            json!({"tool_name": "", "tool_use_id": "call-1"}),
            json!({"tool_name": null}),
        ] {
            assert!(decode("PostToolUse", &base("PostToolUse", bad.clone())).is_err(), "{bad}");
            assert!(decode("PermissionRequest", &base("PermissionRequest", bad.clone())).is_err(), "{bad}");
        }
        for bad_turn in [json!(null), json!(""), json!("   "), json!(long_id), json!("bad\nturn"), json!(42)] {
            assert!(decode("Stop", &base("Stop", json!({"turn_id": bad_turn}))).is_err(), "{bad_turn}");
        }

        // SessionStart forwards explicit `source` (`startup`/`resume`/`clear`) as `mode` while filtering subagent sources.
        let resume_payload = decode("SessionStart", &base("SessionStart", json!({"source": "resume"}))).unwrap();
        assert!(!resume_payload.subagent);
        assert_eq!(resume_payload.session_mode, Some("resume"));
        let resume_event = build_event_object(
            "SessionStart",
            &resume_payload,
            &CodexSource::Desktop,
            None,
            "2026-12-25T10:00:00.000000000Z",
        ).unwrap();
        assert_eq!(resume_event["kind"], "session");
        assert_eq!(resume_event["op"], "open");
        assert_eq!(resume_event["mode"], "resume");

        // SessionStart forwards explicit top-level `mode` (`startup`/`resume`/`clear`) as well as
        // `source`, rejecting invalid modes or conflicting `mode` + `source` values.
        for valid_mode in ["startup", "resume", "clear"] {
            let mode_payload = decode("SessionStart", &base("SessionStart", json!({"mode": valid_mode}))).unwrap();
            assert_eq!(mode_payload.session_mode, Some(valid_mode));
            let mode_event = build_event_object(
                "SessionStart",
                &mode_payload,
                &CodexSource::Desktop,
                None,
                "2026-12-25T10:00:00.000000000Z",
            ).unwrap();
            assert_eq!(mode_event["mode"], valid_mode);
        }
        let matching_both = decode("SessionStart", &base("SessionStart", json!({"mode": "resume", "source": "resume"}))).unwrap();
        assert_eq!(matching_both.session_mode, Some("resume"));
        for bad_mode in [
            json!({"mode": null}),
            json!({"mode": ""}),
            json!({"mode": "compact"}),
            json!({"mode": 1}),
            json!({"mode": "resume", "source": "startup"}),
        ] {
            assert!(decode("SessionStart", &base("SessionStart", bad_mode.clone())).is_err(), "{bad_mode}");
        }

        // Strict three-state fail-closed validation on subagent & source markers (never degrade null/empty to main session).
        for bad_marker in [
            json!({"is_subagent": null}),
            json!({"is_subagent": "false"}),
            json!({"agent_id": null}),
            json!({"agent_id": ""}),
            json!({"agent_id": "   "}),
            json!({"agent_type": null}),
            json!({"parent_thread_id": ""}),
            json!({"source": null}),
            json!({"source": ""}),
            json!({"source": "   "}),
            json!({"thread_source": null}),
            json!({"thread_source": "   "}),
            json!({"reason": null}),
            json!({"reason": ""}),
        ] {
            assert!(decode("Stop", &base("Stop", bad_marker.clone())).is_err(), "{bad_marker}");
        }

        let unknown_source = decode("SessionStart", &base("SessionStart", json!({"source": "vscode"}))).unwrap();
        assert_eq!(unknown_source.session_mode, None);
        let unknown_event = build_event_object(
            "SessionStart",
            &unknown_source,
            &CodexSource::Desktop,
            None,
            "2026-12-25T10:00:00.000000000Z",
        ).unwrap();
        assert!(!unknown_event.contains_key("mode"));
    }
}
