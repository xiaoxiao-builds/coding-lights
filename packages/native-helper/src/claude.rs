use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::env;
use std::path::PathBuf;

use crate::process::{TerminalIdentity, claude_terminal_identity, orchestrator_agent, terminal_tty};
use crate::project::{Project, resolve};

const MAX_ID_CHARS: usize = 256;
const MAX_CWD_CHARS: usize = 4096;
const UNLINKED_ID: &str = "claude-code-unlinked";
const UNLINKED_NAME: &str = "未关联项目";

pub use coding_lights_native_helper::managed_hooks::CLAUDE_EVENTS as EVENTS;

struct Lifecycle {
    status: &'static str,
    message: &'static str,
    source: &'static str,
    extra: Option<(&'static str, Value)>,
}

impl Lifecycle {
    fn new(status: &'static str, message: &'static str, source: &'static str) -> Self {
        Self { status, message, source, extra: None }
    }

    fn with(mut self, field: &'static str, value: Value) -> Self {
        self.extra = Some((field, value));
        self
    }
}

pub fn build_event(hook: &str, payload: &Value, roots: &[PathBuf], fixture: bool) -> Option<Value> {
    build_event_with_orchestrator(hook, payload, roots, || if fixture { None } else { orchestrator_agent("claude-code") })
}

fn build_event_with_orchestrator(
    hook: &str, payload: &Value, roots: &[PathBuf],
    orchestrator: impl FnOnce() -> Option<&'static str>,
) -> Option<Value> {
    let fields = payload.as_object()?;
    if fields.contains_key("cursor_version") || !matches_hook(hook, fields) {
        return None;
    }

    let task_id = resolve_task_id(hook, fields, || env::var("CLAUDE_SESSION_ID").ok())?;
    let lifecycle = lifecycle(hook, fields, &task_id)?;
    let project = resolve_project(fields, roots).unwrap_or_else(|| Project {
        id: UNLINKED_ID.to_owned(),
        name: UNLINKED_NAME.to_owned(),
        path: String::new(),
    });
    let mut event = Map::from_iter([
        ("project_id".into(), json!(project.id)),
        ("project_name".into(), json!(project.name)),
        ("cwd".into(), json!(project.path)),
        ("task_id".into(), json!(task_id)),
        ("agent".into(), json!("claude-code")),
        ("platform".into(), json!(if cfg!(target_os = "macos") { "macos" } else { "windows" })),
        ("status".into(), json!(lifecycle.status)),
        ("message".into(), json!(lifecycle.message)),
        ("source".into(), json!(lifecycle.source)),
        ("timestamp".into(), json!(crate::now_iso())),
    ]);
    if let Some((key, value)) = lifecycle.extra {
        event.insert(key.into(), value);
    }
    let delegated_orchestrator = orchestrator();
    add_surface(&mut event, delegated_orchestrator.is_some());
    if let Some(orchestrator) = delegated_orchestrator {
        if event["client_surface"] == "unknown" && !headless_delegated_lifecycle(lifecycle.status) {
            return None;
        }
        event.insert("orchestrator_agent".into(), json!(orchestrator));
        event.insert("delegation_origin".into(), json!("agent_executor"));
    }
    Some(Value::Object(event))
}

// Process reconciliation supplies delegated presence. Only a failure or its cleanup needs a Hook.
fn headless_delegated_lifecycle(status: &str) -> bool {
    matches!(status, "failed" | "rate_limit_blocked" | "inactive")
}

fn bounded(value: &str, limit: usize) -> Option<&str> {
    if value.chars().any(char::is_control) {
        return None;
    }
    let value = value.trim();
    (!value.is_empty() && value.chars().count() <= limit).then_some(value)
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
        Some(Value::String(name)) if name.trim().is_empty() => !requires_event_name,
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
    if let Some(session_id) = text(fields, "session_id", MAX_ID_CHARS) {
        return Some(session_id.to_owned());
    }
    if matches!(hook, "SessionStart" | "SessionEnd" | "CwdChanged" | "SubagentStart" | "SubagentStop" | "TeammateIdle") {
        return None;
    }
    let fallback = ["task_id", "tool_use_id"]
        .iter()
        .find_map(|field| text(fields, field, MAX_ID_CHARS))
        .map(str::to_owned)
        .or_else(|| bounded(&host_session()?, MAX_ID_CHARS).map(str::to_owned));
    Some(fallback.unwrap_or_else(|| "unknown".to_owned()))
}

fn resolve_project(fields: &Map<String, Value>, roots: &[PathBuf]) -> Option<Project> {
    for key in ["new_cwd", "cwd"] {
        if let Some(value) = fields.get(key) {
            if value.is_null() || value.as_str().is_some_and(|cwd| cwd.trim().is_empty()) {
                continue;
            }
            // A present current directory is authoritative, even if it cannot be resolved.
            return resolve(bounded(value.as_str()?, MAX_CWD_CHARS)?, roots);
        }
    }
    env::var("CLAUDE_PROJECT_DIR")
        .ok()
        .as_deref()
        .and_then(|cwd| bounded(cwd, MAX_CWD_CHARS))
        .and_then(|cwd| resolve(cwd, roots))
        .or_else(|| {
            let cwd = env::current_dir().ok()?;
            resolve(cwd.to_str()?, roots)
        })
}

fn lifecycle(hook: &str, fields: &Map<String, Value>, task_id: &str) -> Option<Lifecycle> {
    let event = match hook {
        "SessionStart" => {
            let source = text(fields, "source", 16)?.to_ascii_lowercase();
            if !matches!(source.as_str(), "startup" | "resume" | "clear" | "compact") {
                return None;
            }
            Lifecycle::new("idle", "Claude Code 会话已打开", "claude_code_session_start_hook")
                .with("claude_session_start_source", json!(source))
        }
        "SessionEnd" => Lifecycle::new("inactive", "Claude 会话已结束", "claude_code_session_end_hook"),
        "CwdChanged" => {
            text(fields, "new_cwd", MAX_CWD_CHARS)?;
            Lifecycle::new("running", "Claude Code 当前项目已更新", "claude_code_cwd_changed_hook")
        }
        "Notification" => {
            let notification = text(fields, "notification_type", 32)?.to_ascii_lowercase();
            match notification.as_str() {
                "permission_prompt" => approval(),
                "elicitation_dialog" => Lifecycle::new("waiting_input", "Claude Code 等待输入", "claude_code_notification_hook"),
                _ => return None,
            }
        }
        "PermissionRequest" if task_id != "unknown" => approval(),
        "PreToolUse" if task_id != "unknown" => {
            let message = match text(fields, "tool_name", 32)? {
                "AskUserQuestion" => "Claude Code 等待输入",
                "ExitPlanMode" => "Claude Code 等待计划确认",
                _ => return None,
            };
            Lifecycle::new("waiting_input", message, "claude_code_attention_hook")
        }
        "UserPromptSubmit" => Lifecycle::new("running", "Claude Code 开始处理请求", "claude_code_user_prompt_submit_hook"),
        "PostToolUse" => Lifecycle::new("running", post_tool_message(fields), "claude_code_post_tool_use_hook"),
        "PostToolUseFailure" => Lifecycle::new("failed", "Claude Code 工具执行失败", "claude_code_post_tool_use_failure_hook"),
        "SubagentStart" | "SubagentStop" | "TeammateIdle" => autonomous_event(hook, fields, task_id)?,
        "Stop" => match autonomous_work(fields)? {
            AutonomousWork::Active => Lifecycle::new("waiting_confirm", "Claude Code 有回复待查看，后台或定时工作仍在运行", "claude_code_stop_hook")
                .with("autonomous_active", json!(true)),
            AutonomousWork::Teammates(count) => Lifecycle::new("completed", "Claude Code 本轮回复结束，等待查看", "claude_code_stop_hook")
                .with("autonomous_count", json!(count)),
        },
        "StopFailure" => {
            if fields.get("error").and_then(Value::as_str) == Some("rate_limit") {
                Lifecycle::new("rate_limit_blocked", "Claude Code 额度受限", "claude_code_stop_failure_hook")
            } else {
                Lifecycle::new("failed", "Claude Code 任务异常结束", "claude_code_stop_failure_hook")
            }
        }
        _ => return None,
    };
    Some(event)
}

fn approval() -> Lifecycle {
    Lifecycle::new("waiting_approval", "Claude Code 等待审批", "claude_code_notification_hook")
}

fn post_tool_message(fields: &Map<String, Value>) -> &'static str {
    // Keep established built-in labels. Integration-defined names can contain private text.
    match text(fields, "tool_name", 32) {
        Some("Read") => "执行中: Read",
        Some("Write") => "执行中: Write",
        Some("Edit") => "执行中: Edit",
        Some("Bash") => "执行中: Bash",
        Some("Glob") => "执行中: Glob",
        Some("Grep") => "执行中: Grep",
        Some("Task") => "执行中: Task",
        Some("Agent") => "执行中: Agent",
        None if !fields.contains_key("tool_name") => "执行中: tool",
        _ => "Claude Code 正在执行工具",
    }
}

