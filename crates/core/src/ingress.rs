use crate::hosts::{
    builtin_host_by_id, is_antigravity_conversation_id, is_claude_cli_process_task_id,
    is_claude_desktop_process_task_id, is_claude_windows_process_task_id, is_hex_lower,
    is_unlinked_project_id, is_uuid_lower, is_valid_antigravity_process_task_id,
    valid_host_session_id, BuiltinHostLane, BuiltinHostSpec, OrderKind, ToolRegistry,
};
use crate::interactions::effective_interaction_hint;
use crate::model::{
    BaseObservation, EventObservation, HostPolicyFacts, ReadReceiptObservation,
    SessionObservation, TurnObservation, ViewProof, WorkspaceObservation,
};
use crate::time_util::{has_explicit_tz_suffix, normalize_nano_iso, parse_timestamp_ms};
use crate::types::{
    AttentionKind, BackgroundActivityKind, BackgroundHint, ClientSurface, DelegationOrigin,
    EventPlatform, EventVia, FailureCode, FailureKind, InteractionHint, InteractionOp,
    PresenceScope, ReadReceiptSurface, SessionOp, SessionStartMode, TurnOp, WorkspaceOp,
    ANTIGRAVITY_APP_PROJECT_ID,
};
use serde_json::{Map, Value};

pub(crate) fn has_control_chars(s: &str) -> bool {
    s.chars().any(char::is_control)
}

pub(crate) fn valid_str(s: &str, max: usize, non_empty: bool, trimmed: bool) -> bool {
    if s.chars().count() > max || has_control_chars(s) {
        return false;
    }
    if non_empty && s.is_empty() {
        return false;
    }
    if trimmed && s.trim() != s {
        return false;
    }
    true
}

fn valid_text(value: Option<&Value>, max: usize, non_empty: bool, trimmed: bool) -> Option<&str> {
    let s = value?.as_str()?;
    valid_str(s, max, non_empty, trimmed).then_some(s)
}

pub(crate) fn is_posix_absolute_path(s: &str) -> bool {
    s.starts_with('/') && !s.starts_with("//") && !has_control_chars(s)
}

fn is_valid_process_instance(s: &str) -> bool {
    let Some((pid, ts)) = s.split_once(':') else {
        return false;
    };
    (1..=10).contains(&pid.len())
        && !pid.starts_with('0')
        && pid.bytes().all(|b| b.is_ascii_digit())
        && ts.len() == 13
        && !ts.starts_with('0')
        && ts.bytes().all(|b| b.is_ascii_digit())
}

fn is_tty_wire(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'/' | b'-'))
}

pub(crate) fn is_terminal_tty(raw: &str) -> bool {
    let stripped = raw.strip_prefix("/dev/").unwrap_or(raw);
    is_tty_wire(stripped)
}

pub(crate) fn wire_tty(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return String::new();
    };
    let stripped = raw.strip_prefix("/dev/").unwrap_or(raw);
    if is_tty_wire(stripped) {
        stripped.to_owned()
    } else {
        String::new()
    }
}

pub(crate) fn is_strict_tty(raw: &str) -> bool {
    raw.strip_prefix("tty")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric()))
}

pub fn strict_proof_tty(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let stripped = raw.strip_prefix("/dev/").unwrap_or(raw);
    if stripped.len() > 64 {
        return None;
    }
    if is_strict_tty(stripped)
        || stripped
            .strip_prefix("pts/")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
    {
        Some(stripped.to_owned())
    } else {
        None
    }
}

fn keys_within(obj: &Map<String, Value>, allowed: &[&str]) -> bool {
    obj.keys().all(|k| allowed.contains(&k.as_str()))
}

fn parse_via(s: &str) -> Option<EventVia> {
    match s {
        "hook" => Some(EventVia::Hook),
        "watcher" => Some(EventVia::Watcher),
        "desktop" => Some(EventVia::Desktop),
        "connector" => Some(EventVia::Connector),
        _ => None,
    }
}

fn parse_platform(s: &str) -> Option<EventPlatform> {
    match s {
        "macos" => Some(EventPlatform::Macos),
        "windows" => Some(EventPlatform::Windows),
        _ => None,
    }
}

fn parse_surface(s: &str) -> Option<ClientSurface> {
    match s {
        "terminal" => Some(ClientSurface::Terminal),
        "desktop" => Some(ClientSurface::Desktop),
        "unknown" => Some(ClientSurface::Unknown),
        _ => None,
    }
}

fn parse_session_op(s: &str) -> Option<SessionOp> {
    match s {
        "presence" => Some(SessionOp::Presence),
        "open" => Some(SessionOp::Open),
        "refresh" => Some(SessionOp::Refresh),
        "end" => Some(SessionOp::End),
        _ => None,
    }
}

fn parse_session_mode(s: &str) -> Option<SessionStartMode> {
    match s {
        "startup" => Some(SessionStartMode::Startup),
        "resume" => Some(SessionStartMode::Resume),
        "clear" => Some(SessionStartMode::Clear),
        "compact" => Some(SessionStartMode::Compact),
        _ => None,
    }
}

fn parse_workspace_op(s: &str) -> Option<WorkspaceOp> {
    match s {
        "assign" => Some(WorkspaceOp::Assign),
        "unlink" => Some(WorkspaceOp::Unlink),
        _ => None,
    }
}

fn parse_turn_op(s: &str) -> Option<TurnOp> {
    match s {
        "begin" => Some(TurnOp::Begin),
        "progress" => Some(TurnOp::Progress),
        "resume" => Some(TurnOp::Resume),
        "attention" => Some(TurnOp::Attention),
        "reply" => Some(TurnOp::Reply),
        "idle" => Some(TurnOp::Idle),
        "fail" => Some(TurnOp::Fail),
        "background" => Some(TurnOp::Background),
        _ => None,
    }
}

fn parse_attention(s: &str) -> Option<AttentionKind> {
    match s {
        "approval" => Some(AttentionKind::Approval),
        "input" => Some(AttentionKind::Input),
        _ => None,
    }
}

fn parse_failure(s: &str) -> Option<FailureKind> {
    match s {
        "failed" => Some(FailureKind::Failed),
        "rate_limit" => Some(FailureKind::RateLimit),
        "adapter_failed" => Some(FailureKind::AdapterFailed),
        _ => None,
    }
}

