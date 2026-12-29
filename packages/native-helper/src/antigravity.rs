use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fmt;
use std::io;
use std::path::Path;
use std::time::Instant;

use crate::hook_runtime::delegation_sub_deadline;
use crate::process::AntigravitySource;
use crate::project::Project;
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
    publish_parsed(
        hook,
        fixture,
        payload,
        &origin,
        orchestrator,
        worker.as_deref(),
        deadline,
        timestamp,
        || HookConfig::load(fixture, HookUse::Antigravity),
        |cwd, config| crate::project::resolve_workspace(cwd, &config.support),
        |invocation, config, sub_deadline| invocation.publish(config, sub_deadline),
        crate::hook_runtime::post_event,
    )
}

#[allow(clippy::too_many_arguments)]
fn publish_parsed<C>(
    hook: &str,
    fixture: bool,
    payload: Payload,
    origin: &AntigravitySource,
    orchestrator: Option<&str>,
    worker: Option<&str>,
    deadline: Instant,
    timestamp: String,
    load_config: impl FnOnce() -> io::Result<C>,
    resolve_project: impl FnOnce(&str, &C) -> Option<Project>,
    send_delegation_fn: impl FnOnce(crate::delegation::Invocation<'_>, &C, Instant) -> io::Result<()>,
    send_event_fn: impl FnOnce(&C, &[u8], Instant) -> io::Result<()>,
) -> io::Result<()> {
    let send_delegation = matches!(
        (origin, orchestrator, worker, hook),
        (AntigravitySource::BackgroundCli, Some(_), Some(_), "PreInvocation" | "Stop")
    );
    let surface = hook_surface(origin, fixture, hook, &payload, orchestrator);
    if !send_delegation && surface.is_none() {
        return Ok(());
    }
    let config = load_config()?;
    let workspace_surface = surface.map_or("unknown", |(name, _)| name);
    let project = workspace(&payload, workspace_surface).and_then(|cwd| resolve_project(cwd, &config));
    if send_delegation
        && let (Some(caller), Some(worker)) = (orchestrator, worker)
    {
        let sub_deadline = delegation_sub_deadline(deadline, surface.is_some());
        let _ = send_delegation_fn(
            crate::delegation::Invocation {
                agent: "antigravity",
                caller,
                worker,
                model: payload.model.as_deref(),
                finished: hook == "Stop",
                project: project.as_ref().map(|p| p.project_id.as_str()),
                timestamp: &timestamp,
            },
            &config,
            sub_deadline,
        );
    }
    let Some(surface) = surface else { return Ok(()); };
    let event = build_event_with_project(hook, payload, project.as_ref(), timestamp, surface, orchestrator);
    send_event_fn(&config, &serde_json::to_vec(&event)?, deadline)
}

#[derive(Default)]
struct Payload {
    conversation_id: String,
    model: Option<String>,
    is_subagent: bool,
    user_initiated: bool,
    cwd: Option<String>,
    artifact_directory_path: Option<String>,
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
                    "parentConversationId" | "parent_conversation_id" => {
                        let raw = map.next_value::<String>()?;
                        if !bounded(&raw, 256) {
                            return Err(A::Error::custom("invalid parentConversationId"));
                        }
                        fields.is_subagent = true;
                    }
                    "rootConversationId" | "root_conversation_id" => {
                        let raw = map.next_value::<String>()?;
                        if !bounded(&raw, 256) {
                            return Err(A::Error::custom("invalid rootConversationId"));
                        }
                        root_conversation_id = Some(raw);
                    }
                    "agentName" | "agent_name" => {
                        let raw = map.next_value::<Option<String>>()?;
                        if let Some(name) = raw
                            && !name.is_empty()
                        {
                            if !bounded(&name, 256) {
                                return Err(A::Error::custom("invalid agentName"));
                            }
                            fields.is_subagent = true;
                        }
                    }
                    "isSubagent" | "is_subagent" => {
                        fields.is_subagent |= map.next_value::<bool>()?;
                    }
                    "lastUserInput" => {
                        fields.user_initiated = map.next_value_seed(HasNonWhitespaceText)?;
                    }
                    "cwd" => fields.cwd = Some(map.next_value()?),
                    "artifactDirectoryPath" => fields.artifact_directory_path = map.next_value()?,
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
    crate::hook_runtime::is_strict_bounded_utf16(value, limit)
}

fn workspace<'a>(payload: &'a Payload, surface: &str) -> Option<&'a str> {
    let candidate = match (payload.cwd.as_deref(), &payload.workspace_paths) {
        (_, Some(WorkspacePaths::Empty | WorkspacePaths::Ambiguous)) => return None,
        (None, Some(WorkspacePaths::Single(path))) => path,
        (Some(cwd), Some(WorkspacePaths::Single(path))) if cwd == path => cwd,
        (_, Some(WorkspacePaths::Single(_))) => return None,
        // Desktop hooks always populate `workspacePaths` for workspace-backed sessions;
        // omitting it marks an outside-of-project chat whose `cwd` is an internal scratch dir.
        (_, None) if surface == "desktop" => return None,
        (Some(cwd), None) => cwd,
        (None, None) => return None,
    };
    if !bounded(candidate, 4096) || !Path::new(candidate).is_absolute() {
        return None;
    }
    if payload.artifact_directory_path.as_deref()
        .is_some_and(|dir| crate::project::path_is_within(candidate, dir))
    {
        return None;
    }
    Some(candidate)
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