fn autonomous_event(hook: &str, fields: &Map<String, Value>, session_id: &str) -> Option<Lifecycle> {
    let (kind, field, status, source) = match hook {
        "SubagentStart" => ("subagent", "agent_id", "running", "claude_code_subagent_start_hook"),
        "SubagentStop" => ("subagent", "agent_id", "inactive", "claude_code_subagent_stop_hook"),
        "TeammateIdle" => ("teammate", "teammate_name", "inactive", "claude_code_teammate_idle_hook"),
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

    Some(Lifecycle::new(status, "Claude Code 并行工作当前态变化", source).with("autonomous_id", json!(id)))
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

fn add_surface(event: &mut Map<String, Value>, delegated: bool) {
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
    event.extend(surface_fields(&entrypoint, remote || delegated, desktop_id.as_deref(), tty.as_deref(), ancestor));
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
) -> Map<String, Value> {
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
            fields.insert("linked_process_task_id".into(), json!(process_id));
        }
        "terminal"
    } else if !remote && desktop_entrypoint(entrypoint) {
        if let Some(id) = desktop_id.filter(|value| valid_desktop_id(value)) {
            fields.insert("claude_desktop_session_id".into(), json!(id));
        }
        "desktop"
    } else {
        "unknown"
    };
    fields.insert("client_surface".into(), json!(surface));
    fields
}

