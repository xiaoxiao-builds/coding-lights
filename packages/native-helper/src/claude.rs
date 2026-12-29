use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::env;
use std::path::Path;

use crate::hook_runtime::{
    InteractionIdentity, OptionalField, UNLINKED_NAME, base_event_map, bounded_trimmed_utf16,
    canonical_uuid, delegation_hint, interaction_key, interaction_open, interaction_resolve,
    optional_bounded_field,
};
use crate::process::{TerminalIdentity, claude_terminal_identity, orchestrator_agent, terminal_tty};
use crate::project::{Project, resolve_workspace};

const MAX_ID_CHARS: usize = 256;
const MAX_CWD_CHARS: usize = 4096;
const UNLINKED_ID: &str = "claude-code-unlinked";

pub use coding_lights_native_helper::managed_hooks::CLAUDE_EVENTS as EVENTS;

struct Lifecycle {
    kind: &'static str,
    op: &'static str,
    extra: Vec<(&'static str, Value)>,
}

impl Lifecycle {
    fn new(kind: &'static str, op: &'static str) -> Self {
        Self { kind, op, extra: Vec::new() }
    }

    fn with(mut self, field: &'static str, value: Value) -> Self {
        self.extra.push((field, value));
        self
    }
}

pub fn build_event(hook: &str, payload: &Value, support: &Path, fixture: bool, timestamp: &str) -> Option<Value> {
    build_event_with_orchestrator(hook, payload, support, timestamp, || if fixture { None } else { orchestrator_agent("claude-code") })
}

fn build_event_with_orchestrator(
    hook: &str, payload: &Value, support: &Path, timestamp: &str,
    orchestrator: impl FnOnce() -> Option<&'static str>,
) -> Option<Value> {
    let fields = payload.as_object()?;
    if fields.contains_key("cursor_version") || !matches_hook(hook, fields) {
        return None;
    }

    let task_id = resolve_task_id(hook, fields, || env::var("CLAUDE_SESSION_ID").ok())?;
    let project = resolve_project_with(fields, || env::var("CLAUDE_PROJECT_DIR").ok(), |cwd| {
        resolve_workspace(cwd, support)
    }).unwrap_or_else(|| Project {
        project_id: UNLINKED_ID.to_owned(),
        project_name: UNLINKED_NAME.to_owned(),
        project_path: String::new(),
        canonical_path: String::new(),
        explicit_project_id: false,
    });
    let lifecycle = lifecycle(hook, fields, &task_id, &project)?;
    let mut event = base_event_map(
        lifecycle.kind,
        lifecycle.op,
        "claude-code",
        &task_id,
        timestamp,
        Some(&project),
        UNLINKED_ID,
    );
    if lifecycle.kind == "workspace"
        && let Some(workspace) = event.get_mut("workspace").and_then(Value::as_object_mut)
    {
        workspace.insert("project_id".into(), json!(project.project_id));
    }
    for (key, value) in lifecycle.extra {
        event.insert(key.into(), value);
    }
    let delegated_orchestrator = orchestrator();
    let session = session_hint(delegated_orchestrator.is_some())?;
    let unknown_surface = session.get("surface").and_then(Value::as_str) == Some("unknown");
    event.insert("session".into(), Value::Object(session));
    if let Some(orchestrator) = delegated_orchestrator {
        if unknown_surface && !headless_delegated_lifecycle(lifecycle.kind, lifecycle.op) {
            return None;
        }
        if lifecycle.kind != "workspace" {
            event.insert("delegation".into(), delegation_hint(orchestrator));
        }
    }
    Some(Value::Object(event))
}

// Process reconciliation supplies delegated presence. Only a failure or its cleanup needs a Hook.
fn headless_delegated_lifecycle(kind: &str, op: &str) -> bool {
    (kind == "turn" && op == "fail") || (kind == "session" && op == "end")
}

fn bounded(value: &str, limit: usize) -> Option<&str> {
    bounded_trimmed_utf16(value, limit)
}

fn text<'a>(fields: &'a Map<String, Value>, key: &str, limit: usize) -> Option<&'a str> {
    bounded(fields.get(key)?.as_str()?, limit)
}

fn matches_hook(hook: &str, fields: &Map<String, Value>) -> bool {
    let requires_event_name = matches!(
        hook,
        "SessionStart" | "CwdChanged" | "PreToolUse" | "SubagentStart" | "SubagentStop" | "TeammateIdle"
    );
    match fields.get("hook_event_name") {
        // Three-state fail-closed: an explicitly present `hook_event_name` must validly match `hook`;
        // blank/whitespace/null/non-string values never degrade to absent.
        Some(Value::String(name)) => bounded(name, 64) == Some(hook),
        None => !requires_event_name,
        _ => false,
    }
}

fn resolve_task_id(
    hook: &str,
    fields: &Map<String, Value>,
    host_session: impl FnOnce() -> Option<String>,
) -> Option<String> {
    match optional_bounded_field(fields, "session_id", MAX_ID_CHARS) {
        OptionalField::Valid(session_id) => return Some(session_id.to_owned()),
        // Fail closed when `session_id` is explicitly present but malformed/null/empty/overlong;
        // never degrade to `task_id`, `tool_use_id`, environment variables, or `"unknown"`.
        OptionalField::Invalid => return None,
        OptionalField::Missing => {}
    }
    if matches!(hook, "SessionStart" | "SessionEnd" | "CwdChanged" | "SubagentStart" | "SubagentStop" | "TeammateIdle") {
        return None;
    }
    for field in ["task_id", "tool_use_id"] {
        match optional_bounded_field(fields, field, MAX_ID_CHARS) {
            OptionalField::Valid(id) => return Some(id.to_owned()),
            OptionalField::Invalid => return None,
            OptionalField::Missing => {}
        }
    }
    if let Some(env_session) = host_session() {
        return bounded(&env_session, MAX_ID_CHARS).map(str::to_owned);
    }
    Some("unknown".to_owned())
}