#[cfg(test)]
fn build_event(
    hook: &str, payload: Payload, support: &Path, timestamp: String,
    (surface, tty): (&str, Option<&str>), orchestrator: Option<&str>,
) -> Value {
    let project = workspace(&payload, surface).and_then(|cwd| crate::project::resolve_workspace(cwd, support));
    build_event_with_project(hook, payload, project.as_ref(), timestamp, (surface, tty), orchestrator)
}

fn build_event_with_project(
    hook: &str, payload: Payload, project: Option<&Project>, timestamp: String,
    (surface, tty): (&str, Option<&str>), orchestrator: Option<&str>,
) -> Value {
    let mut session = json!({ "surface": surface });
    if let Some(tty) = tty { session["terminal_tty"] = json!(tty); }
    let mut require_existing = !payload.user_initiated;
    let mut passive = false;
    let (kind, op, scope, failure, order) = match hook {
        "SessionStart" => if project.is_some() {
            ("session", "open", None, None, None)
        } else {
            ("session", "presence", Some("host"), None, None)
        },
        "PreInvocation" => ("turn", "begin", None, None, None),
        "PostToolUse" => {
            passive = true;
            require_existing = true;
            ("turn", "progress", None, None, None)
        }
        "PostInvocation" => {
            require_existing = true;
            ("turn", "progress", None, None, Some(json!({ "readonly": true })))
        }
        "Stop" => {
            let (op, failure, unfinished) = stop_outcome(&payload);
            if unfinished { require_existing = true; }
            let mut order = serde_json::Map::new();
            if let Some(num) = payload.execution_num { order.insert("execution_seq".into(), json!(num)); }
            if unfinished { order.insert("unfinished".into(), json!(true)); }
            ("turn", op, None, failure, (!order.is_empty()).then_some(Value::Object(order)))
        }
        _ => unreachable!("decoded Hook allowlist"),
    };
    let mut event = crate::hook_runtime::base_event_map(
        kind,
        op,
        "antigravity",
        &payload.conversation_id,
        &timestamp,
        project,
        "antigravity-unlinked",
    );
    event.insert("session".into(), session);
    if let Some(scope) = scope { event.insert("scope".into(), json!(scope)); }
    if passive { event.insert("passive".into(), json!(true)); }
    if let Some(failure) = failure { event.insert("failure".into(), json!(failure)); }
    if let Some(order) = order { event.insert("order".into(), order); }
    if require_existing {
        event.insert("require_existing".into(), json!(true));
    }
    if let Some(agent) = orchestrator {
        event.insert("delegation".into(), crate::hook_runtime::delegation_hint(agent));
    }
    Value::Object(event)
}