fn parse_failure_code(s: &str) -> Option<FailureCode> {
    match s {
        "unread_unavailable" => Some(FailureCode::UnreadUnavailable),
        "access_unavailable" => Some(FailureCode::AccessUnavailable),
        _ => None,
    }
}

fn validate_workspace_hint(
    raw: &Value,
    caps: Option<&BuiltinHostSpec>,
    op: Option<&str>,
) -> Result<(), &'static str> {
    let Some(obj) = raw.as_object() else {
        return Err("Invalid workspace hint");
    };
    if !keys_within(obj, &["project_id", "project_name", "cwd"]) {
        return Err("Invalid workspace hint");
    }
    if let Some(v) = obj.get("project_id")
        && valid_text(Some(v), 256, true, true).is_none()
    {
        return Err("Invalid workspace project_id");
    }
    if let Some(v) = obj.get("project_name")
        && valid_text(Some(v), 512, false, false).is_none()
    {
        return Err("Invalid workspace project_name");
    }
    if let Some(v) = obj.get("cwd")
        && valid_text(Some(v), 4096, false, false).is_none()
    {
        return Err("Invalid workspace cwd");
    }
    if op == Some("unlink") {
        if let Some(pid) = obj.get("project_id").and_then(Value::as_str)
            && caps.is_none_or(|c| pid != c.unlinked_project_id)
        {
            return Err("Invalid workspace unlink project_id");
        }
        if let Some(cwd) = obj.get("cwd").and_then(Value::as_str)
            && !cwd.is_empty()
        {
            return Err("Invalid workspace unlink cwd");
        }
    } else if op == Some("assign")
        && let Some(pid) = obj.get("project_id").and_then(Value::as_str)
        && is_unlinked_project_id(pid)
    {
        return Err("Invalid workspace assign project_id");
    }
    Ok(())
}

fn validate_session_hint(raw: &Value) -> Result<(), &'static str> {
    let Some(obj) = raw.as_object() else {
        return Err("Invalid session hint");
    };
    if !keys_within(
        obj,
        &["surface", "terminal_tty", "host_session_id", "process_id", "process_instance", "group_label"],
    ) {
        return Err("Invalid session hint");
    }
    if let Some(v) = obj.get("surface")
        && v.as_str().and_then(parse_surface).is_none()
    {
        return Err("Invalid client surface");
    }
    if let Some(v) = obj.get("terminal_tty") {
        let Some(tty) = valid_text(Some(v), 70, false, false) else {
            return Err("Invalid terminal tty");
        };
        let stripped = tty.strip_prefix("/dev/").unwrap_or(tty);
        if stripped.len() > 64 {
            return Err("Invalid terminal tty");
        }
    }
    if let Some(v) = obj.get("host_session_id")
        && valid_text(Some(v), 256, true, true).is_none()
    {
        return Err("Invalid host session identity");
    }
    if let Some(v) = obj.get("process_id")
        && valid_text(Some(v), 256, true, true).is_none()
    {
        return Err("Invalid process identity");
    }
    if let Some(v) = obj.get("process_instance")
        && !v.as_str().is_some_and(is_valid_process_instance)
    {
        return Err("Invalid process instance");
    }
    if let Some(v) = obj.get("group_label")
        && valid_text(Some(v), 64, true, true).is_none()
    {
        return Err("Invalid group label");
    }
    Ok(())
}

fn parse_interaction_hint(
    raw: &Value,
    turn_op: TurnOp,
    attention: Option<AttentionKind>,
) -> Result<InteractionHint, &'static str> {
    let Some(obj) = raw.as_object() else {
        return Err("Invalid interaction metadata");
    };
    if !keys_within(
        obj,
        &["op", "kind", "key", "fallback_key", "scope", "blocking", "provisional", "reusable"],
    ) {
        return Err("Invalid interaction metadata");
    }
    let op = match obj.get("op").and_then(Value::as_str) {
        Some("open") => InteractionOp::Open,
        Some("resolve") => InteractionOp::Resolve,
        Some("snapshot") => InteractionOp::Snapshot,
        _ => return Err("Invalid interaction op"),
    };
    let kind = match obj.get("kind") {
        None => None,
        Some(v) => Some(v.as_str().and_then(parse_attention).ok_or("Invalid interaction kind")?),
    };
    let key = match obj.get("key") {
        None => None,
        Some(v) => {
            let s = v.as_str().filter(|s| is_hex_lower(s, 64)).ok_or("Invalid interaction key")?;
            Some(s.to_owned())
        }
    };
    let reusable = match obj.get("reusable") {
        None => None,
        Some(v) => {
            let b = v.as_bool().ok_or("Invalid interaction reusable flag")?;
            if b && key.is_none() {
                return Err("Invalid interaction reusable flag");
            }
            Some(b)
        }
    };
    let fallback_key = match obj.get("fallback_key") {
        None => None,
        Some(v) => {
            let s = v
                .as_str()
                .filter(|s| is_hex_lower(s, 64))
                .ok_or("Invalid interaction fallback key")?;
            if key.is_none() || reusable == Some(true) {
                return Err("Invalid interaction fallback key");
            }
            Some(s.to_owned())
        }
    };
    let scope = match obj.get("scope") {
        None => None,
        Some(v) => {
            let s = v.as_str().filter(|s| is_hex_lower(s, 64)).ok_or("Invalid interaction scope")?;
            Some(s.to_owned())
        }
    };
    let blocking = match obj.get("blocking") {
        None => None,
        Some(v) => Some(v.as_bool().ok_or("Invalid interaction blocking flag")?),
    };
    let provisional = match obj.get("provisional") {
        None => None,
        Some(v) => Some(v.as_bool().ok_or("Invalid interaction provisional flag")?),
    };
    match op {
        InteractionOp::Open => {
            if turn_op != TurnOp::Attention {
                return Err("Invalid interaction op");
            }
            if kind.is_some() && kind != attention {
                return Err("Conflicting interaction kind");
            }
        }
        InteractionOp::Resolve => {
            if !matches!(turn_op, TurnOp::Progress | TurnOp::Resume) {
                return Err("Invalid interaction op");
            }
            if provisional.is_some() {
                return Err("Invalid interaction provisional flag");
            }
        }
        InteractionOp::Snapshot => {
            if key.is_some() || fallback_key.is_some() || scope.is_some() || provisional.is_some() || reusable.is_some() {
                return Err("Invalid interaction snapshot");
            }
            if turn_op == TurnOp::Attention {
                if kind != attention {
                    return Err("Conflicting interaction kind");
                }
            } else if matches!(turn_op, TurnOp::Begin | TurnOp::Idle | TurnOp::Progress) {
                if kind.is_some() {
                    return Err("Invalid interaction snapshot");
                }
            } else {
                return Err("Invalid interaction op");
            }
        }
    }
    Ok(InteractionHint {
        op,
        kind,
        key,
        fallback_key,
        scope,
        blocking,
        provisional,
        reusable,
    })
}