fn resolve_project_with(
    fields: &Map<String, Value>,
    project_dir: impl FnOnce() -> Option<String>,
    resolver: impl FnOnce(&str) -> Option<Project>,
) -> Option<Project> {
    for key in ["new_cwd", "cwd"] {
        if let Some(value) = fields.get(key) {
            if value.is_null() || value.as_str().is_some_and(|cwd| cwd.trim().is_empty()) {
                continue;
            }
            // A present current directory is authoritative, even if it cannot be resolved.
            return resolver(bounded(value.as_str()?, MAX_CWD_CHARS)?);
        }
    }
    let dir = project_dir()?;
    resolver(bounded(&dir, MAX_CWD_CHARS)?)
}

fn optional_text<'a>(fields: &'a Map<String, Value>, key: &str, limit: usize) -> Result<Option<&'a str>, ()> {
    match optional_bounded_field(fields, key, limit) {
        OptionalField::Missing => Ok(None),
        OptionalField::Valid(value) => Ok(Some(value)),
        OptionalField::Invalid => Err(()),
    }
}

fn resolve_scope(fields: &Map<String, Value>) -> Result<Option<String>, ()> {
    optional_text(fields, "agent_id", 128).map(|opt| opt.map(|id| interaction_key("claude:scope", id)))
}

fn lifecycle(hook: &str, fields: &Map<String, Value>, task_id: &str, project: &Project) -> Option<Lifecycle> {
    // Fail closed when a present subagent `agent_id` is malformed so it can never degrade into parent scope.
    let scope = resolve_scope(fields).ok()?;
    let scope_ref = scope.as_deref();
    // Parent-only lifecycle events (outside explicit subagent/tool/interaction hooks) must never silently discard `agent_id`.
    if scope_ref.is_some()
        && matches!(hook, "SessionStart" | "SessionEnd" | "CwdChanged" | "UserPromptSubmit" | "Stop" | "StopFailure")
    {
        return None;
    }
    let event = match hook {
        "SessionStart" => {
            let source = text(fields, "source", 16)?.to_ascii_lowercase();
            match source.as_str() {
                "compact" => Lifecycle::new("session", "refresh").with("mode", json!("compact")),
                "startup" | "resume" | "clear" => Lifecycle::new("session", "open").with("mode", json!(source)),
                _ => return None,
            }
        }
        "SessionEnd" => Lifecycle::new("session", "end"),
        "CwdChanged" => {
            text(fields, "new_cwd", MAX_CWD_CHARS)?;
            let op = if project.project_id == UNLINKED_ID { "unlink" } else { "assign" };
            Lifecycle::new("workspace", op)
        }
        "Notification" if task_id != "unknown" => {
            // Fail closed if optional call/tool identity fields are explicitly present yet malformed.
            let _ = optional_text(fields, "tool_name", 128).ok()?;
            let _ = tool_interaction_key(fields, None).ok()?;
            let notification = text(fields, "notification_type", 32)?.to_ascii_lowercase();
            match notification.as_str() {
                "permission_prompt" => open_attention("approval", None, scope_ref),
                "elicitation_dialog" => open_attention("input", None, scope_ref),
                _ => return None,
            }
        }
        "PermissionRequest" if task_id != "unknown" => {
            let tool = optional_text(fields, "tool_name", 128).ok()?;
            let identity = tool_interaction_key(fields, tool).ok()?;
            open_attention("approval", identity.as_ref(), scope_ref)
        }
        "PermissionDenied" if task_id != "unknown" => {
            let tool = optional_text(fields, "tool_name", 128).ok()?;
            let identity = tool_interaction_key(fields, tool).ok()?;
            Lifecycle::new("turn", "progress")
                .with("require_existing", json!(true))
                .with("interaction", interaction_resolve(Some("approval"), identity.as_ref(), scope_ref))
        }
        "PreToolUse" if task_id != "unknown" => match text(fields, "tool_name", 32)? {
            "AskUserQuestion" => {
                let identity = tool_interaction_key(fields, Some("AskUserQuestion")).ok()?;
                open_attention("input", identity.as_ref(), scope_ref)
            }
            "ExitPlanMode" => {
                let identity = tool_interaction_key(fields, Some("ExitPlanMode")).ok()?;
                open_attention("approval", identity.as_ref(), scope_ref)
            }
            _ => return None,
        },
        "Elicitation" if task_id != "unknown" => {
            let identity = elicitation_key(fields).ok()?;
            open_attention("input", identity.as_ref(), scope_ref)
        }
        "ElicitationResult" if task_id != "unknown" => {
            let identity = elicitation_key(fields).ok()?;
            Lifecycle::new("turn", "progress")
                .with("require_existing", json!(true))
                .with("interaction", interaction_resolve(Some("input"), identity.as_ref(), scope_ref))
        }
        "UserPromptSubmit" => Lifecycle::new("turn", "begin"),
        "PostToolUse" | "PostToolUseFailure" => {
            let base = Lifecycle::new("turn", "progress").with("require_existing", json!(true));
            let tool = optional_text(fields, "tool_name", 128).ok()?;
            let identity = tool_interaction_key(fields, tool).ok()?;
            match (tool, identity) {
                (Some("AskUserQuestion"), Some(identity)) => base.with(
                    "interaction",
                    interaction_resolve(Some("input"), Some(&identity), scope_ref),
                ),
                (_, Some(identity)) => base.with(
                    "interaction",
                    interaction_resolve(Some("approval"), Some(&identity), scope_ref),
                ),
                _ => base,
            }
        }
        "SubagentStart" | "SubagentStop" | "TeammateIdle" => autonomous_event(hook, fields, task_id)?,
        "Stop" => match autonomous_work(fields)? {
            AutonomousWork::Active => Lifecycle::new("turn", "reply")
                .with("background", json!({ "still_running": true })),
            AutonomousWork::Teammates(count) => Lifecycle::new("turn", "reply")
                .with("background", json!({ "idle_teammates": count })),
        },
        "StopFailure" => {
            let failure = if fields.get("error").and_then(Value::as_str) == Some("rate_limit") {
                "rate_limit"
            } else {
                "failed"
            };
            Lifecycle::new("turn", "fail").with("failure", json!(failure))
        }
        _ => return None,
    };
    Some(event)
}