fn stop_outcome(payload: &Payload) -> (&'static str, Option<&'static str>, bool) {
    match (&payload.termination_reason, payload.fully_idle) {
        (Some(StopReason::Failure), _) => ("fail", Some("failed"), false),
        (_, Some(false)) => ("progress", None, true),
        (Some(StopReason::NoToolCall), Some(true)) => ("reply", None, false),
        (Some(StopReason::NoToolCall), None) => ("progress", None, true),
        _ => ("idle", None, false),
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
            ("NO_TOOL_CALL", true, ("reply", None, false)),
            ("NO_TOOL_CALL", false, ("progress", None, true)),
            ("ERROR", true, ("fail", Some("failed"), false)),
            ("ERROR", false, ("fail", Some("failed"), false)),
            ("MAX_INVOCATIONS", true, ("fail", Some("failed"), false)),
            ("MAX_FORCED_INVOCATIONS", true, ("fail", Some("failed"), false)),
            ("MAX_TOKEN_BUDGET_EXCEEDED", true, ("fail", Some("failed"), false)),
            ("USER_CANCELED", true, ("idle", None, false)),
            ("USER_CANCELED", false, ("progress", None, true)),
            ("TERMINAL_STEP_TYPE", true, ("idle", None, false)),
            ("INJECTED_RESPONSE", true, ("idle", None, false)),
            ("TERMINAL_CUSTOM_HOOK", true, ("idle", None, false)),
            ("future_reason", true, ("idle", None, false)),
        ];
        for (reason, fully_idle, expected) in cases {
            let bytes = serde_json::to_vec(&json!({
                "conversationId": "synthetic", "executionNum": i32::MAX,
                "terminationReason": reason, "fullyIdle": fully_idle,
                "continuationActive": false,
            })).unwrap();
            let payload = decode("Stop", &bytes).unwrap();
            assert_eq!(stop_outcome(&payload), expected, "{reason}");
            assert_eq!(payload.execution_num, Some(i32::MAX as u32));
            assert_eq!(payload.continuation_active, Some(false));
            let fixture = crate::project::tests::Fixture::new();
            let event = build_event("Stop", payload, &fixture.directory("support"), crate::now_iso(), ("desktop", None), None);
            assert_eq!(event.get("background"), None, "{reason} fully_idle={fully_idle}");
            assert_eq!(event["order"]["execution_seq"], json!(i32::MAX));
            assert_eq!(event.get("antigravity_continuation_active"), None);
        }
        let no_idle_proof = decode("Stop", br#"{"conversationId":"synthetic","terminationReason":"NO_TOOL_CALL"}"#).unwrap();
        assert_eq!(stop_outcome(&no_idle_proof), ("progress", None, true));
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
        for sub in [
            br#"{"conversationId":"sub-1","agentName":"browser"}"#.as_slice(),
            br#"{"conversationId":"sub-2","agent_name":"research"}"#,
            br#"{"conversationId":"sub-3","isSubagent":true}"#,
            br#"{"conversationId":"sub-4","parent_conversation_id":"root-1"}"#,
        ] {
            assert!(decode("Stop", sub).unwrap().is_subagent);
        }
        assert!(!decode("Stop", br#"{"conversationId":"main-1","agentName":"","isSubagent":false}"#).unwrap().is_subagent);
    }

    #[test]
    fn only_a_single_consistent_structured_workspace_can_associate() {
        let fixture = crate::project::tests::Fixture::new();
        let support = fixture.directory("support");
        let repo = fixture.directory("repo");
        let brain = fixture.directory("brain/safe-session");
        let scratch = fixture.directory("brain/safe-session/scratch");
        #[cfg(unix)]
        let (deleted_alias_scratch, dotdot_alias_scratch) = {
            let alias = fixture.root.join("brain-alias");
            std::os::unix::fs::symlink(&brain, &alias).unwrap();
            let sub = fixture.directory("brain/safe-session/sub");
            let sub_alias = fixture.root.join("sub-alias");
            std::os::unix::fs::symlink(&sub, &sub_alias).unwrap();
            (alias.join("deleted-scratch"), sub_alias.join("..").join("scratch"))
        };
        #[cfg(not(unix))]
        let (deleted_alias_scratch, dotdot_alias_scratch) = (brain.join("deleted-scratch"), brain.join("scratch"));
        std::fs::create_dir(repo.join(".git")).unwrap();
        for (surface, metadata, linked) in [
            (("desktop", None), json!({"workspacePaths": [repo]}), true),
            (("desktop", None), json!({"cwd": repo, "workspacePaths": [repo]}), true),
            // Desktop outside-of-project conversations omit workspacePaths or pass [] and use scratch as cwd.
            (("desktop", None), json!({"cwd": repo}), false),
            (("desktop", None), json!({"cwd": scratch, "artifactDirectoryPath": brain}), false),
            (("desktop", None), json!({"cwd": scratch, "workspacePaths": [], "artifactDirectoryPath": brain}), false),
            (("desktop", None), json!({"cwd": scratch, "workspacePaths": [scratch], "artifactDirectoryPath": brain}), false),
            (("desktop", None), json!({"cwd": deleted_alias_scratch, "workspacePaths": [deleted_alias_scratch], "artifactDirectoryPath": brain}), false),
            (("desktop", None), json!({"cwd": dotdot_alias_scratch, "workspacePaths": [dotdot_alias_scratch], "artifactDirectoryPath": brain}), false),
            (("desktop", None), json!({"cwd": repo, "workspacePaths": ["/other"]}), false),
            (("desktop", None), json!({"cwd": repo, "workspacePaths": [repo, "/other"]}), false),
            (("desktop", None), json!({"cwd": "a".repeat(4097)}), false),
            (("desktop", None), json!({"workspacePaths": ["relative"]}), false),
            (("desktop", None), json!({}), false),
            (("terminal", Some("ttys001")), json!({"cwd": repo}), true),
            (("terminal", Some("ttys001")), json!({"cwd": repo, "workspacePaths": []}), false),
            (("terminal", Some("ttys001")), json!({"cwd": scratch, "artifactDirectoryPath": brain}), false),
        ] {
            let mut payload = metadata;
            payload["conversationId"] = json!("safe-session");
            payload["error"] = json!({"body": "private-fixture-sentinel"});
            payload["toolCall"] = json!({"args": {"cwd": repo}});
            let bytes = serde_json::to_vec(&payload).unwrap();
            let decoded = decode("SessionStart", &bytes).unwrap();
            let event = build_event("SessionStart", decoded, &support, crate::now_iso(), surface, None);
            assert_eq!(event["kind"], "session");
            assert_eq!(event["op"], if linked { "open" } else { "presence" });
            assert_eq!(event["workspace"]["cwd"], if linked { repo.to_str().unwrap() } else { "" });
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

        // Present-but-malformed parentConversationId / rootConversationId fail closed (never degrade to main conversation).
        for bad_parent_or_root in [
            json!({"conversationId": "main-conv", "parentConversationId": null}),
            json!({"conversationId": "main-conv", "parentConversationId": ""}),
            json!({"conversationId": "main-conv", "parentConversationId": "   "}),
            json!({"conversationId": "main-conv", "parentConversationId": 42}),
            json!({"conversationId": "main-conv", "rootConversationId": null}),
            json!({"conversationId": "main-conv", "rootConversationId": ""}),
            json!({"conversationId": "main-conv", "rootConversationId": "   "}),
            json!({"conversationId": "main-conv", "rootConversationId": 42}),
        ] {
            let bytes = serde_json::to_vec(&bad_parent_or_root).unwrap();
            assert!(decode("Stop", &bytes).is_err(), "{bad_parent_or_root}");
        }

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
        assert_eq!(event.get("require_existing"), None);
        assert!(!event.to_string().contains("PRIVATE_PROMPT_SENTINEL"));

        // PostToolUse must ALWAYS set require_existing=true even when lastUserInput is present.
        let post_tool = decode("PostToolUse", &main_conv).unwrap();
        let post_event = build_event("PostToolUse", post_tool, &fixture.directory("support"), crate::now_iso(), ("desktop", None), None);
        assert_eq!(post_event["op"], "progress");
        assert_eq!(post_event["passive"], true);
        assert_eq!(post_event["require_existing"], true);
    }

    #[test]
    fn background_failure_stop_loads_config_and_workspace_once_and_reserves_event_budget() {
        use std::time::Duration;
        let cwd = if cfg!(windows) { r"C:\synthetic\repo" } else { "/synthetic/repo" };
        let bytes = serde_json::to_vec(&json!({
            "conversationId": "bg-fail",
            "terminationReason": "ERROR",
            "cwd": cwd,
        })).unwrap();

        // 1. Early exit when neither delegation nor hook event applies never loads config.
        let non_failure = decode("Stop", br#"{"conversationId":"bg-ok","terminationReason":"NO_TOOL_CALL","fullyIdle":true}"#).unwrap();
        let mut loaded = 0usize;
        publish_parsed(
            "Stop", false, non_failure, &AntigravitySource::BackgroundCli, None, None,
            Instant::now() + Duration::from_millis(340), crate::now_iso(),
            || { loaded += 1; Ok(()) },
            |_, _| panic!("workspace must not resolve on early exit"),
            |_, _, _| panic!("delegation must not fire"),
            |_, _, _| panic!("event must not fire"),
        ).unwrap();
        assert_eq!(loaded, 0);

        // 2. Dual-send (delegation succeeds, refused, or timed out): loads config & resolves workspace
        // exactly ONCE, caps delegation sub-deadline below total deadline, and still sends /event.
        for delegation_result in [
            Ok(()),
            Err(io::Error::from(io::ErrorKind::ConnectionRefused)),
            Err(io::Error::from(io::ErrorKind::TimedOut)),
        ] {
            let payload = decode("Stop", &bytes).unwrap();
            let mut config_loads = 0usize;
            let mut workspace_resolves = 0usize;
            let sequence = std::cell::RefCell::new(Vec::new());
            let total_deadline = Instant::now() + Duration::from_millis(340);
            let mut del_deadline = None;
            let mut ev_deadline = None;
            let mut ev_project = None;
            let mut del_project = None;
            publish_parsed(
                "Stop",
                false,
                payload,
                &AntigravitySource::BackgroundCli,
                Some("codex-desktop"),
                Some("123:1700000000000"),
                total_deadline,
                crate::now_iso(),
                || {
                    config_loads += 1;
                    Ok(())
                },
                |resolved_cwd, _| {
                    workspace_resolves += 1;
                    assert_eq!(resolved_cwd, cwd);
                    Some(crate::project::test_project("proj-once", "repo", cwd))
                },
                |invocation, _, sub_deadline| {
                    sequence.borrow_mut().push("delegation");
                    del_deadline = Some(sub_deadline);
                    del_project = invocation.project.map(str::to_owned);
                    assert!(invocation.finished);
                    delegation_result
                },
                |_, body, event_deadline| {
                    sequence.borrow_mut().push("event");
                    ev_deadline = Some(event_deadline);
                    let parsed: Value = serde_json::from_slice(body).unwrap();
                    ev_project = parsed["project_id"].as_str().map(str::to_owned);
                    assert_eq!(parsed["op"], "fail");
                    assert_eq!(parsed["session"]["surface"], "unknown");
                    Ok(())
                },
            ).unwrap();
            assert_eq!(config_loads, 1);
            assert_eq!(workspace_resolves, 1);
            assert_eq!(*sequence.borrow(), vec!["delegation", "event"]);
            assert_eq!(del_project.as_deref(), Some("proj-once"));
            assert_eq!(ev_project.as_deref(), Some("proj-once"));
            assert!(del_deadline.unwrap() < total_deadline, "delegation must reserve budget for follow-up event");
            assert_eq!(ev_deadline.unwrap(), total_deadline);
        }
    }
}