fn parse_background_hint(raw: &Value, turn_op: TurnOp) -> Result<BackgroundHint, &'static str> {
    let Some(obj) = raw.as_object() else {
        return Err("Invalid background metadata");
    };
    if !keys_within(
        obj,
        &["activity_id", "activity_kind", "active", "ended", "still_running", "idle_teammates"],
    ) {
        return Err("Invalid background metadata");
    }
    if turn_op == TurnOp::Background {
        let aid = obj
            .get("activity_id")
            .and_then(Value::as_str)
            .filter(|s| is_hex_lower(s, 64))
            .ok_or("Invalid background activity metadata")?;
        let akind = match obj.get("activity_kind").and_then(Value::as_str) {
            Some("subagent") => BackgroundActivityKind::Subagent,
            Some("teammate") => BackgroundActivityKind::Teammate,
            _ => return Err("Invalid background activity metadata"),
        };
        let active = obj
            .get("active")
            .and_then(Value::as_bool)
            .ok_or("Invalid background activity metadata")?;
        let ended = obj
            .get("ended")
            .and_then(Value::as_bool)
            .ok_or("Invalid background activity metadata")?;
        if obj.contains_key("still_running") || obj.contains_key("idle_teammates") {
            return Err("Invalid background activity metadata");
        }
        return Ok(BackgroundHint {
            activity_id: Some(aid.to_owned()),
            activity_kind: Some(akind),
            active: Some(active),
            ended: Some(ended),
            still_running: None,
            idle_teammates: None,
        });
    }
    if turn_op != TurnOp::Reply {
        return Err("Invalid background metadata");
    }
    if obj.contains_key("activity_id")
        || obj.contains_key("activity_kind")
        || obj.contains_key("active")
        || obj.contains_key("ended")
    {
        return Err("Invalid reply background metadata");
    }
    let still_running = match obj.get("still_running") {
        None => None,
        Some(v) => {
            if v.as_bool() != Some(true) {
                return Err("Invalid background still_running flag");
            }
            Some(true)
        }
    };
    let idle_teammates = match obj.get("idle_teammates") {
        None => None,
        Some(v) => {
            let n = v
                .as_u64()
                .filter(|&n| n <= 256)
                .ok_or("Invalid background teammate count")?;
            Some(n as u32)
        }
    };
    if still_running == Some(true) && idle_teammates.is_some() {
        return Err("Conflicting reply background metadata");
    }
    Ok(BackgroundHint {
        activity_id: None,
        activity_kind: None,
        active: None,
        ended: None,
        still_running,
        idle_teammates,
    })
}

fn has_bounded_timestamp(ts: Option<&str>, now_ms: i64) -> bool {
    let Some(ts) = ts else {
        return false;
    };
    if !has_explicit_tz_suffix(ts) || normalize_nano_iso(Some(ts)).is_none() {
        return false;
    }
    let ms = parse_timestamp_ms(Some(ts));
    ms > 0 && ms <= now_ms + 5000
}