fn open_attention(kind: &'static str, identity: Option<&InteractionIdentity>, scope: Option<&str>) -> Lifecycle {
    Lifecycle::new("turn", "attention")
        .with("attention", json!(kind))
        .with("interaction", interaction_open(kind, identity, true, false, scope))
}

fn tool_interaction_key(fields: &Map<String, Value>, tool_name: Option<&str>) -> Result<Option<InteractionIdentity>, ()> {
    let tool_use_id = optional_text(fields, "tool_use_id", MAX_ID_CHARS)?;
    let call_id = optional_text(fields, "call_id", MAX_ID_CHARS)?;
    if let (Some(tu), Some(cid)) = (tool_use_id, call_id)
        && tu != cid
    {
        return Err(());
    }
    let unique = tool_use_id.or(call_id);
    Ok(InteractionIdentity::from_ids(unique, "claude:call", tool_name, "claude:tool"))
}

fn elicitation_key(fields: &Map<String, Value>) -> Result<Option<InteractionIdentity>, ()> {
    let elicitation_id = optional_text(fields, "elicitation_id", MAX_ID_CHARS)?;
    let server = optional_text(fields, "mcp_server_name", 128)?;
    Ok(InteractionIdentity::from_ids(
        elicitation_id,
        "claude:elicitation",
        server,
        "claude:elicitation_server",
    ))
}

fn autonomous_event(hook: &str, fields: &Map<String, Value>, session_id: &str) -> Option<Lifecycle> {
    let (kind, field, active, ended) = match hook {
        "SubagentStart" => ("subagent", "agent_id", true, false),
        "SubagentStop" => ("subagent", "agent_id", false, true),
        "TeammateIdle" => ("teammate", "teammate_name", false, false),
        _ => return None,
    };
    let identity = text(fields, field, 128)?;
    let mut hash = Sha256::new();
    hash.update(b"coding-lights/claude-autonomous/v1\0");
    hash.update(session_id.as_bytes());
    hash.update(b"\0");
    hash.update(kind.as_bytes());
    hash.update(b"\0");
    hash.update(identity.as_bytes());
    let id = format!("{:x}", hash.finalize());

    Some(Lifecycle::new("turn", "background").with("background", json!({
        "activity_id": id,
        "activity_kind": kind,
        "active": active,
        "ended": ended,
    })))
}

enum AutonomousWork {
    Active,
    Teammates(usize),
}

fn autonomous_text(value: &Value, limit: usize) -> Option<&str> {
    let text = value.as_str()?;
    bounded(text, limit)?;
    // Preserve the raw length limit and the exact lifecycle enum spelling.
    (text.chars().count() <= limit).then_some(text)
}

fn autonomous_work(fields: &Map<String, Value>) -> Option<AutonomousWork> {
    let crons = fields.get("session_crons")?.as_array()?;
    let background = fields.get("background_tasks")?.as_array()?;
    if crons.len() > 50 || background.len() > 256 {
        return None;
    }
    for cron in crons {
        autonomous_text(cron.get("id")?, 128)?;
        autonomous_text(cron.get("schedule")?, 128)?;
        cron.get("recurring")?.as_bool()?;
    }
    let mut active = !crons.is_empty();
    let mut teammates = 0;
    for task in background {
        autonomous_text(task.get("id")?, 128)?;
        let task_type = match task.get("type") {
            None | Some(Value::Null) => None,
            Some(value) => Some(autonomous_text(value, 128)?),
        };
        match autonomous_text(task.get("status")?, 64)?.to_ascii_lowercase().as_str() {
            "running" | "pending" | "in_progress" => {
                if matches!(task_type, Some("teammate" | "in_process_teammate")) {
                    teammates += 1;
                } else {
                    active = true;
                }
            }
            "cancelled" | "canceled" | "completed" | "done" | "failed" | "stopped" => {}
            _ => return None,
        }
    }
    Some(if active { AutonomousWork::Active } else { AutonomousWork::Teammates(teammates) })
}

fn session_hint(delegated: bool) -> Option<Map<String, Value>> {
    let entrypoint = env::var("CLAUDE_CODE_ENTRYPOINT").unwrap_or_default();
    let entrypoint = bounded(&entrypoint, 128).unwrap_or_default().to_ascii_lowercase();
    let remote = env::var("CLAUDE_CODE_REMOTE")
        .ok()
        .is_some_and(|remote| remote.trim().eq_ignore_ascii_case("true"));
    let interactive = !delegated && !remote && !noninteractive_entrypoint(&entrypoint);
    let tty = interactive.then(terminal_tty).flatten();
    let ancestor = interactive.then(claude_terminal_identity).flatten();
    let desktop_id = if !delegated && !remote && cfg!(target_os = "macos") && desktop_entrypoint(&entrypoint)
        && tty.is_none() && ancestor.is_none()
    {
        env::var("CLAUDE_CODE_HOST_SESSION_ID").ok()
    } else {
        None
    };
    surface_fields(&entrypoint, remote || delegated, desktop_id.as_deref(), tty.as_deref(), ancestor)
}

