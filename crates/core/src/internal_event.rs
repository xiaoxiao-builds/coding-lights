//! Strongly typed in-process events produced by trusted Rust collectors and desktop
//! read-receipt acknowledgements. Converts directly into `EventObservation` without
//! round-tripping through untyped `serde_json::Value`.

use crate::hosts::{
    builtin_host_by_id, is_antigravity_conversation_id, is_hex_lower,
    is_reserved_presence_project_id, is_unlinked_project_id, is_uuid_lower,
    is_valid_antigravity_process_task_id, valid_host_session_id, BuiltinHostLane, BuiltinHostSpec,
    ToolRegistry,
};
use crate::ingress::{
    build_policy_facts, is_posix_absolute_path, is_strict_tty, is_terminal_tty,
    strict_proof_tty, valid_str, wire_tty,
};
use crate::interactions::effective_interaction_hint;
use crate::model::{
    BaseObservation, EventObservation, PresentationObservation, ReadReceiptObservation,
    SessionObservation, TurnObservation, ViewProof, WorkspaceMetadataObservation,
};
use crate::time_util::{has_explicit_tz_suffix, normalize_nano_iso, parse_timestamp_ms};
use crate::types::{
    AttentionKind, ClientSurface, ConversationPresentation, DelegationOrigin, EventPlatform,
    EventVia, InteractionHint, InteractionOp, PresenceScope, PresentationOp, ReadReceiptSurface,
    SessionOp, TurnOp, ANTIGRAVITY_APP_PROJECT_ID,
};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InternalWorkspace {
    pub project_name: Option<String>,
    pub cwd: String,
    pub authoritative: bool,
    pub sidebar_project_id: Option<Option<String>>,
}