fn valid_desktop_id(value: &str) -> bool {
    let Some(id) = value.strip_prefix("local_") else {
        return false;
    };
    id.len() == 36 && id.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) {
            byte == b'-'
        } else {
            byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headless_delegated_hooks_only_report_failures_and_cleanup() {
        for status in ["idle", "running", "waiting_approval", "waiting_confirm", "completed"] {
            assert!(!headless_delegated_lifecycle(status));
        }
        for status in ["failed", "rate_limit_blocked", "inactive"] {
            assert!(headless_delegated_lifecycle(status));
        }
    }

    #[test]
    fn lifecycle_events_preserve_daemon_sources_and_status() {
        let cases = [
            ("SessionStart", json!({"source":"startup"}), "idle", "claude_code_session_start_hook"),
            ("CwdChanged", json!({"new_cwd":"/synthetic/next"}), "running", "claude_code_cwd_changed_hook"),
            ("Notification", json!({"notification_type":"elicitation_dialog"}), "waiting_input", "claude_code_notification_hook"),
            ("PermissionRequest", json!({}), "waiting_approval", "claude_code_notification_hook"),
            ("PreToolUse", json!({"tool_name":"ExitPlanMode"}), "waiting_input", "claude_code_attention_hook"),
            ("UserPromptSubmit", json!({}), "running", "claude_code_user_prompt_submit_hook"),
            ("PostToolUse", json!({"tool_name":"Read"}), "running", "claude_code_post_tool_use_hook"),
            ("PostToolUseFailure", json!({}), "failed", "claude_code_post_tool_use_failure_hook"),
            ("SubagentStart", json!({"agent_id":"agent-1"}), "running", "claude_code_subagent_start_hook"),
            ("SubagentStop", json!({"agent_id":"agent-1"}), "inactive", "claude_code_subagent_stop_hook"),
            ("TeammateIdle", json!({"teammate_name":"agent-1"}), "inactive", "claude_code_teammate_idle_hook"),
            ("Stop", json!({"session_crons":[],"background_tasks":[]}), "completed", "claude_code_stop_hook"),
            ("StopFailure", json!({"error":"rate_limit"}), "rate_limit_blocked", "claude_code_stop_failure_hook"),
            ("SessionEnd", json!({}), "inactive", "claude_code_session_end_hook"),
        ];
        assert!(cases.iter().map(|(hook, _, _, _)| *hook).eq(EVENTS.iter().copied()));
        for (hook, payload, status, source) in cases {
            let event = lifecycle(hook, payload.as_object().unwrap(), "team-session").unwrap();
            assert_eq!((event.status, event.source), (status, source), "{hook}");
        }
    }

    #[test]
    fn private_messages_and_cross_host_lifecycle_are_never_published() {
        let private = "SYNTHETIC_PRIVATE_SENTINEL";
        let mut payload = json!({
            "hook_event_name":"PostToolUse", "session_id":"synthetic-session",
            "tool_name":private, "tool_input":private, "transcript_path":private, "prompt":private,
            "cwd":"/synthetic/unlinked",
        });
        let event = build_event_with_orchestrator("PostToolUse", &payload, &[], || None).unwrap();
        assert_eq!(event["message"], "Claude Code 正在执行工具");
        assert_eq!(event["cwd"], "");
        assert!(!event.to_string().contains(private));
        assert!(build_event("UserPromptSubmit", &payload, &[], true).is_none());

        payload["cursor_version"] = Value::Null;
        assert!(build_event("PostToolUse", &payload, &[], true).is_none());

        let denied = json!({"hook_event_name":"PreToolUse","session_id":"synthetic-session","tool_name":"Read"});
        assert!(build_event("PreToolUse", &denied, &[], true).is_none());
        let untrusted_end = json!({"hook_event_name":"SessionEnd","task_id":"synthetic-task","tool_use_id":"synthetic-tool"});
        assert!(build_event("SessionEnd", &untrusted_end, &[], true).is_none());
    }

    #[test]
    fn completion_requires_bounded_current_autonomous_metadata() {
        let malformed = json!({"session_crons":[],"background_tasks":[{"id":"1","status":"novel"}]});
        assert!(lifecycle("Stop", malformed.as_object().unwrap(), "session").is_none());
        assert!(lifecycle("Stop", &Map::new(), "session").is_none());
        let cron = json!({"session_crons":[{"id":"1","schedule":"* * * * *","recurring":true}],"background_tasks":[]});
        let continues = lifecycle("Stop", cron.as_object().unwrap(), "session").unwrap();
        assert_eq!(continues.status, "waiting_confirm");
        assert_eq!(continues.extra, Some(("autonomous_active", json!(true))));
        let teammate = json!({"session_crons":[],"background_tasks":[{"id":"1","type":"teammate","status":"running"}]});
        let teammates = lifecycle("Stop", teammate.as_object().unwrap(), "session").unwrap();
        assert_eq!(teammates.status, "completed");
        assert_eq!(teammates.extra, Some(("autonomous_count", json!(1))));
    }

    #[test]
    fn subagent_tokens_match_the_legacy_hash_and_do_not_expose_raw_identity() {
        let payload = json!({"agent_id":"agent-1"});
        for hook in ["SubagentStart", "SubagentStop"] {
            let event = lifecycle(hook, payload.as_object().unwrap(), "team-session").unwrap();
            assert_eq!(event.extra, Some(("autonomous_id",
                json!("9574b2bfe947db18187bb34fd799fc7e74e3ceb6f315d74f35b87824122cc761"))));
        }
    }

    #[test]
    fn independent_tty_preserves_terminal_surface_without_borrowing_an_ancestor() {
        let ancestor = || TerminalIdentity {
            pid: 4000,
            tty: "ttys007".into(),
            started_at_ms: 1793511000000,
        };
        let terminal = surface_fields("", false, None, Some("ttys009"), None);
        assert_eq!(terminal["client_surface"], "terminal");
        assert_eq!(terminal["terminal_tty"], "ttys009");
        assert!(!terminal.contains_key("linked_process_task_id"));

        let conflicting = surface_fields("", false, None, Some("ttys009"), Some(ancestor()));
        assert_eq!(conflicting, terminal);

        for fallback in [None, Some("ttys007")] {
            let fields = surface_fields("", false, None, fallback, Some(ancestor()));
            assert_eq!(fields["client_surface"], "terminal");
            assert_eq!(fields["terminal_tty"], "ttys007");
            assert_eq!(fields["linked_process_task_id"], "claude-cli-process-4000-92d9479f189649915fcc0eaf8b162714");
        }
    }

    #[test]
    fn desktop_and_remote_identity_keep_the_baseline_surface_rules() {
        let desktop_id = "local_00000001-0000-4000-8000-000000000099";

        let desktop = surface_fields("claude-desktop", false, Some(desktop_id), None, None);
        assert_eq!(desktop["client_surface"], "desktop");
        assert_eq!(desktop["claude_desktop_session_id"], desktop_id);
        assert!(!desktop.contains_key("terminal_tty"));

        let terminal = surface_fields("claude-desktop", false, Some(desktop_id), Some("ttys007"), None);
        assert_eq!(terminal["client_surface"], "terminal");
        assert!(!terminal.contains_key("claude_desktop_session_id"));

        let remote = surface_fields("claude-desktop", true, Some(desktop_id), Some("ttys007"), None);
        let sdk = surface_fields("sdk", false, Some(desktop_id), Some("ttys007"), None);
        let hidden = surface_fields("claude-in-slack", false, None, Some("ttys007"), None);
        for unsupported in [remote, sdk, hidden] {
            assert_eq!(unsupported["client_surface"], "unknown");
            assert_eq!(unsupported.len(), 1);
        }
    }

    #[test]
    fn legacy_unknown_fallback_is_limited_to_events_without_mandatory_session_ids() {
        let long = "a".repeat(MAX_ID_CHARS + 1);
        for payload in [json!({}), json!({"session_id":long})] {
            let fields = payload.as_object().unwrap();
            for hook in ["SessionStart", "SessionEnd", "CwdChanged", "SubagentStart", "SubagentStop", "TeammateIdle"] {
                assert_eq!(resolve_task_id(hook, fields, || Some("not-current".into())), None);
            }
            for hook in ["Notification", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure"] {
                assert_eq!(resolve_task_id(hook, fields, || None).as_deref(), Some("unknown"));
            }
        }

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
        for hook in ["PermissionRequest", "PreToolUse"] {
            let payload = json!({"tool_name":"ExitPlanMode"});
            assert!(lifecycle(hook, payload.as_object().unwrap(), "unknown").is_none());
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
    }
}