fn desktop_entrypoint(entrypoint: &str) -> bool {
    matches!(entrypoint, "claude-desktop" | "claude-desktop-3p" | "local-agent" | "remote_cowork" | "remote_desktop")
}

fn noninteractive_entrypoint(entrypoint: &str) -> bool {
    entrypoint.contains("sdk") || matches!(entrypoint,
        "claude-code-github-action" | "claude-in-slack" | "claude-in-teams" | "claude_in_slack" | "remote_mobile" | "remote_trigger")
}

fn surface_fields(
    entrypoint: &str,
    remote: bool,
    desktop_id: Option<&str>,
    independent_tty: Option<&str>,
    ancestor: Option<TerminalIdentity>,
) -> Option<Map<String, Value>> {
    let mut fields = Map::new();
    let tty = independent_tty.or_else(|| ancestor.as_ref().map(|identity| identity.tty.as_str()));
    let surface = if let Some(tty) = tty.filter(|_| !remote && !noninteractive_entrypoint(entrypoint)) {
        fields.insert("terminal_tty".into(), json!(tty));
        // A conflicting independent TTY can still describe the host but cannot bind
        // this Hook to a different terminal's process.
        if let Some(identity) = ancestor.as_ref().filter(|identity| identity.tty == tty) {
            let start = format!("claude-process-start-v1:{}", identity.started_at_ms);
            let start_hash = format!("{:x}", Sha256::digest(start.as_bytes()));
            let process_id = format!("claude-cli-process-{}-{}", identity.pid, &start_hash[..32]);
            fields.insert("process_id".into(), json!(process_id));
        }
        "terminal"
    } else if !remote && desktop_entrypoint(entrypoint) {
        if let Some(id) = desktop_id {
            // Three-state fail-closed: an explicitly present desktop session env var that is
            // malformed or empty must never degrade to a hostless desktop identity.
            if !valid_desktop_id(id) {
                return None;
            }
            fields.insert("host_session_id".into(), json!(id));
        }
        "desktop"
    } else {
        "unknown"
    };
    fields.insert("surface".into(), json!(surface));
    Some(fields)
}