impl InternalWorkspace {
    pub fn named(project_name: impl Into<String>, cwd: impl Into<String>) -> Self {
        Self {
            project_name: Some(project_name.into()),
            cwd: cwd.into(),
            authoritative: false,
            sidebar_project_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalPresenceEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub scope: PresenceScope,
    pub timestamp: Option<String>,
    pub workspace: InternalWorkspace,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
    pub delegation: Option<(String, DelegationOrigin)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalSessionEndEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub expected_generation: Option<String>,
    pub backfill: bool,
    pub timestamp: Option<String>,
    pub surface: Option<ClientSurface>,
    pub tty: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalTurnBeginEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub expected_generation: Option<String>,
    pub timestamp: Option<String>,
    pub workspace: InternalWorkspace,
    pub surface: Option<ClientSurface>,
    pub snapshot_interaction: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalTurnAttentionEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub attention: AttentionKind,
    pub expected_generation: Option<String>,
    pub timestamp: Option<String>,
    pub workspace: InternalWorkspace,
    pub surface: Option<ClientSurface>,
    pub snapshot_interaction: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalTurnReplyBackfillEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub completion_id: String,
    pub expected_generation: Option<String>,
    pub timestamp: String,
    pub workspace: InternalWorkspace,
    pub surface: Option<ClientSurface>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalTurnIdleEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub expected_generation: Option<String>,
    pub timestamp: Option<String>,
    pub surface: Option<ClientSurface>,
    pub snapshot_interaction: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalReadReceiptEvent {
    pub via: EventVia,
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub expected_generation: String,
    pub completion_id: Option<String>,
    pub surface: ReadReceiptSurface,
    pub tty: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalPresentationEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub expected_generation: String,
    pub host_session_id: Option<String>,
    pub timestamp: Option<String>,
    pub conversation: Option<ConversationPresentation>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InternalWorkspaceMetadataEvent {
    pub agent: String,
    pub platform: EventPlatform,
    pub project_id: String,
    pub task_id: String,
    pub expected_generation: String,
    /// `Some((target_project_id, target_project_name, target_cwd))` for authoritative
    /// assign/unlink (requires `caps.supports_authoritative_workspace`).
    pub target_workspace: Option<(String, String, String)>,
    /// `Some(Some(uuid))` sets, `Some(None)` clears, `None` leaves unchanged
    /// (requires `caps.supports_sidebar_project`).
    pub sidebar_project_id: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InternalEvent {
    Presence(InternalPresenceEvent),
    SessionEnd(InternalSessionEndEvent),
    TurnBegin(InternalTurnBeginEvent),
    TurnAttention(InternalTurnAttentionEvent),
    TurnReplyBackfill(InternalTurnReplyBackfillEvent),
    TurnIdle(InternalTurnIdleEvent),
    ReadReceiptViewed(InternalReadReceiptEvent),
    Presentation(InternalPresentationEvent),
    WorkspaceMetadata(InternalWorkspaceMetadataEvent),
}

fn validate_common_ids(
    agent: &str,
    project_id: &str,
    task_id: &str,
    registry: &ToolRegistry,
) -> Result<Option<&'static BuiltinHostSpec>, &'static str> {
    if project_id.is_empty() || task_id.is_empty() || agent.is_empty() {
        return Err("Missing required event fields");
    }
    if !valid_str(project_id, 256, true, false)
        || !valid_str(task_id, 256, true, false)
        || !valid_str(agent, 64, true, false)
    {
        return Err("Event identity field is too long");
    }
    if registry.resolve(agent).is_none_or(|t| t.id != agent) {
        return Err("Unsupported event agent");
    }
    Ok(builtin_host_by_id(agent))
}

fn validate_optional_ts(ts: Option<&str>) -> Result<String, &'static str> {
    match ts {
        None => Ok(String::new()),
        Some(s) => {
            if !valid_str(s, 128, true, false) {
                return Err("Invalid event timestamp");
            }
            normalize_nano_iso(Some(s)).ok_or("Invalid event timestamp")
        }
    }
}

fn validate_bounded_ts(ts: &str, now_ms: i64) -> Result<String, &'static str> {
    let nano = validate_optional_ts(Some(ts))?;
    if !has_explicit_tz_suffix(ts) {
        return Err("Invalid backfill timestamp");
    }
    let ms = parse_timestamp_ms(Some(ts));
    if ms <= 0 || ms > now_ms + 5000 {
        return Err("Invalid backfill timestamp");
    }
    Ok(nano)
}

fn validate_generation(gen_opt: Option<&str>) -> Result<(), &'static str> {
    if let Some(g) = gen_opt
        && !is_hex_lower(g, 32)
    {
        return Err("Invalid expected generation");
    }
    Ok(())
}

fn validate_workspace(
    ws: &InternalWorkspace,
    caps: Option<&BuiltinHostSpec>,
    project_id: &str,
) -> Result<(), &'static str> {
    if let Some(ref name) = ws.project_name
        && !valid_str(name, 512, false, false)
    {
        return Err("Invalid workspace project_name");
    }
    if !valid_str(&ws.cwd, 4096, false, false) {
        return Err("Invalid workspace cwd");
    }
    if let Some(ref sb_opt) = ws.sidebar_project_id {
        let ok = caps.is_some_and(|c| c.supports_sidebar_project)
            && sb_opt.as_deref().is_none_or(is_uuid_lower);
        if !ok {
            return Err("Invalid sidebar project identity");
        }
    }
    if ws.authoritative {
        let Some(c) = caps.filter(|c| c.supports_authoritative_workspace) else {
            return Err("Authoritative workspace not supported for agent");
        };
        if !ws
            .project_name
            .as_deref()
            .is_some_and(|n| valid_str(n, 128, true, true))
        {
            return Err("Invalid authoritative workspace assignment");
        }
        if project_id == c.unlinked_project_id {
            if !ws.cwd.is_empty() {
                return Err("Invalid authoritative workspace unlink");
            }
        } else {
            if is_unlinked_project_id(project_id) || is_reserved_presence_project_id(project_id) {
                return Err("Invalid authoritative workspace project_id");
            }
            if !is_posix_absolute_path(&ws.cwd) {
                return Err("Invalid authoritative workspace cwd");
            }
        }
    }
    Ok(())
}

fn validate_tty_opt(tty: Option<&str>) -> Result<(), &'static str> {
    if let Some(t) = tty {
        if !valid_str(t, 70, false, false) {
            return Err("Invalid terminal tty");
        }
        let stripped = t.strip_prefix("/dev/").unwrap_or(t);
        if stripped.len() > 64 || (!t.is_empty() && !is_terminal_tty(t)) {
            return Err("Invalid terminal tty");
        }
    }
    Ok(())
}

fn validate_presentation(
    conv: &ConversationPresentation,
    caps: &BuiltinHostSpec,
    expected_host_id: Option<&str>,
) -> Result<(), &'static str> {
    if conv.id.is_empty()
        || expected_host_id.is_some_and(|e| e != conv.id)
        || !valid_host_session_id(caps, &conv.id)
    {
        return Err("Invalid conversation metadata");
    }
    if caps.title_only_presentation
        && (conv.parent_id.is_some() || conv.parent_title.is_some() || conv.relation.is_some())
    {
        return Err("Invalid conversation metadata");
    }
    if conv.title.is_none() && conv.parent_id.is_none() {
        return Err("Invalid conversation metadata");
    }
    if let Some(ref title) = conv.title
        && !valid_str(title, 128, true, true)
    {
        return Err("Invalid conversation metadata");
    }
    if let Some(ref parent_title) = conv.parent_title
        && !valid_str(parent_title, 128, true, true)
    {
        return Err("Invalid conversation metadata");
    }
    if conv.parent_id.is_some() != conv.relation.is_some()
        || (conv.parent_title.is_some() && conv.parent_id.is_none())
    {
        return Err("Invalid conversation metadata");
    }
    if let Some(ref pid) = conv.parent_id
        && (!valid_host_session_id(caps, pid) || pid == &conv.id)
    {
        return Err("Invalid conversation metadata");
    }
    Ok(())
}