fn validate_hook_session_hints(
    session: Option<&Map<String, Value>>,
    platform: EventPlatform,
    caps: &BuiltinHostSpec,
    delegation: Option<(&str, DelegationOrigin)>,
) -> Result<(), &'static str> {
    let Some(s) = session else {
        return Ok(());
    };
    let surface = s.get("surface").and_then(Value::as_str).and_then(parse_surface);
    let tty = s.get("terminal_tty").and_then(Value::as_str);
    let host_id = s.get("host_session_id").and_then(Value::as_str);
    let process_id = s.get("process_id").and_then(Value::as_str);
    let instance = s.get("process_instance").and_then(Value::as_str);
    if let Some(pid) = process_id {
        let valid_pid = caps.lane == BuiltinHostLane::Claude && is_claude_cli_process_task_id(pid);
        if platform != EventPlatform::Macos
            || !caps.supports_process_binding
            || surface != Some(ClientSurface::Terminal)
            || !tty.is_some_and(is_terminal_tty)
            || !valid_pid
        {
            return Err("Invalid linked process identity");
        }
    }
    if let Some(hid) = host_id {
        if platform != EventPlatform::Macos
            || matches!(surface, Some(ClientSurface::Terminal | ClientSurface::Unknown))
            || tty.is_some_and(|t| !t.is_empty())
            || !valid_host_session_id(caps, hid)
        {
            return Err("Invalid desktop session identity");
        }
        if caps.desktop_host_id_requires_desktop_surface && surface != Some(ClientSurface::Desktop) {
            return Err("Invalid desktop session identity");
        }
    }
    if instance.is_some()
        && (platform != EventPlatform::Macos
            || surface != Some(ClientSurface::Terminal)
            || !tty.is_some_and(is_strict_tty)
            || delegation.is_some())
    {
        return Err("Invalid process instance identity");
    }
    if surface == Some(ClientSurface::Desktop) && tty.is_some_and(|t| !t.is_empty()) {
        return Err("Desktop surface cannot specify terminal tty");
    }
    if surface == Some(ClientSurface::Unknown) && tty.is_some_and(|t| !t.is_empty()) {
        return Err("Unknown surface cannot specify terminal tty");
    }
    if let Some(t) = tty
        && !t.is_empty()
        && !is_terminal_tty(t)
    {
        return Err("Invalid terminal tty");
    }
    if caps.rejects_unknown_non_delegated_hook_surface
        && surface == Some(ClientSurface::Unknown)
        && delegation.is_none_or(|(_, origin)| origin != DelegationOrigin::AgentExecutor)
    {
        return Err("Invalid hook surface");
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_presentation_host(
    policy: &HostPolicyFacts,
    agent: &str,
    platform: EventPlatform,
    task_id: &str,
    tty: Option<&str>,
    surface: Option<ClientSurface>,
    host_session_id: Option<&str>,
    owner_via: EventVia,
    previous_host: Option<&str>,
) -> Option<String> {
    if platform != EventPlatform::Macos
        || tty.is_some_and(|t| !t.is_empty())
        || matches!(surface, Some(ClientSurface::Unknown | ClientSurface::Terminal))
    {
        return None;
    }
    let caps = builtin_host_by_id(agent)?;
    if let Some(hid) = host_session_id
        && valid_host_session_id(caps, hid)
    {
        return Some(hid.to_owned());
    }
    if policy.requires_explicit_host_session_id() {
        return None;
    }
    if let Some(prefix) = policy.hook_task_id_prefix()
        && let Some(stripped) = task_id.strip_prefix(prefix)
    {
        return valid_host_session_id(caps, stripped).then(|| stripped.to_owned());
    }
    if valid_host_session_id(caps, task_id)
        && (surface == Some(ClientSurface::Desktop)
            || (!policy.title_only_presentation() && owner_via != EventVia::Connector))
    {
        return Some(task_id.to_owned());
    }
    previous_host.map(str::to_owned)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_policy_facts(
    caps: Option<&'static BuiltinHostSpec>,
    kind: &str,
    op: &str,
    via: EventVia,
    platform: EventPlatform,
    project_id: &str,
    task_id: &str,
    scope: Option<PresenceScope>,
    cwd: &str,
) -> HostPolicyFacts {
    let is_pres_host = kind == "session" && op == "presence" && scope != Some(PresenceScope::Project);
    let is_pres_proj = kind == "session" && op == "presence" && scope == Some(PresenceScope::Project) && !cwd.is_empty();
    let is_process_presence_task = caps.is_some_and(|c| {
        c.lane == BuiltinHostLane::Claude && is_claude_cli_process_task_id(task_id)
    });
    let watcher_lease = caps.and_then(|c| {
        if platform == EventPlatform::Windows {
            c.platforms.contains(&EventPlatform::Windows).then_some("windows")
        } else {
            c.platforms
                .contains(&EventPlatform::Macos)
                .then(|| c.lane.macos_watcher_lease())
        }
    });
    let exact_desktop_app_presence = caps.is_some_and(|c| {
        is_pres_host
            && c.desktop_presence_project_id == Some(project_id)
            && cwd.is_empty()
            && platform == EventPlatform::Macos
            && match c.lane {
                BuiltinHostLane::Claude => is_claude_desktop_process_task_id(task_id),
                BuiltinHostLane::Antigravity => is_valid_antigravity_process_task_id(task_id),
                _ => false,
            }
    });
    let windows_process_presence = caps.is_some_and(|c| {
        platform == EventPlatform::Windows
            && via == EventVia::Watcher
            && is_pres_proj
            && c.lane == BuiltinHostLane::Claude
            && is_claude_windows_process_task_id(task_id)
    });
    HostPolicyFacts {
        spec: caps,
        replaces_surface: caps.is_none_or(|c| {
            matches!(via, EventVia::Hook | EventVia::Watcher) && c.replaces_surface_on_hook
        }),
        is_process_presence_task,
        watcher_lease,
        exact_desktop_app_presence,
        windows_process_presence,
    }
}

/// Strictly decode, authorize, and normalize an external wire JSON event payload
/// (hooks, custom connectors, external collector session presence/end, and explicit
/// desktop read-receipt requests). Internal metadata/presentation/watcher-turn events
/// enter exclusively through strongly typed `InternalEvent`.
pub fn validate_incoming_event(
    raw: &Value,
    registry: &ToolRegistry,
    default_platform: EventPlatform,
    now_ms: i64,
) -> Result<EventObservation, &'static str> {
    let Some(obj) = raw.as_object() else {
        return Err("Invalid event payload");
    };
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    let allowed: &[&str] = match kind {
        "session" => &[
            "kind", "op", "agent", "platform", "via", "project_id", "task_id", "timestamp",
            "scope", "mode", "require_existing", "backfill", "expected_generation", "workspace",
            "session", "delegation",
        ],
        "workspace" => &[
            "kind", "op", "agent", "platform", "via", "project_id", "task_id", "timestamp",
            "workspace", "session", "expected_generation",
        ],
        "turn" => &[
            "kind", "op", "agent", "platform", "via", "project_id", "task_id", "timestamp",
            "attention", "interaction", "failure", "failure_code", "passive", "require_existing",
            "backfill", "completion_id", "expected_generation", "order", "background", "workspace",
            "session", "delegation",
        ],
        "read_receipt" => &[
            "kind", "op", "agent", "platform", "via", "project_id", "task_id", "timestamp",
            "expected_generation", "completion_id", "surface", "workspace", "session",
        ],
        _ => return Err("Unsupported event kind"),
    };
    if !keys_within(obj, allowed) {
        return Err("Invalid event field");
    }
    let project_id = obj.get("project_id").and_then(Value::as_str).unwrap_or("");
    let task_id = obj.get("task_id").and_then(Value::as_str).unwrap_or("");
    let agent = obj.get("agent").and_then(Value::as_str).unwrap_or("");
    let op_str = obj.get("op").and_then(Value::as_str).unwrap_or("");
    let via_str = obj.get("via").and_then(Value::as_str).unwrap_or("");
    if project_id.is_empty() || task_id.is_empty() || agent.is_empty() || op_str.is_empty() || via_str.is_empty() {
        return Err("Missing required event fields");
    }
    if valid_text(obj.get("project_id"), 256, true, false).is_none()
        || valid_text(obj.get("task_id"), 256, true, false).is_none()
        || valid_text(obj.get("agent"), 64, true, false).is_none()
        || valid_text(obj.get("op"), 32, true, false).is_none()
    {
        return Err("Event identity field is too long");
    }
    let resolved_tool = registry.resolve(agent);
    if resolved_tool.as_ref().is_none_or(|t| t.id != agent) {
        return Err("Unsupported event agent");
    }
    let via = parse_via(via_str).ok_or("Unsupported event source")?;
    let platform = match obj.get("platform") {
        None => default_platform,
        Some(v) => v.as_str().and_then(parse_platform).ok_or("Unsupported event platform")?,
    };
    let timestamp = match obj.get("timestamp") {
        None => None,
        Some(v) => {
            let s = valid_text(Some(v), 128, true, false).ok_or("Invalid event timestamp")?;
            if normalize_nano_iso(Some(s)).is_none() {
                return Err("Invalid event timestamp");
            }
            Some(s.to_owned())
        }
    };
    let expected_generation = match obj.get("expected_generation") {
        None => None,
        Some(v) => {
            let s = v
                .as_str()
                .filter(|s| is_hex_lower(s, 32))
                .ok_or("Invalid expected generation")?;
            Some(s.to_owned())
        }
    };
    let caps = builtin_host_by_id(agent);
    let is_extension = caps.is_none();

    if let Some(ws_val) = obj.get("workspace") {
        validate_workspace_hint(ws_val, caps, if kind == "workspace" { Some(op_str) } else { None })?;
    }
    if let Some(sess_val) = obj.get("session") {
        validate_session_hint(sess_val)?;
    }
    let delegation = match obj.get("delegation") {
        None => None,
        Some(v) => {
            let dobj = v.as_object().ok_or("Invalid delegation metadata")?;
            if !keys_within(dobj, &["orchestrator_agent", "origin"]) {
                return Err("Invalid delegation metadata");
            }
            if dobj.get("origin").and_then(Value::as_str) != Some("agent_executor") {
                return Err("Invalid delegation metadata");
            }
            let orch = dobj
                .get("orchestrator_agent")
                .and_then(Value::as_str)
                .ok_or("Invalid delegation metadata")?;
            if registry.resolve(orch).is_none_or(|t| t.id != orch) || orch == agent {
                return Err("Invalid delegation metadata");
            }
            Some((orch.to_owned(), DelegationOrigin::AgentExecutor))
        }
    };

    let ws_obj = obj.get("workspace").and_then(Value::as_object);
    let sess_obj = obj.get("session").and_then(Value::as_object);
    let raw_surface = sess_obj
        .and_then(|s| s.get("surface"))
        .and_then(Value::as_str)
        .and_then(parse_surface);
    let raw_tty = sess_obj.and_then(|s| s.get("terminal_tty")).and_then(Value::as_str);
    let host_session_id = sess_obj
        .and_then(|s| s.get("host_session_id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let process_id = sess_obj
        .and_then(|s| s.get("process_id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let process_instance = sess_obj
        .and_then(|s| s.get("process_instance"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let group_label = sess_obj
        .and_then(|s| s.get("group_label"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let project_name = ws_obj
        .and_then(|w| w.get("project_name"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let cwd = ws_obj
        .and_then(|w| w.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();

    // Decode kind-specific fields
    let mut sess_op = None;
    let mut sess_scope = None;
    let mut sess_mode = None;
    let mut require_existing = false;
    let mut ws_op = None;
    let mut turn_op = None;
    let mut attention = None;
    let mut raw_interaction = None;
    let mut failure = None;
    let mut failure_code = None;
    let mut passive = false;
    let mut completion_id = None;
    let mut turn_id = None;
    let mut execution_seq = None;
    let mut unfinished = false;
    let mut readonly_order = false;
    let mut background = None;
    let mut rr_surface = None;

    match kind {
        "session" => {
            let op = parse_session_op(op_str).ok_or("Unsupported session op")?;
            sess_op = Some(op);
            if let Some(v) = obj.get("scope") {
                if op != SessionOp::Presence {
                    return Err("Invalid session scope");
                }
                sess_scope = Some(match v.as_str() {
                    Some("host") => PresenceScope::Host,
                    Some("project") => PresenceScope::Project,
                    _ => return Err("Invalid session scope"),
                });
            }
            if let Some(v) = obj.get("mode") {
                if !matches!(op, SessionOp::Open | SessionOp::Refresh) {
                    return Err("Invalid session start mode");
                }
                sess_mode = Some(v.as_str().and_then(parse_session_mode).ok_or("Invalid session start mode")?);
            }
            if op == SessionOp::Refresh && sess_mode != Some(SessionStartMode::Compact) {
                return Err("Invalid session refresh mode");
            }
            if let Some(v) = obj.get("require_existing") {
                if !matches!(op, SessionOp::Presence | SessionOp::Open) {
                    return Err("Invalid require_existing flag");
                }
                require_existing = v.as_bool().ok_or("Invalid require_existing flag")?;
            }
            if let Some(v) = obj.get("backfill") {
                if op != SessionOp::End {
                    return Err("Invalid session backfill flag");
                }
                let is_backfill = v.as_bool().ok_or("Invalid session backfill flag")?;
                // External HTTP wire allows explicit `backfill: false` for backward compatibility
                // with existing hook senders; `backfill: true` is reserved for in-process InternalEvent.
                if is_backfill {
                    return Err("Invalid event source context");
                }
            }
            if expected_generation.is_some() && op != SessionOp::End {
                return Err("Invalid expected generation");
            }
        }
        "workspace" => {
            ws_op = Some(parse_workspace_op(op_str).ok_or("Unsupported workspace op")?);
            if ws_obj.is_none() {
                return Err("Missing workspace payload");
            }
        }
        "turn" => {
            let op = parse_turn_op(op_str).ok_or("Unsupported turn op")?;
            turn_op = Some(op);
            if op == TurnOp::Attention {
                attention = Some(
                    obj.get("attention")
                        .and_then(Value::as_str)
                        .and_then(parse_attention)
                        .ok_or("Invalid attention kind")?,
                );
            } else if obj.contains_key("attention") {
                return Err("Invalid attention field");
            }
            if let Some(iv) = obj.get("interaction") {
                raw_interaction = Some(parse_interaction_hint(iv, op, attention)?);
            }
            if op == TurnOp::Fail {
                let fk = obj
                    .get("failure")
                    .and_then(Value::as_str)
                    .and_then(parse_failure)
                    .ok_or("Invalid failure kind")?;
                failure = Some(fk);
                if let Some(fc) = obj.get("failure_code") {
                    if fk != FailureKind::AdapterFailed {
                        return Err("Invalid failure code");
                    }
                    failure_code = Some(fc.as_str().and_then(parse_failure_code).ok_or("Invalid failure code")?);
                }
            } else if obj.contains_key("failure") || obj.contains_key("failure_code") {
                return Err("Invalid failure field");
            }
            if let Some(v) = obj.get("passive") {
                let b = v.as_bool().ok_or("Invalid passive flag")?;
                if !matches!(op, TurnOp::Progress | TurnOp::Idle) {
                    return Err("Invalid passive flag");
                }
                passive = b;
            }
            if let Some(v) = obj.get("require_existing") {
                require_existing = v.as_bool().ok_or("Invalid require_existing flag")?;
            }
            if let Some(v) = obj.get("backfill") {
                let is_backfill = v.as_bool().ok_or("Invalid backfill flag")?;
                if op != TurnOp::Reply {
                    return Err("Invalid backfill flag");
                }
                // External HTTP wire allows explicit `backfill: false` for backward compatibility;
                // `backfill: true` is reserved for in-process InternalEvent.
                if is_backfill {
                    return Err("Invalid event source context");
                }
            }
            if let Some(v) = obj.get("completion_id") {
                if op != TurnOp::Reply {
                    return Err("Invalid completion identity");
                }
                let s = v.as_str().filter(|s| is_hex_lower(s, 64)).ok_or("Invalid completion identity")?;
                completion_id = Some(s.to_owned());
            }
            if let Some(ov) = obj.get("order") {
                let oobj = ov.as_object().ok_or("Invalid turn order")?;
                if !keys_within(oobj, &["turn_id", "execution_seq", "unfinished", "readonly"]) {
                    return Err("Invalid turn order");
                }
                if oobj.contains_key("turn_id") && oobj.contains_key("execution_seq") {
                    return Err("Conflicting turn order kinds");
                }
                if let Some(tv) = oobj.get("turn_id") {
                    let s = tv.as_str().filter(|s| is_hex_lower(s, 64)).ok_or("Invalid turn identity")?;
                    turn_id = Some(s.to_owned());
                }
                if let Some(sv) = oobj.get("execution_seq") {
                    let n = sv
                        .as_u64()
                        .filter(|&n| n <= i32::MAX as u64)
                        .ok_or("Invalid execution sequence")?;
                    execution_seq = Some(n as u32);
                }
                if let Some(uv) = oobj.get("unfinished") {
                    let b = uv.as_bool().ok_or("Invalid unfinished flag")?;
                    if op != TurnOp::Progress {
                        return Err("Invalid unfinished flag");
                    }
                    unfinished = b;
                }
                if let Some(rv) = oobj.get("readonly") {
                    let b = rv.as_bool().ok_or("Invalid readonly order flag")?;
                    if op != TurnOp::Progress {
                        return Err("Invalid readonly order flag");
                    }
                    readonly_order = b;
                }
            }
            if let Some(bv) = obj.get("background") {
                background = Some(parse_background_hint(bv, op)?);
            } else if op == TurnOp::Background {
                return Err("Missing background activity metadata");
            }
        }
        "read_receipt" => {
            if op_str != "viewed" {
                return Err("Invalid read receipt op");
            }
            if expected_generation.is_none() {
                return Err("Missing expected generation");
            }
            if let Some(v) = obj.get("completion_id") {
                let s = v.as_str().filter(|s| is_hex_lower(s, 64)).ok_or("Invalid completion identity")?;
                completion_id = Some(s.to_owned());
            }
            if let Some(v) = obj.get("surface") {
                rr_surface = Some(
                    v.as_str()
                        .and_then(ReadReceiptSurface::parse)
                        .ok_or("Invalid read receipt surface")?,
                );
            }
            if let Some(rs) = rr_surface
                && let Some(ss) = raw_surface
                && ss != ClientSurface::from(rs)
            {
                return Err("Conflicting read receipt surface");
            }
            if rr_surface == Some(ReadReceiptSurface::Desktop) {
                if raw_tty.is_some() {
                    return Err("Desktop read receipt cannot specify terminal tty");
                }
                if process_id.is_some() || process_instance.is_some() {
                    return Err("Desktop read receipt cannot specify terminal process");
                }
            }
        }
        _ => return Err("Unsupported event kind"),
    }

    // Authority checks
    let is_passive = passive || readonly_order;
    let eff_interaction = if let Some(op) = turn_op {
        let hint = effective_interaction_hint(op, attention, raw_interaction.as_ref(), is_passive, false);
        if is_passive && let Some(ref h) = hint {
            return Err(if h.op == InteractionOp::Snapshot {
                "Invalid interaction snapshot"
            } else {
                "Passive event cannot modify interactions"
            });
        }
        if hint.as_ref().is_some_and(|h| h.op == InteractionOp::Snapshot) {
            return Err(if is_extension {
                "Invalid generic event"
            } else {
                "Invalid interaction snapshot"
            });
        }
        hint
    } else {
        None
    };

    if is_extension {
        if host_session_id.is_some() || process_id.is_some() || process_instance.is_some() || group_label.is_some() {
            return Err("Invalid generic event");
        }
        if via == EventVia::Desktop {
            if kind != "read_receipt" {
                return Err("Invalid event source context");
            }
        } else if via != EventVia::Connector {
            return Err("Invalid event source context");
        } else {
            if matches!(kind, "workspace" | "read_receipt") {
                return Err("Invalid generic event");
            }
            if kind == "session" {
                if !matches!(sess_op, Some(SessionOp::Presence | SessionOp::End))
                    || sess_mode.is_some()
                    || require_existing
                {
                    return Err("Invalid generic event");
                }
            } else if kind == "turn"
                && (matches!(turn_op, Some(TurnOp::Resume | TurnOp::Background))
                    || matches!(failure, Some(FailureKind::RateLimit | FailureKind::AdapterFailed))
                    || obj.contains_key("order")
                    || obj.contains_key("background")
                    || obj.contains_key("passive")
                    || obj.contains_key("require_existing")
                    || expected_generation.is_some()
                    || raw_interaction.as_ref().is_some_and(|h| h.provisional == Some(true)))
            {
                return Err("Invalid generic event");
            }
        }
        if (kind == "read_receipt" || (kind == "session" && sess_op == Some(SessionOp::End)))
            && let Some(t) = raw_tty
            && !t.is_empty()
            && strict_proof_tty(Some(t)).is_none()
        {
            return Err("Invalid terminal tty");
        }
    } else {
        let caps = caps.expect("builtin");
        if via == EventVia::Connector || !caps.platforms.contains(&platform) {
            return Err("Invalid event source context");
        }
        if via != EventVia::Hook
            && let Some(t) = raw_tty
            && !t.is_empty()
            && !is_terminal_tty(t)
        {
            return Err("Invalid terminal tty");
        }
        match via {
            EventVia::Desktop => {
                if kind != "read_receipt" {
                    return Err("Invalid event source context");
                }
            }
            EventVia::Watcher => {
                if kind != "session" || !matches!(sess_op, Some(SessionOp::Presence | SessionOp::End)) {
                    return Err("Invalid event source context");
                }
                if platform == EventPlatform::Windows {
                    if sess_op == Some(SessionOp::End) && expected_generation.is_none() {
                        return Err("Invalid expected generation");
                    }
                } else {
                    if host_session_id.is_some() || process_id.is_some() || process_instance.is_some() {
                        return Err("Invalid session hint");
                    }
                    if caps.lane == BuiltinHostLane::Antigravity {
                        validate_antigravity_watcher_session(
                            project_id,
                            task_id,
                            sess_op.expect("checked"),
                            &cwd,
                            raw_surface,
                            raw_tty,
                            expected_generation.is_some(),
                        )?;
                    }
                }
            }
            EventVia::Hook => {
                if !caps.hook_platforms.contains(&platform) || kind == "read_receipt" {
                    return Err("Invalid event source context");
                }
                if kind == "workspace" {
                    if expected_generation.is_some() || task_id == "unknown" {
                        return Err("Invalid workspace hook event");
                    }
                    validate_hook_session_hints(sess_obj, platform, caps, None)?;
                } else {
                    validate_hook_session_hints(
                        sess_obj,
                        platform,
                        caps,
                        delegation.as_ref().map(|(a, o)| (a.as_str(), *o)),
                    )?;
                    match caps.lane {
                        BuiltinHostLane::Codex => {
                            validate_codex_hook(
                                task_id,
                                timestamp.as_deref(),
                                raw_surface,
                                raw_tty,
                                process_instance.as_deref(),
                                delegation.as_ref().map(|(_, o)| *o),
                                now_ms,
                            )?;
                        }
                        BuiltinHostLane::Antigravity => {
                            validate_antigravity_hook(
                                caps,
                                kind,
                                sess_op,
                                turn_op,
                                project_id,
                                task_id,
                                &cwd,
                                timestamp.as_deref(),
                                raw_surface,
                                raw_tty,
                                delegation.as_ref().map(|(_, o)| *o),
                                now_ms,
                            )?;
                        }
                        _ => {}
                    }
                    if kind == "session" {
                        let op = sess_op.expect("checked");
                        if op == SessionOp::End && task_id == "unknown" {
                            return Err("Invalid session end identity");
                        }
                        if op == SessionOp::Presence && !caps.hook_unlinked_opens_as_presence {
                            return Err("Invalid event source context");
                        }
                        if caps.hook_requires_open_mode
                            && op == SessionOp::Open
                            && matches!(sess_mode, None | Some(SessionStartMode::Compact))
                        {
                            return Err("Invalid session start metadata");
                        }
                        if expected_generation.is_some() {
                            return Err("Invalid event source context");
                        }
                    } else {
                        if expected_generation.is_some() {
                            return Err("Invalid event source context");
                        }
                        if turn_op == Some(TurnOp::Fail) && failure == Some(FailureKind::AdapterFailed) {
                            return Err("Invalid event source context");
                        }
                        if turn_op == Some(TurnOp::Fail)
                            && failure == Some(FailureKind::RateLimit)
                            && !caps.supports_hook_rate_limit
                        {
                            return Err("Invalid rate limit source");
                        }
                        if (turn_op == Some(TurnOp::Background) || background.is_some())
                            && !caps.supports_background_activities
                        {
                            return Err("Invalid background activity source");
                        }
                        if obj.contains_key("order") {
                            match caps.order_kind {
                                OrderKind::None => return Err("Invalid turn order source"),
                                OrderKind::TurnId => {
                                    if execution_seq.is_some() || unfinished || readonly_order {
                                        return Err("Invalid turn order source");
                                    }
                                }
                                OrderKind::ExecutionSeq => {
                                    if turn_id.is_some() {
                                        return Err("Invalid turn order source");
                                    }
                                }
                            }
                        }
                        if turn_id.is_some() {
                            let ts = parse_timestamp_ms(timestamp.as_deref());
                            if timestamp.is_none() || ts <= 0 || ts > now_ms + 5000 {
                                return Err("Invalid turn order timestamp");
                            }
                        }
                        if execution_seq.is_some() {
                            let ts = parse_timestamp_ms(timestamp.as_deref());
                            if timestamp.is_none() || ts <= 0 || ts > now_ms + 5000 {
                                return Err("Invalid execution order timestamp");
                            }
                        }
                        if turn_op == Some(TurnOp::Resume)
                            && (caps.order_kind != OrderKind::TurnId || turn_id.is_none())
                        {
                            return Err("Resume requires turn identity");
                        }
                    }
                }
            }
            EventVia::Connector | EventVia::Metadata => unreachable!("checked above"),
        }
    }

    let policy = build_policy_facts(caps, kind, op_str, via, platform, project_id, task_id, sess_scope, &cwd);
    let nano_ts = normalize_nano_iso(timestamp.as_deref()).unwrap_or_default();
    let base = BaseObservation {
        agent: agent.to_owned(),
        task_id: task_id.to_owned(),
        project_id: project_id.to_owned(),
        platform,
        via,
        timestamp,
        nano_ts,
        policy,
    };
    let norm_tty = |surface: Option<ClientSurface>, raw: Option<&str>| {
        if is_extension {
            if surface == Some(ClientSurface::Terminal) {
                strict_proof_tty(raw).unwrap_or_default()
            } else {
                String::new()
            }
        } else {
            wire_tty(raw)
        }
    };

    Ok(match kind {
        "session" => {
            let op = sess_op.expect("checked");
            let tty = if op == SessionOp::End && is_extension {
                strict_proof_tty(raw_tty).unwrap_or_default()
            } else {
                norm_tty(raw_surface, raw_tty)
            };
            EventObservation::Session(Box::new(SessionObservation {
                base,
                op,
                scope: sess_scope,
                mode: sess_mode,
                require_existing,
                backfill: false,
                expected_generation,
                project_name,
                cwd,
                authoritative_workspace: false,
                sidebar_project_id: None,
                surface: raw_surface,
                tty,
                host_session_id,
                process_id,
                process_instance,
                group_label,
                delegation,
            }))
        }
        "workspace" => EventObservation::Workspace(Box::new(WorkspaceObservation {
            base,
            op: ws_op.expect("checked"),
            target_project_id: ws_obj
                .and_then(|w| w.get("project_id"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            project_name,
            cwd,
            surface: raw_surface,
            tty: wire_tty(raw_tty),
            host_session_id,
            process_id,
            process_instance,
        })),
        "turn" => EventObservation::Turn(Box::new(TurnObservation {
            base,
            op: turn_op.expect("checked"),
            attention,
            interaction: eff_interaction,
            failure,
            failure_code,
            passive: is_passive,
            require_existing,
            backfill: false,
            completion_id,
            expected_generation,
            turn_id,
            execution_seq,
            unfinished,
            readonly_order,
            background,
            project_name,
            cwd,
            authoritative_workspace: false,
            sidebar_project_id: None,
            surface: raw_surface,
            tty: norm_tty(raw_surface, raw_tty),
            host_session_id,
            process_id,
            process_instance,
            group_label,
            delegation,
        })),
        "read_receipt" => {
            let proof = ViewProof::ObservedSurface {
                surface: rr_surface,
                tty: strict_proof_tty(raw_tty),
                host_session_id: if is_extension { None } else { host_session_id.clone() },
                process_id,
                process_instance,
            };
            EventObservation::ReadReceipt(Box::new(ReadReceiptObservation {
                base,
                expected_generation: expected_generation.unwrap_or_default(),
                completion_id,
                surface: rr_surface,
                tty: strict_proof_tty(raw_tty).unwrap_or_default(),
                host_session_id,
                project_name,
                proof,
            }))
        }
        _ => unreachable!(),
    })
}

fn validate_codex_hook(
    task_id: &str,
    timestamp: Option<&str>,
    surface: Option<ClientSurface>,
    tty: Option<&str>,
    instance: Option<&str>,
    delegation: Option<DelegationOrigin>,
    now_ms: i64,
) -> Result<(), &'static str> {
    if !is_uuid_lower(task_id) || !has_bounded_timestamp(timestamp, now_ms) {
        return Err("Invalid Codex hook");
    }
    match surface {
        Some(ClientSurface::Terminal) => {
            if !tty.is_some_and(is_strict_tty) || instance.is_none() || delegation.is_some() {
                return Err("Invalid Codex hook");
            }
        }
        Some(ClientSurface::Desktop) => {
            if tty.is_some_and(|t| !t.is_empty()) || instance.is_some() || delegation.is_some() {
                return Err("Invalid Codex hook");
            }
        }
        Some(ClientSurface::Unknown) => {
            if tty.is_some_and(|t| !t.is_empty())
                || instance.is_some()
                || delegation != Some(DelegationOrigin::AgentExecutor)
            {
                return Err("Invalid Codex hook");
            }
        }
        None => return Err("Invalid Codex hook"),
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn validate_antigravity_watcher_session(
    project_id: &str,
    task_id: &str,
    op: SessionOp,
    cwd: &str,
    surface: Option<ClientSurface>,
    tty: Option<&str>,
    has_expected_gen: bool,
) -> Result<(), &'static str> {
    if project_id == ANTIGRAVITY_APP_PROJECT_ID {
        if !is_valid_antigravity_process_task_id(task_id) || !cwd.is_empty() || tty.is_some_and(|t| !t.is_empty()) {
            return Err("Invalid Antigravity event");
        }
        if op == SessionOp::Presence && surface != Some(ClientSurface::Desktop) {
            return Err("Invalid Antigravity event");
        }
        if op == SessionOp::End && surface.is_some() {
            return Err("Invalid Antigravity event");
        }
        return Ok(());
    }
    if op != SessionOp::End || !is_antigravity_conversation_id(task_id) || !has_expected_gen || !cwd.is_empty() {
        return Err("Invalid Antigravity event");
    }
    let valid_surface = (surface.is_none() && tty.is_none_or(str::is_empty))
        || (surface == Some(ClientSurface::Terminal) && tty.is_some_and(is_strict_tty));
    if valid_surface { Ok(()) } else { Err("Invalid Antigravity event") }
}

#[allow(clippy::too_many_arguments)]
fn validate_antigravity_hook(
    caps: &BuiltinHostSpec,
    kind: &str,
    sess_op: Option<SessionOp>,
    turn_op: Option<TurnOp>,
    project_id: &str,
    task_id: &str,
    cwd: &str,
    timestamp: Option<&str>,
    surface: Option<ClientSurface>,
    tty: Option<&str>,
    delegation: Option<DelegationOrigin>,
    now_ms: i64,
) -> Result<(), &'static str> {
    if project_id == ANTIGRAVITY_APP_PROJECT_ID
        || !is_antigravity_conversation_id(task_id)
        || (project_id == caps.unlinked_project_id && !cwd.is_empty())
        || !has_bounded_timestamp(timestamp, now_ms)
    {
        return Err("Invalid Antigravity event");
    }
    let delegated_fail = kind == "turn"
        && turn_op == Some(TurnOp::Fail)
        && surface == Some(ClientSurface::Unknown)
        && tty.is_none_or(str::is_empty)
        && delegation == Some(DelegationOrigin::AgentExecutor);
    if !delegated_fail {
        match surface {
            Some(ClientSurface::Terminal) => {
                if !tty.is_some_and(is_strict_tty) {
                    return Err("Invalid Antigravity event");
                }
            }
            Some(ClientSurface::Desktop) => {
                if tty.is_some_and(|t| !t.is_empty()) {
                    return Err("Invalid Antigravity event");
                }
            }
            _ => return Err("Invalid Antigravity event"),
        }
    }
    if kind == "session" {
        if sess_op == Some(SessionOp::Presence) && project_id != caps.unlinked_project_id {
            return Err("Invalid Antigravity event");
        }
        if sess_op == Some(SessionOp::Open) && project_id == caps.unlinked_project_id {
            return Err("Invalid Antigravity event");
        }
        if matches!(sess_op, Some(SessionOp::End | SessionOp::Refresh)) {
            return Err("Invalid Antigravity event");
        }
    }
    Ok(())
}