fn valid_desktop_id(value: &str) -> bool {
    value.strip_prefix("local_").is_some_and(canonical_uuid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headless_delegated_hooks_only_report_failures_and_cleanup() {
        for (kind, op) in [("session", "open"), ("turn", "begin"), ("turn", "attention"), ("turn", "reply"), ("turn", "progress")] {
            assert!(!headless_delegated_lifecycle(kind, op));
        }
        for (kind, op) in [("turn", "fail"), ("session", "end")] {
            assert!(headless_delegated_lifecycle(kind, op));
        }
    }

    #[test]
    fn lifecycle_events_emit_six_primitive_kinds_and_ops() {
        let linked = crate::project::test_project("project-1", "demo", "/synthetic/next");
        let cases = [
            ("SessionStart", json!({"source":"startup"}), "session", "open"),
            ("CwdChanged", json!({"new_cwd":"/synthetic/next"}), "workspace", "assign"),
            ("Notification", json!({"notification_type":"elicitation_dialog"}), "turn", "attention"),
            ("PermissionRequest", json!({"tool_name":"Bash"}), "turn", "attention"),
            ("PermissionDenied", json!({"tool_name":"Bash"}), "turn", "progress"),
            ("PreToolUse", json!({"tool_name":"ExitPlanMode","tool_use_id":"call-plan"}), "turn", "attention"),
            ("Elicitation", json!({"elicitation_id":"el-1"}), "turn", "attention"),
            ("ElicitationResult", json!({"elicitation_id":"el-1"}), "turn", "progress"),
            ("UserPromptSubmit", json!({}), "turn", "begin"),
            ("PostToolUse", json!({"tool_name":"Read"}), "turn", "progress"),
            ("PostToolUseFailure", json!({"tool_name":"Bash"}), "turn", "progress"),
            ("SubagentStart", json!({"agent_id":"agent-1"}), "turn", "background"),
            ("SubagentStop", json!({"agent_id":"agent-1"}), "turn", "background"),
            ("TeammateIdle", json!({"teammate_name":"agent-1"}), "turn", "background"),
            ("Stop", json!({"session_crons":[],"background_tasks":[]}), "turn", "reply"),
            ("StopFailure", json!({"error":"rate_limit"}), "turn", "fail"),
            ("SessionEnd", json!({}), "session", "end"),
        ];
        assert!(cases.iter().map(|(hook, _, _, _)| *hook).eq(EVENTS.iter().copied()));
        for (hook, payload, kind, op) in cases {
            let event = lifecycle(hook, payload.as_object().unwrap(), "team-session", &linked).unwrap();
            assert_eq!((event.kind, event.op), (kind, op), "{hook}");
        }
        let compact = lifecycle("SessionStart", json!({"source":"compact"}).as_object().unwrap(), "team-session", &linked).unwrap();
        assert_eq!((compact.kind, compact.op), ("session", "refresh"));
        let unlinked = crate::project::test_project(UNLINKED_ID, UNLINKED_NAME, "");
        let unlink_cwd = lifecycle("CwdChanged", json!({"new_cwd":"/"}).as_object().unwrap(), "team-session", &unlinked).unwrap();
        assert_eq!((unlink_cwd.kind, unlink_cwd.op), ("workspace", "unlink"));

        // ExitPlanMode classifies as approval; AskUserQuestion classifies as input; keys match PostToolUse/PostToolUseFailure.
        let exit_plan = lifecycle("PreToolUse", json!({"tool_name":"ExitPlanMode","tool_use_id":"c-plan"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(exit_plan.extra.contains(&("attention", json!("approval"))));
        let exit_plan_done = lifecycle("PostToolUseFailure", json!({"tool_name":"ExitPlanMode","tool_use_id":"c-plan"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert_eq!((exit_plan_done.kind, exit_plan_done.op), ("turn", "progress"));
        assert!(exit_plan_done.extra.contains(&("interaction", json!({
            "op": "resolve", "kind": "approval",
            "key": interaction_key("claude:call", "c-plan"),
            "fallback_key": interaction_key("claude:tool", "ExitPlanMode"),
        }))));
        let exit_plan_denied = lifecycle("PermissionDenied", json!({"tool_name":"ExitPlanMode","tool_use_id":"c-plan"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(exit_plan_denied.extra.contains(&("interaction", json!({
            "op": "resolve", "kind": "approval",
            "key": interaction_key("claude:call", "c-plan"),
            "fallback_key": interaction_key("claude:tool", "ExitPlanMode"),
        }))));
        let exit_plan_perm = lifecycle("PermissionRequest", json!({"tool_name":"ExitPlanMode","tool_use_id":"c-plan"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(exit_plan_perm.extra.contains(&("interaction", json!({
            "op": "open", "kind": "approval", "blocking": true,
            "key": interaction_key("claude:call", "c-plan"),
            "fallback_key": interaction_key("claude:tool", "ExitPlanMode"),
        }))));
        let elicitation = lifecycle("Elicitation", json!({"elicitation_id":"el-9"}).as_object().unwrap(), "s1", &linked).unwrap();
        let elicitation_done = lifecycle("ElicitationResult", json!({"elicitation_id":"el-9"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(elicitation.extra.contains(&("interaction", json!({
            "op": "open", "kind": "input", "blocking": true, "key": interaction_key("claude:elicitation", "el-9"),
        }))));
        assert!(elicitation_done.extra.contains(&("interaction", json!({
            "op": "resolve", "kind": "input", "key": interaction_key("claude:elicitation", "el-9"),
        }))));
    }

    #[test]
    fn private_messages_and_cross_host_lifecycle_are_never_published() {
        let fixture = crate::project::tests::Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let private = "SYNTHETIC_PRIVATE_SENTINEL";
        let mut payload = json!({
            "hook_event_name":"PostToolUse", "session_id":"synthetic-session",
            "tool_name":private, "tool_input":private, "transcript_path":private, "prompt":private,
            "cwd":"/",
        });
        let ts = "2026-12-25T10:00:00.123456789Z";
        let event = build_event_with_orchestrator("PostToolUse", &payload, &support, ts, || None).unwrap();
        assert_eq!(event["kind"], "turn");
        assert_eq!(event["op"], "progress");
        assert_eq!(event["via"], "hook");
        assert_eq!(event["timestamp"], ts);
        assert_eq!(event["workspace"]["cwd"], "");
        assert_eq!(event["project_id"], UNLINKED_ID);
        assert!(!event.to_string().contains(private));
        assert!(build_event("UserPromptSubmit", &payload, &support, true, ts).is_none());

        payload["cursor_version"] = Value::Null;
        assert!(build_event("PostToolUse", &payload, &support, true, ts).is_none());

        let denied = json!({"hook_event_name":"PreToolUse","session_id":"synthetic-session","tool_name":"Read"});
        assert!(build_event("PreToolUse", &denied, &support, true, ts).is_none());
        let untrusted_end = json!({"hook_event_name":"SessionEnd","task_id":"synthetic-task","tool_use_id":"synthetic-tool"});
        assert!(build_event("SessionEnd", &untrusted_end, &support, true, ts).is_none());
    }

    #[test]
    fn claude_resolves_non_code_workspaces_and_never_falls_back_past_authoritative_cwd() {
        let fixture = crate::project::tests::Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let novel = fixture.directory("writing/my-novel");
        let other = fixture.directory("writing/other");

        // Plain non-code folder without `.git` or search roots resolves cleanly.
        let event = build_event_with_orchestrator(
            "UserPromptSubmit",
            &json!({"hook_event_name":"UserPromptSubmit","session_id":"s1","cwd":novel}),
            &support,
            "2026-12-25T10:00:00.000000001Z",
            || None,
        ).unwrap();
        assert_eq!(event["workspace"]["project_name"], "my-novel");
        assert_eq!(event["workspace"]["cwd"], novel.to_str().unwrap());
        assert!(event["project_id"].as_str().unwrap().starts_with("project-"));

        // `new_cwd` > `cwd` > `CLAUDE_PROJECT_DIR`, and forbidden explicit `new_cwd` never falls back.
        let from_new = resolve_project_with(
            json!({"new_cwd": other, "cwd": novel}).as_object().unwrap(),
            || Some(novel.to_str().unwrap().to_owned()),
            |cwd| resolve_workspace(cwd, &support),
        ).unwrap();
        assert_eq!(from_new.project_path, other.to_str().unwrap());

        let forbidden_new = resolve_project_with(
            json!({"new_cwd": "/", "cwd": novel}).as_object().unwrap(),
            || Some(novel.to_str().unwrap().to_owned()),
            |cwd| resolve_workspace(cwd, &support),
        );
        assert!(forbidden_new.is_none());

        let from_env = resolve_project_with(
            json!({"cwd": "   "}).as_object().unwrap(),
            || Some(novel.to_str().unwrap().to_owned()),
            |cwd| resolve_workspace(cwd, &support),
        ).unwrap();
        assert_eq!(from_env.project_path, novel.to_str().unwrap());

        // Missing all structured directory signals stays unlinked without borrowing process `current_dir`.
        let missing = resolve_project_with(
            &Map::new(),
            || None,
            |cwd| resolve_workspace(cwd, &support),
        );
        assert!(missing.is_none());
    }

    #[test]
    fn completion_requires_bounded_current_autonomous_metadata() {
        let linked = crate::project::test_project("project-1", "demo", "/synthetic/next");
        let malformed = json!({"session_crons":[],"background_tasks":[{"id":"1","status":"novel"}]});
        assert!(lifecycle("Stop", malformed.as_object().unwrap(), "session", &linked).is_none());
        assert!(lifecycle("Stop", &Map::new(), "session", &linked).is_none());
        let cron = json!({"session_crons":[{"id":"1","schedule":"* * * * *","recurring":true}],"background_tasks":[]});
        let continues = lifecycle("Stop", cron.as_object().unwrap(), "session", &linked).unwrap();
        assert_eq!((continues.kind, continues.op), ("turn", "reply"));
        assert_eq!(continues.extra, vec![("background", json!({"still_running": true}))]);
        let teammate = json!({"session_crons":[],"background_tasks":[{"id":"1","type":"teammate","status":"running"}]});
        let teammates = lifecycle("Stop", teammate.as_object().unwrap(), "session", &linked).unwrap();
        assert_eq!((teammates.kind, teammates.op), ("turn", "reply"));
        assert_eq!(teammates.extra, vec![("background", json!({"idle_teammates": 1}))]);
    }

    #[test]
    fn subagent_tokens_match_the_legacy_hash_and_do_not_expose_raw_identity() {
        let linked = crate::project::test_project("project-1", "demo", "/synthetic/next");
        let payload = json!({"agent_id":"agent-1"});
        for (hook, active, ended) in [("SubagentStart", true, false), ("SubagentStop", false, true)] {
            let event = lifecycle(hook, payload.as_object().unwrap(), "team-session", &linked).unwrap();
            assert_eq!(event.extra, vec![("background", json!({
                "activity_id": "9574b2bfe947db18187bb34fd799fc7e74e3ceb6f315d74f35b87824122cc761",
                "activity_kind": "subagent",
                "active": active,
                "ended": ended,
            }))]);
        }
    }

    #[test]
    fn independent_tty_preserves_terminal_surface_without_borrowing_an_ancestor() {
        let ancestor = || TerminalIdentity {
            pid: 4000,
            tty: "ttys007".into(),
            started_at_ms: 1793511000000,
        };
        let terminal = surface_fields("", false, None, Some("ttys009"), None).unwrap();
        assert_eq!(terminal["surface"], "terminal");
        assert_eq!(terminal["terminal_tty"], "ttys009");
        assert!(!terminal.contains_key("process_id"));

        let conflicting = surface_fields("", false, None, Some("ttys009"), Some(ancestor())).unwrap();
        assert_eq!(conflicting, terminal);

        for fallback in [None, Some("ttys007")] {
            let fields = surface_fields("", false, None, fallback, Some(ancestor())).unwrap();
            assert_eq!(fields["surface"], "terminal");
            assert_eq!(fields["terminal_tty"], "ttys007");
            assert_eq!(fields["process_id"], "claude-cli-process-4000-92d9479f189649915fcc0eaf8b162714");
        }
    }

    #[test]
    fn desktop_and_remote_identity_keep_the_baseline_surface_rules() {
        let desktop_id = "local_00000001-0000-4000-8000-000000000099";

        let desktop = surface_fields("claude-desktop", false, Some(desktop_id), None, None).unwrap();
        assert_eq!(desktop["surface"], "desktop");
        assert_eq!(desktop["host_session_id"], desktop_id);
        assert!(!desktop.contains_key("terminal_tty"));

        let hostless_desktop = surface_fields("claude-desktop", false, None, None, None).unwrap();
        assert_eq!(hostless_desktop["surface"], "desktop");
        assert!(!hostless_desktop.contains_key("host_session_id"));

        // Present-but-invalid desktop host session IDs fail closed instead of degrading to hostless desktop.
        for bad_desktop_id in ["", "   ", "not-a-uuid", "local_not-a-uuid", "00000001-0000-4000-8000-000000000099"] {
            assert!(
                surface_fields("claude-desktop", false, Some(bad_desktop_id), None, None).is_none(),
                "invalid desktop id {bad_desktop_id:?} must fail closed"
            );
        }

        let terminal = surface_fields("claude-desktop", false, Some(desktop_id), Some("ttys007"), None).unwrap();
        assert_eq!(terminal["surface"], "terminal");
        assert!(!terminal.contains_key("host_session_id"));

        let remote = surface_fields("claude-desktop", true, Some(desktop_id), Some("ttys007"), None).unwrap();
        let sdk = surface_fields("sdk", false, Some(desktop_id), Some("ttys007"), None).unwrap();
        let hidden = surface_fields("claude-in-slack", false, None, Some("ttys007"), None).unwrap();
        for unsupported in [remote, sdk, hidden] {
            assert_eq!(unsupported["surface"], "unknown");
            assert_eq!(unsupported.len(), 1);
        }
    }

    #[test]
    fn legacy_unknown_fallback_is_limited_to_events_without_mandatory_session_ids() {
        let linked = crate::project::test_project("project-1", "demo", "/synthetic/next");
        let long = "a".repeat(MAX_ID_CHARS + 1);
        let empty = json!({});
        let empty_fields = empty.as_object().unwrap();
        for hook in ["SessionStart", "SessionEnd", "CwdChanged", "SubagentStart", "SubagentStop", "TeammateIdle"] {
            assert_eq!(resolve_task_id(hook, empty_fields, || Some("not-current".into())), None);
        }
        for hook in ["Notification", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure"] {
            assert_eq!(resolve_task_id(hook, empty_fields, || None).as_deref(), Some("unknown"));
        }
        // Present-but-invalid `session_id` fails closed across ALL hooks (never falls back to task_id/tool_use_id/env/unknown).
        for bad_session in [
            json!({"session_id": long, "task_id": "t1", "tool_use_id": "c1"}),
            json!({"session_id": null, "task_id": "t1"}),
            json!({"session_id": "", "tool_use_id": "c1"}),
            json!({"session_id": "   ", "task_id": "t1"}),
            json!({"session_id": "bad\nid", "task_id": "t1"}),
            json!({"session_id": 42, "task_id": "t1"}),
        ] {
            let bad_fields = bad_session.as_object().unwrap();
            for hook in ["SessionStart", "SessionEnd", "PermissionDenied", "PostToolUse", "UserPromptSubmit", "Stop"] {
                assert_eq!(resolve_task_id(hook, bad_fields, || Some("host-value".into())), None, "{hook} {bad_session}");
            }
        }
        // Present-but-invalid fallback `task_id` / `tool_use_id` also fails closed when `session_id` is absent.
        assert_eq!(
            resolve_task_id("PermissionDenied", json!({"task_id": null, "tool_use_id": "c1"}).as_object().unwrap(), || Some("host".into())),
            None
        );
        assert_eq!(
            resolve_task_id("PermissionDenied", json!({"tool_use_id": ""}).as_object().unwrap(), || Some("host".into())),
            None
        );

        let fallback = json!({"task_id":"task-value","tool_use_id":"tool-value"});
        assert_eq!(
            resolve_task_id("UserPromptSubmit", fallback.as_object().unwrap(), || Some("host-value".into())).as_deref(),
            Some("task-value")
        );
        let session = json!({"session_id":"session-value","task_id":"task-value"});
        assert_eq!(
            resolve_task_id("UserPromptSubmit", session.as_object().unwrap(), || Some("host-value".into())).as_deref(),
            Some("session-value")
        );
        assert_eq!(
            resolve_task_id("UserPromptSubmit", &Map::new(), || Some("host-value".into())).as_deref(),
            Some("host-value")
        );
        for hook in ["PermissionRequest", "PreToolUse", "Notification"] {
            let payload = json!({"tool_name":"ExitPlanMode","notification_type":"permission_prompt"});
            assert!(lifecycle(hook, payload.as_object().unwrap(), "unknown", &linked).is_none());
        }

        // PostToolUse/PostToolUseFailure require an existing session, prefer unique tool_use_id/call_id,
        // and fall back to reusable tool-class keys only when unique call identity is absent.
        let main_perm = lifecycle("PermissionRequest", json!({"tool_name":"Bash"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(main_perm.extra.contains(&("interaction", json!({
            "op": "open", "kind": "approval", "blocking": true,
            "key": interaction_key("claude:tool", "Bash"), "reusable": true,
        }))));
        let main_perm_unique = lifecycle("PermissionRequest", json!({"tool_name":"Bash","tool_use_id":"tu-1"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(main_perm_unique.extra.contains(&("interaction", json!({
            "op": "open", "kind": "approval", "blocking": true,
            "key": interaction_key("claude:call", "tu-1"),
            "fallback_key": interaction_key("claude:tool", "Bash"),
        }))));
        let main_post = lifecycle("PostToolUse", json!({"tool_name":"Bash"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(main_post.extra.contains(&("require_existing", json!(true))));
        assert!(main_post.extra.contains(&("interaction", json!({
            "op": "resolve", "kind": "approval",
            "key": interaction_key("claude:tool", "Bash"), "reusable": true,
        }))));

        // Subagent hooks carry an orthogonal interaction scope so open/upgrade/resolve never cross into parent approvals.
        let sub_perm = lifecycle("PermissionRequest", json!({"tool_name":"Bash","agent_id":"sub-1"}).as_object().unwrap(), "s1", &linked).unwrap();
        let expected_scope = interaction_key("claude:scope", "sub-1");
        let expected_bash = interaction_key("claude:tool", "Bash");
        assert!(sub_perm.extra.contains(&("interaction", json!({
            "op": "open", "kind": "approval", "blocking": true,
            "key": expected_bash, "reusable": true, "scope": expected_scope,
        }))));
        let sub_post = lifecycle("PostToolUse", json!({"tool_name":"Bash","agent_id":"sub-1"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(sub_post.extra.contains(&("require_existing", json!(true))));
        assert!(sub_post.extra.contains(&("interaction", json!({
            "op": "resolve", "kind": "approval", "key": expected_bash, "reusable": true, "scope": expected_scope,
        }))));
        let sub_denied_keyless = lifecycle("PermissionDenied", json!({"agent_id":"sub-1"}).as_object().unwrap(), "s1", &linked).unwrap();
        assert!(sub_denied_keyless.extra.contains(&("interaction", json!({
            "op": "resolve", "kind": "approval", "scope": expected_scope,
        }))));
        // Overlong, empty, null, whitespace-only, or non-string agent_id must fail closed and never degrade into parent scope.
        let bad_agent_id = "x".repeat(129);
        let spaces_agent_id = " ".repeat(129);
        assert!(lifecycle("PermissionDenied", json!({"agent_id": bad_agent_id}).as_object().unwrap(), "s1", &linked).is_none());
        assert!(lifecycle("PermissionDenied", json!({"agent_id": spaces_agent_id}).as_object().unwrap(), "s1", &linked).is_none());
        assert!(lifecycle("PermissionDenied", json!({"agent_id": ""}).as_object().unwrap(), "s1", &linked).is_none());
        assert!(lifecycle("PermissionDenied", json!({"agent_id": null}).as_object().unwrap(), "s1", &linked).is_none());
        assert!(lifecycle("PermissionDenied", json!({"agent_id": "   "}).as_object().unwrap(), "s1", &linked).is_none());
        assert!(lifecycle("PermissionDenied", json!({"agent_id": 42}).as_object().unwrap(), "s1", &linked).is_none());

        // Malformed tool_use_id / call_id / tool_name / elicitation_id fail closed and NEVER degrade into tool-class or keyless resolve.
        let long_call = "c".repeat(MAX_ID_CHARS + 1);
        for (hook, bad_payload) in [
            ("PermissionDenied", json!({"tool_name": "Bash", "tool_use_id": long_call})),
            ("PermissionDenied", json!({"tool_use_id": ""})),
            ("PermissionDenied", json!({"tool_use_id": null})),
            ("PermissionDenied", json!({"call_id": "bad\nid"})),
            ("PermissionDenied", json!({"tool_name": "x".repeat(129)})),
            ("PostToolUse", json!({"tool_name": "Bash", "tool_use_id": long_call})),
            ("PermissionRequest", json!({"tool_name": "Bash", "tool_use_id": "   "})),
            ("PermissionRequest", json!({"tool_name": "Bash", "tool_use_id": "tu-1", "call_id": "call-2"})),
            ("PostToolUse", json!({"tool_name": "Bash", "tool_use_id": "tu-1", "call_id": "call-2"})),
            ("Notification", json!({"notification_type": "permission_prompt", "tool_use_id": long_call})),
            ("Notification", json!({"notification_type": "permission_prompt", "call_id": null})),
            ("Notification", json!({"notification_type": "permission_prompt", "tool_name": ""})),
            ("ElicitationResult", json!({"elicitation_id": long_call})),
            ("Elicitation", json!({"mcp_server_name": null})),
            ("Stop", json!({"agent_id": "sub-1", "session_crons": [], "background_tasks": []})),
            ("UserPromptSubmit", json!({"agent_id": "sub-1"})),
            ("SessionStart", json!({"source": "startup", "agent_id": "sub-1"})),
        ] {
            assert!(
                lifecycle(hook, bad_payload.as_object().unwrap(), "s1", &linked).is_none(),
                "{hook} with {bad_payload} must fail closed"
            );
        }
        // Explicitly blank hook_event_name fails closed on every hook (never degrades to absent).
        for hook in ["Stop", "UserPromptSubmit", "PostToolUse", "SessionStart"] {
            assert!(!matches_hook(hook, json!({"hook_event_name": ""}).as_object().unwrap()), "{hook}");
            assert!(!matches_hook(hook, json!({"hook_event_name": "   "}).as_object().unwrap()), "{hook}");
            assert!(!matches_hook(hook, json!({"hook_event_name": null}).as_object().unwrap()), "{hook}");
        }
    }

    #[test]
    fn stop_rejects_malformed_metadata_without_normalizing_lifecycle_enums() {
        let oversized = format!("{}a", " ".repeat(128));
        for payload in [
            json!({"session_crons":[{"id":"   ","schedule":"* * * * *","recurring":true}],"background_tasks":[]}),
            json!({"session_crons":[{"id":"cron","schedule":"x\nx","recurring":true}],"background_tasks":[]}),
            json!({"session_crons":[],"background_tasks":[{"id":"task\t","status":"completed"}]}),
            json!({"session_crons":[],"background_tasks":[{"id":"task","status":"done\r"}]}),
            json!({"session_crons":[],"background_tasks":[{"id":"task","status":"running","type":"teammate\n"}]}),
            json!({"session_crons":[],"background_tasks":[{"id":"task","status":" done "}]}),
            json!({"session_crons":[],"background_tasks":[{"id":oversized,"status":"done"}]}),
        ] {
            assert!(autonomous_work(payload.as_object().unwrap()).is_none());
        }
        let valid = json!({"session_crons":[],"background_tasks":[{"id":" task ","status":"Done"}]});
        assert!(matches!(
            autonomous_work(valid.as_object().unwrap()),
            Some(AutonomousWork::Teammates(0))
        ));

        // Pre-trim UTF-16 length limit applies to cwd/new_cwd too, matching project.rs and JS.
        let padded_cwd = format!("{}/tmp/project", " ".repeat(4096));
        assert!(bounded(&padded_cwd, MAX_CWD_CHARS).is_none());
        let padded_event = json!({
            "hook_event_name": "CwdChanged",
            "session_id": "sess-padded",
            "new_cwd": padded_cwd,
        });
        assert!(resolve_project_with(
            padded_event.as_object().unwrap(),
            || None,
            |_| Some(crate::project::test_project("should-not-resolve", "x", "/tmp/project")),
        ).is_none());
    }
}