fn build_snapshot_interaction(
    op: TurnOp,
    attention: Option<AttentionKind>,
    snapshot: bool,
    caps: &BuiltinHostSpec,
) -> Result<Option<InteractionHint>, &'static str> {
    let auth_watcher = caps.allows_authoritative_watcher_backfill;
    let raw = if snapshot {
        if !auth_watcher {
            return Err("Invalid interaction snapshot");
        }
        Some(InteractionHint {
            op: InteractionOp::Snapshot,
            kind: attention,
            key: None,
            fallback_key: None,
            scope: None,
            blocking: None,
            provisional: None,
            reusable: None,
        })
    } else {
        None
    };
    Ok(effective_interaction_hint(
        op,
        attention,
        raw.as_ref(),
        false,
        auth_watcher,
    ))
}

impl InternalEvent {
    pub fn into_observation(
        self,
        registry: &ToolRegistry,
        now_ms: i64,
    ) -> Result<EventObservation, &'static str> {
        match self {
            InternalEvent::Presence(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid event source context")?;
                if !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                let nano_ts = validate_optional_ts(ev.timestamp.as_deref())?;
                validate_workspace(&ev.workspace, Some(caps), &ev.project_id)?;
                if ev.workspace.authoritative {
                    return Err("Invalid authoritative workspace metadata");
                }
                validate_tty_opt(ev.tty.as_deref())?;
                if let Some((ref orch, origin)) = ev.delegation
                    && (origin != DelegationOrigin::AgentExecutor
                        || registry.resolve(orch).is_none_or(|t| t.id != *orch)
                        || orch == &ev.agent)
                {
                    return Err("Invalid delegation metadata");
                }
                if ev.platform == EventPlatform::Macos
                    && caps.lane == BuiltinHostLane::Antigravity
                    && (ev.project_id != ANTIGRAVITY_APP_PROJECT_ID
                        || !is_valid_antigravity_process_task_id(&ev.task_id)
                        || !ev.workspace.cwd.is_empty()
                        || ev.workspace.sidebar_project_id.is_some()
                        || ev.tty.as_deref().is_some_and(|t| !t.is_empty())
                        || ev.surface != Some(ClientSurface::Desktop))
                {
                    return Err("Invalid Antigravity event");
                }
                let policy = build_policy_facts(
                    Some(caps),
                    "session",
                    "presence",
                    EventVia::Watcher,
                    ev.platform,
                    &ev.project_id,
                    &ev.task_id,
                    Some(ev.scope),
                    &ev.workspace.cwd,
                );
                let tty = wire_tty(ev.tty.as_deref());
                Ok(EventObservation::Session(Box::new(SessionObservation {
                    base: BaseObservation {
                        agent: ev.agent,
                        task_id: ev.task_id,
                        project_id: ev.project_id,
                        platform: ev.platform,
                        via: EventVia::Watcher,
                        timestamp: ev.timestamp,
                        nano_ts,
                        policy,
                    },
                    op: SessionOp::Presence,
                    scope: Some(ev.scope),
                    mode: None,
                    require_existing: false,
                    backfill: false,
                    expected_generation: None,
                    project_name: ev.workspace.project_name,
                    cwd: ev.workspace.cwd,
                    authoritative_workspace: false,
                    sidebar_project_id: ev.workspace.sidebar_project_id,
                    surface: ev.surface,
                    tty,
                    host_session_id: None,
                    process_id: None,
                    process_instance: None,
                    group_label: None,
                    delegation: ev.delegation,
                })))
            }
            InternalEvent::SessionEnd(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid event source context")?;
                if !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                let nano_ts = validate_optional_ts(ev.timestamp.as_deref())?;
                validate_generation(ev.expected_generation.as_deref())?;
                validate_tty_opt(ev.tty.as_deref())?;
                if ev.platform == EventPlatform::Windows {
                    if ev.backfill {
                        return Err("Invalid event source context");
                    }
                    if ev.expected_generation.is_none() {
                        return Err("Invalid expected generation");
                    }
                } else {
                    if ev.backfill
                        && !(caps.supports_cold_boot_watcher_backfill
                            || caps.allows_authoritative_watcher_backfill)
                    {
                        return Err("Invalid backfill source");
                    }
                    if caps.lane == BuiltinHostLane::Antigravity {
                        if ev.project_id == ANTIGRAVITY_APP_PROJECT_ID {
                            if !is_valid_antigravity_process_task_id(&ev.task_id)
                                || ev.tty.as_deref().is_some_and(|t| !t.is_empty())
                                || ev.surface.is_some()
                            {
                                return Err("Invalid Antigravity event");
                            }
                        } else {
                            let valid_surface = (ev.surface.is_none()
                                && ev.tty.as_deref().is_none_or(str::is_empty))
                                || (ev.surface == Some(ClientSurface::Terminal)
                                    && ev.tty.as_deref().is_some_and(is_strict_tty));
                            if !is_antigravity_conversation_id(&ev.task_id)
                                || ev.expected_generation.is_none()
                                || !valid_surface
                            {
                                return Err("Invalid Antigravity event");
                            }
                        }
                    }
                }
                let policy = build_policy_facts(
                    Some(caps),
                    "session",
                    "end",
                    EventVia::Watcher,
                    ev.platform,
                    &ev.project_id,
                    &ev.task_id,
                    None,
                    "",
                );
                let tty = wire_tty(ev.tty.as_deref());
                Ok(EventObservation::Session(Box::new(SessionObservation {
                    base: BaseObservation {
                        agent: ev.agent,
                        task_id: ev.task_id,
                        project_id: ev.project_id,
                        platform: ev.platform,
                        via: EventVia::Watcher,
                        timestamp: ev.timestamp,
                        nano_ts,
                        policy,
                    },
                    op: SessionOp::End,
                    scope: None,
                    mode: None,
                    require_existing: false,
                    backfill: ev.backfill,
                    expected_generation: ev.expected_generation,
                    project_name: None,
                    cwd: String::new(),
                    authoritative_workspace: false,
                    sidebar_project_id: None,
                    surface: ev.surface,
                    tty,
                    host_session_id: None,
                    process_id: None,
                    process_instance: None,
                    group_label: None,
                    delegation: None,
                })))
            }
            InternalEvent::TurnBegin(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid event source context")?;
                if ev.platform != EventPlatform::Macos || !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                let nano_ts = validate_optional_ts(ev.timestamp.as_deref())?;
                validate_generation(ev.expected_generation.as_deref())?;
                validate_workspace(&ev.workspace, Some(caps), &ev.project_id)?;
                if ev.workspace.authoritative
                    && !(caps.allows_authoritative_watcher_backfill
                        && ev.expected_generation.is_none())
                {
                    return Err("Invalid authoritative workspace metadata");
                }
                if caps.lane == BuiltinHostLane::Antigravity {
                    if ev.project_id == ANTIGRAVITY_APP_PROJECT_ID
                        || !is_antigravity_conversation_id(&ev.task_id)
                        || ev.surface != Some(ClientSurface::Desktop)
                    {
                        return Err("Invalid Antigravity event");
                    }
                    let unlinked = ev.project_id == caps.unlinked_project_id;
                    if ev.expected_generation.is_none() {
                        if if unlinked {
                            !ev.workspace.cwd.is_empty()
                        } else {
                            !is_posix_absolute_path(&ev.workspace.cwd)
                        } {
                            return Err("Invalid Antigravity event");
                        }
                    } else if !ev.workspace.cwd.is_empty() {
                        return Err("Invalid Antigravity event");
                    }
                }
                let interaction = build_snapshot_interaction(
                    TurnOp::Begin,
                    None,
                    ev.snapshot_interaction,
                    caps,
                )?;
                Ok(build_turn_observation(
                    caps,
                    ev.agent,
                    ev.task_id,
                    ev.project_id,
                    ev.platform,
                    ev.timestamp,
                    nano_ts,
                    TurnOp::Begin,
                    "begin",
                    None,
                    interaction,
                    false,
                    None,
                    ev.expected_generation,
                    ev.workspace,
                    ev.surface,
                ))
            }
            InternalEvent::TurnAttention(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid event source context")?;
                if ev.platform != EventPlatform::Macos || !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                let nano_ts = validate_optional_ts(ev.timestamp.as_deref())?;
                validate_generation(ev.expected_generation.as_deref())?;
                validate_workspace(&ev.workspace, Some(caps), &ev.project_id)?;
                if ev.workspace.authoritative
                    && !(caps.allows_authoritative_watcher_backfill
                        && ev.expected_generation.is_none())
                {
                    return Err("Invalid authoritative workspace metadata");
                }
                if caps.lane == BuiltinHostLane::Antigravity {
                    let unlinked = ev.project_id == caps.unlinked_project_id;
                    let bad_cwd = if unlinked {
                        !ev.workspace.cwd.is_empty()
                    } else {
                        !ev.workspace.cwd.is_empty() && !is_posix_absolute_path(&ev.workspace.cwd)
                    };
                    if ev.project_id == ANTIGRAVITY_APP_PROJECT_ID
                        || !is_antigravity_conversation_id(&ev.task_id)
                        || ev.surface != Some(ClientSurface::Desktop)
                        || bad_cwd
                    {
                        return Err("Invalid Antigravity event");
                    }
                }
                let interaction = build_snapshot_interaction(
                    TurnOp::Attention,
                    Some(ev.attention),
                    ev.snapshot_interaction,
                    caps,
                )?;
                Ok(build_turn_observation(
                    caps,
                    ev.agent,
                    ev.task_id,
                    ev.project_id,
                    ev.platform,
                    ev.timestamp,
                    nano_ts,
                    TurnOp::Attention,
                    "attention",
                    Some(ev.attention),
                    interaction,
                    false,
                    None,
                    ev.expected_generation,
                    ev.workspace,
                    ev.surface,
                ))
            }
            InternalEvent::TurnReplyBackfill(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid event source context")?;
                if ev.platform != EventPlatform::Macos || !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                if !(caps.supports_cold_boot_watcher_backfill
                    || caps.allows_authoritative_watcher_backfill)
                {
                    return Err("Invalid backfill source");
                }
                if !is_hex_lower(&ev.completion_id, 64) {
                    return Err("Invalid completion identity");
                }
                let nano_ts = validate_bounded_ts(&ev.timestamp, now_ms)?;
                validate_generation(ev.expected_generation.as_deref())?;
                validate_workspace(&ev.workspace, Some(caps), &ev.project_id)?;
                if ev.workspace.authoritative && !caps.allows_authoritative_watcher_backfill {
                    return Err("Invalid authoritative workspace metadata");
                }
                if caps.lane == BuiltinHostLane::Antigravity {
                    let unlinked = ev.project_id == caps.unlinked_project_id;
                    let bad_cwd = if unlinked {
                        !ev.workspace.cwd.is_empty()
                    } else {
                        !is_posix_absolute_path(&ev.workspace.cwd)
                    };
                    if ev.project_id == ANTIGRAVITY_APP_PROJECT_ID
                        || !is_antigravity_conversation_id(&ev.task_id)
                        || ev.surface != Some(ClientSurface::Desktop)
                        || bad_cwd
                    {
                        return Err("Invalid Antigravity event");
                    }
                }
                Ok(build_turn_observation(
                    caps,
                    ev.agent,
                    ev.task_id,
                    ev.project_id,
                    ev.platform,
                    Some(ev.timestamp),
                    nano_ts,
                    TurnOp::Reply,
                    "reply",
                    None,
                    None,
                    true,
                    Some(ev.completion_id),
                    ev.expected_generation,
                    ev.workspace,
                    ev.surface,
                ))
            }
            InternalEvent::TurnIdle(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid event source context")?;
                if ev.platform != EventPlatform::Macos || !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                let nano_ts = validate_optional_ts(ev.timestamp.as_deref())?;
                validate_generation(ev.expected_generation.as_deref())?;
                if caps.lane == BuiltinHostLane::Antigravity
                    && (ev.project_id == ANTIGRAVITY_APP_PROJECT_ID
                        || !is_antigravity_conversation_id(&ev.task_id)
                        || ev.surface != Some(ClientSurface::Desktop)
                        || ev.expected_generation.is_none())
                {
                    return Err("Invalid Antigravity event");
                }
                let interaction = build_snapshot_interaction(
                    TurnOp::Idle,
                    None,
                    ev.snapshot_interaction,
                    caps,
                )?;
                Ok(build_turn_observation(
                    caps,
                    ev.agent,
                    ev.task_id,
                    ev.project_id,
                    ev.platform,
                    ev.timestamp,
                    nano_ts,
                    TurnOp::Idle,
                    "idle",
                    None,
                    interaction,
                    false,
                    None,
                    ev.expected_generation,
                    InternalWorkspace::default(),
                    ev.surface,
                ))
            }
            InternalEvent::ReadReceiptViewed(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?;
                let is_extension = caps.is_none();
                validate_generation(Some(&ev.expected_generation))?;
                if let Some(ref cid) = ev.completion_id
                    && !is_hex_lower(cid, 64)
                {
                    return Err("Invalid completion identity");
                }
                if ev.surface == ReadReceiptSurface::Desktop && ev.tty.is_some() {
                    return Err("Desktop read receipt cannot specify terminal tty");
                }
                validate_tty_opt(ev.tty.as_deref())?;
                if is_extension {
                    if ev.via != EventVia::Desktop {
                        return Err("Invalid event source context");
                    }
                    if let Some(ref t) = ev.tty
                        && !t.is_empty()
                        && strict_proof_tty(Some(t)).is_none()
                    {
                        return Err("Invalid terminal tty");
                    }
                } else {
                    let c = caps.expect("builtin");
                    if !c.platforms.contains(&ev.platform) {
                        return Err("Invalid event source context");
                    }
                    match ev.via {
                        EventVia::Desktop => {}
                        EventVia::Metadata => {
                            if ev.platform != EventPlatform::Macos
                                || c.desktop_read_receipt_via_watcher
                                || ev.surface != ReadReceiptSurface::Desktop
                            {
                                return Err("Invalid acknowledgement source");
                            }
                        }
                        EventVia::Watcher => {
                            if ev.platform != EventPlatform::Macos
                                || ev.surface != ReadReceiptSurface::Desktop
                            {
                                return Err("Invalid acknowledgement source");
                            }
                        }
                        _ => return Err("Invalid acknowledgement source"),
                    }
                }
                let policy = build_policy_facts(
                    caps,
                    "read_receipt",
                    "viewed",
                    ev.via,
                    ev.platform,
                    &ev.project_id,
                    &ev.task_id,
                    None,
                    "",
                );
                let proof = if caps.is_some_and(|c| c.lane == BuiltinHostLane::Codex)
                    && ev.via == EventVia::Watcher
                    && ev.surface == ReadReceiptSurface::Desktop
                    && let Some(ref cid) = ev.completion_id
                {
                    ViewProof::ExactResult {
                        completion_id: cid.clone(),
                    }
                } else {
                    ViewProof::ObservedSurface {
                        surface: Some(ev.surface),
                        tty: strict_proof_tty(ev.tty.as_deref()),
                        host_session_id: None,
                        process_id: None,
                        process_instance: None,
                    }
                };
                Ok(EventObservation::ReadReceipt(Box::new(
                    ReadReceiptObservation {
                        base: BaseObservation {
                            agent: ev.agent,
                            task_id: ev.task_id,
                            project_id: ev.project_id,
                            platform: ev.platform,
                            via: ev.via,
                            timestamp: None,
                            nano_ts: String::new(),
                            policy,
                        },
                        expected_generation: ev.expected_generation,
                        completion_id: ev.completion_id,
                        surface: Some(ev.surface),
                        tty: strict_proof_tty(ev.tty.as_deref()).unwrap_or_default(),
                        host_session_id: None,
                        project_name: None,
                        proof,
                    },
                )))
            }
            InternalEvent::Presentation(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid conversation metadata")?;
                if ev.platform != EventPlatform::Macos || !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                let nano_ts = validate_optional_ts(ev.timestamp.as_deref())?;
                if !is_hex_lower(&ev.expected_generation, 32) {
                    return Err("Invalid conversation metadata");
                }
                if caps.requires_explicit_host_session_id {
                    if !ev
                        .host_session_id
                        .as_deref()
                        .is_some_and(|h| valid_host_session_id(caps, h))
                    {
                        return Err("Invalid conversation metadata");
                    }
                } else {
                    if ev.host_session_id.is_some() {
                        return Err("Invalid conversation metadata");
                    }
                    let expected = caps
                        .hook_task_id_prefix
                        .and_then(|p| ev.task_id.strip_prefix(p))
                        .unwrap_or(&ev.task_id);
                    if let Some(ref c) = ev.conversation
                        && c.id != expected
                    {
                        return Err("Invalid conversation metadata");
                    }
                }
                if let Some(ref conv) = ev.conversation {
                    validate_presentation(conv, caps, ev.host_session_id.as_deref())?;
                }
                let op = if ev.conversation.is_some() {
                    PresentationOp::Update
                } else {
                    PresentationOp::Clear
                };
                let op_str = match op {
                    PresentationOp::Update => "update",
                    PresentationOp::Clear => "clear",
                };
                let policy = build_policy_facts(
                    Some(caps),
                    "presentation",
                    op_str,
                    EventVia::Metadata,
                    ev.platform,
                    &ev.project_id,
                    &ev.task_id,
                    None,
                    "",
                );
                Ok(EventObservation::Presentation(Box::new(
                    PresentationObservation {
                        base: BaseObservation {
                            agent: ev.agent,
                            task_id: ev.task_id,
                            project_id: ev.project_id,
                            platform: ev.platform,
                            via: EventVia::Metadata,
                            timestamp: ev.timestamp,
                            nano_ts,
                            policy,
                        },
                        op,
                        expected_generation: ev.expected_generation,
                        host_session_id: ev.host_session_id,
                        conversation: ev.conversation,
                    },
                )))
            }
            InternalEvent::WorkspaceMetadata(ev) => {
                let caps = validate_common_ids(&ev.agent, &ev.project_id, &ev.task_id, registry)?
                    .ok_or("Invalid workspace metadata")?;
                if ev.platform != EventPlatform::Macos || !caps.platforms.contains(&ev.platform) {
                    return Err("Invalid event source context");
                }
                if !is_hex_lower(&ev.expected_generation, 32) {
                    return Err("Invalid expected generation");
                }
                if ev.target_workspace.is_none() && ev.sidebar_project_id.is_none() {
                    return Err("Invalid workspace metadata");
                }
                if let Some((ref target_pid, ref target_name, ref target_cwd)) = ev.target_workspace
                {
                    if !caps.supports_authoritative_workspace {
                        return Err("Authoritative workspace not supported for agent");
                    }
                    if !valid_str(target_pid, 256, true, true)
                        || is_reserved_presence_project_id(target_pid)
                        || !valid_str(target_name, 128, true, true)
                        || !valid_str(target_cwd, 4096, false, false)
                    {
                        return Err("Invalid authoritative workspace assignment");
                    }
                    if target_pid == caps.unlinked_project_id {
                        if !target_cwd.is_empty() {
                            return Err("Invalid authoritative workspace unlink");
                        }
                    } else if is_unlinked_project_id(target_pid)
                        || !is_posix_absolute_path(target_cwd)
                    {
                        return Err("Invalid authoritative workspace cwd");
                    }
                }
                if let Some(ref sb_opt) = ev.sidebar_project_id {
                    let ok = caps.supports_sidebar_project
                        && sb_opt.as_deref().is_none_or(is_uuid_lower);
                    if !ok {
                        return Err("Invalid sidebar project identity");
                    }
                }
                let op_str = match ev.target_workspace.as_ref() {
                    Some((pid, _, _)) if pid == caps.unlinked_project_id => "unlink",
                    _ => "assign",
                };
                let cwd_for_policy = ev
                    .target_workspace
                    .as_ref()
                    .map_or("", |(_, _, c)| c.as_str());
                let policy = build_policy_facts(
                    Some(caps),
                    "workspace",
                    op_str,
                    EventVia::Metadata,
                    ev.platform,
                    &ev.project_id,
                    &ev.task_id,
                    None,
                    cwd_for_policy,
                );
                Ok(EventObservation::WorkspaceMetadata(Box::new(
                    WorkspaceMetadataObservation {
                        base: BaseObservation {
                            agent: ev.agent,
                            task_id: ev.task_id,
                            project_id: ev.project_id,
                            platform: ev.platform,
                            via: EventVia::Metadata,
                            timestamp: None,
                            nano_ts: String::new(),
                            policy,
                        },
                        expected_generation: ev.expected_generation,
                        target_workspace: ev.target_workspace,
                        sidebar_project_id: ev.sidebar_project_id,
                    },
                )))
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn build_turn_observation(
    caps: &'static BuiltinHostSpec,
    agent: String,
    task_id: String,
    project_id: String,
    platform: EventPlatform,
    timestamp: Option<String>,
    nano_ts: String,
    op: TurnOp,
    op_str: &str,
    attention: Option<AttentionKind>,
    interaction: Option<InteractionHint>,
    backfill: bool,
    completion_id: Option<String>,
    expected_generation: Option<String>,
    workspace: InternalWorkspace,
    surface: Option<ClientSurface>,
) -> EventObservation {
    let policy = build_policy_facts(
        Some(caps),
        "turn",
        op_str,
        EventVia::Watcher,
        platform,
        &project_id,
        &task_id,
        None,
        &workspace.cwd,
    );
    EventObservation::Turn(Box::new(TurnObservation {
        base: BaseObservation {
            agent,
            task_id,
            project_id,
            platform,
            via: EventVia::Watcher,
            timestamp,
            nano_ts,
            policy,
        },
        op,
        attention,
        interaction,
        failure: None,
        failure_code: None,
        passive: false,
        require_existing: false,
        backfill,
        completion_id,
        expected_generation,
        turn_id: None,
        execution_seq: None,
        unfinished: false,
        readonly_order: false,
        background: None,
        project_name: workspace.project_name,
        cwd: workspace.cwd,
        authoritative_workspace: workspace.authoritative,
        sidebar_project_id: workspace.sidebar_project_id,
        surface,
        tty: String::new(),
        host_session_id: None,
        process_id: None,
        process_instance: None,
        group_label: None,
        delegation: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingress::validate_incoming_event;
    use crate::model::Decision;
    use crate::reduce::reduce_event;
    use crate::store::CoreStore;
    use serde_json::json;

    #[test]
    fn external_http_wire_keeps_backfill_false_compat_and_rejects_backfill_true() {
        let reg = ToolRegistry::new();
        let now = 1_780_500_000_000i64;
        // Existing hook senders sending explicit `backfill: false` continue working.
        let end_false = json!({
            "kind": "session",
            "op": "end",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-1",
            "task_id": "sess-1",
            "backfill": false
        });
        let obs = validate_incoming_event(&end_false, &reg, EventPlatform::Macos, now)
            .expect("backfill:false on session/end hook must stay accepted");
        assert!(matches!(obs, EventObservation::Session(ref s) if !s.backfill));

        let reply_false = json!({
            "kind": "turn",
            "op": "reply",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-1",
            "task_id": "sess-1",
            "backfill": false
        });
        assert!(validate_incoming_event(&reply_false, &reg, EventPlatform::Macos, now).is_ok());

        // `backfill: true` remains strictly forbidden on external HTTP wire.
        let end_true = json!({
            "kind": "session",
            "op": "end",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-1",
            "task_id": "sess-1",
            "backfill": true
        });
        assert!(validate_incoming_event(&end_true, &reg, EventPlatform::Macos, now).is_err());

        let reply_true = json!({
            "kind": "turn",
            "op": "reply",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": "proj-1",
            "task_id": "sess-1",
            "backfill": true
        });
        assert!(validate_incoming_event(&reply_true, &reg, EventPlatform::Macos, now).is_err());
    }

    #[test]
    fn internal_event_differential_parity_covers_presence_attention_backfill_receipt_and_presentation() {
        let reg = ToolRegistry::new();
        let now = 1_780_500_000_000i64;
        let ts = "2026-06-01T12:00:00.000Z".to_owned();

        // 1. Presence differential check against external watcher JSON.
        let pres_json = json!({
            "kind": "session",
            "op": "presence",
            "via": "watcher",
            "agent": "codex-desktop",
            "platform": "macos",
            "project_id": "proj-diff",
            "task_id": "proc:1234",
            "scope": "project",
            "workspace": { "project_name": "DiffProj", "cwd": "/tmp/diff" },
            "session": { "surface": "desktop" }
        });
        let pres_wire = validate_incoming_event(&pres_json, &reg, EventPlatform::Macos, now)
            .expect("wire presence");
        let pres_internal = InternalEvent::Presence(InternalPresenceEvent {
            agent: "codex-desktop".to_owned(),
            platform: EventPlatform::Macos,
            project_id: "proj-diff".to_owned(),
            task_id: "proc:1234".to_owned(),
            scope: PresenceScope::Project,
            timestamp: None,
            workspace: InternalWorkspace::named("DiffProj", "/tmp/diff"),
            surface: Some(ClientSurface::Desktop),
            tty: None,
            delegation: None,
        })
        .into_observation(&reg, now)
        .expect("internal presence");
        assert_eq!(pres_wire, pres_internal);

        // 2. End-to-end reducer differential check: Codex backfill -> presentation -> exact read receipt!
        let mut store = CoreStore::default();
        let cid = "b".repeat(64);
        let tid = "22222222-2222-4222-8222-222222222222".to_owned();
        let backfill_obs = InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
            agent: "codex-desktop".to_owned(),
            platform: EventPlatform::Macos,
            project_id: "proj-diff".to_owned(),
            task_id: tid.clone(),
            completion_id: cid.clone(),
            expected_generation: None,
            timestamp: ts.clone(),
            workspace: InternalWorkspace::named("DiffProj", "/tmp/diff"),
            surface: Some(ClientSurface::Desktop),
        })
        .into_observation(&reg, now)
        .expect("backfill obs");
        let Decision::Apply { changes, .. } = reduce_event(&store, &backfill_obs, now) else {
            panic!("backfill should apply");
        };
        store.apply_changes(*changes, now);
        let generation = store.sessions.values().next().unwrap().generation.clone();
        assert_eq!(
            store.derived_signal(store.sessions.values().next().unwrap(), now).status,
            "waiting_confirm"
        );

        let pres_obs = InternalEvent::Presentation(InternalPresentationEvent {
            agent: "codex-desktop".to_owned(),
            platform: EventPlatform::Macos,
            project_id: "proj-diff".to_owned(),
            task_id: tid.clone(),
            expected_generation: generation.clone(),
            host_session_id: None,
            timestamp: None,
            conversation: Some(ConversationPresentation {
                id: tid.clone(),
                title: Some("Real Title".to_owned()),
                parent_id: None,
                parent_title: None,
                relation: None,
            }),
        })
        .into_observation(&reg, now)
        .expect("presentation obs");
        let Decision::Apply { changes, .. } = reduce_event(&store, &pres_obs, now + 10) else {
            panic!("presentation should apply");
        };
        store.apply_changes(*changes, now + 10);
        assert_eq!(store.presentations.len(), 1);
        assert!(store.clear_host_presentations("codex-desktop"));
        assert!(store.presentations.is_empty());

        let ack_obs = InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
            via: EventVia::Watcher,
            agent: "codex-desktop".to_owned(),
            platform: EventPlatform::Macos,
            project_id: "proj-diff".to_owned(),
            task_id: tid,
            expected_generation: generation,
            completion_id: Some(cid),
            surface: ReadReceiptSurface::Desktop,
            tty: None,
        })
        .into_observation(&reg, now + 20)
        .expect("ack obs");
        let Decision::Apply { changes, outcome, .. } = reduce_event(&store, &ack_obs, now + 20) else {
            panic!("exact read receipt should apply");
        };
        assert!(outcome.ok);
        store.apply_changes(*changes, now + 20);
        assert_eq!(
            store.derived_signal(store.sessions.values().next().unwrap(), now + 20).status,
            "confirmed"
        );
    }
}
