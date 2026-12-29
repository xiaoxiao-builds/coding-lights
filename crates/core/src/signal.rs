use crate::interactions::is_request_masked_by_boundary;
use crate::limits::{is_exact_open, session_has_unresolved_overflow};
use crate::model::{
    bg_session_id, BgSessionKey, FailureFact, IdleFact, Presence, ProcessBinding, ReplyFact,
    Session, ToolInfoMap, Turn,
};
use crate::types::{
    is_completion_status, is_failure_status, is_idle_status, is_running_status, status_display_text,
    status_to_color, AttentionKind, EventVia, FailureCode, FailureKind, RowKind, SignalColor,
};
use std::collections::{BTreeMap, BTreeSet};

pub struct SignalContext<'a> {
    pub bindings: &'a BTreeMap<String, ProcessBinding>,
    pub incomplete_bg_sessions: &'a BTreeSet<BgSessionKey>,
    pub bg_evidence_capacity_reached: bool,
    pub tool_info: &'a ToolInfoMap,
}

pub fn is_switch_capacity_reached(
    session: &Session,
    bindings: &BTreeMap<String, ProcessBinding>,
) -> bool {
    let Some(pid) = session.owner.process_id.as_deref() else {
        return false;
    };
    bindings
        .get(pid)
        .is_some_and(|b| b.switch_capacity_reached && b.session_key == session.key)
}

pub fn is_background_capacity_exceeded(
    session: &Session,
    incomplete_bg_sessions: &BTreeSet<BgSessionKey>,
    bg_evidence_capacity_reached: bool,
) -> bool {
    session.supports_background
        && (bg_evidence_capacity_reached
            || incomplete_bg_sessions.contains(&bg_session_id(
                &session.task_id,
                &session.agent,
                session.platform,
            )))
}

pub fn presence_status(owner_via: EventVia) -> &'static str {
    if owner_via == EventVia::Watcher {
        "idle"
    } else {
        "presence"
    }
}

pub fn presence_status_of(p: &Presence) -> &'static str {
    presence_status(p.owner_via)
}

#[derive(Debug, Clone)]
pub struct DerivedSignal {
    pub status: String,
    pub color: SignalColor,
    pub message: String,
    pub diagnostic_code: Option<String>,
    pub active_failure: Option<FailureFact>,
    pub active_reply: Option<ReplyFact>,
    pub active_idle: Option<IdleFact>,
    pub visible_approval: bool,
    pub visible_input: bool,
    pub has_error_priority: bool,
    pub reply_settling: bool,
    pub migrated_reply: Option<ReplyFact>,
}

pub fn failure_status(kind: FailureKind) -> &'static str {
    match kind {
        FailureKind::RateLimit => "rate_limit_blocked",
        FailureKind::AdapterFailed => "adapter_failed",
        FailureKind::Failed => "failed",
    }
}

pub fn migrated_unread_reply(session: &Session) -> Option<&ReplyFact> {
    let reply = session.execution.current.reply.as_ref()?;
    (reply.viewed_at_ms.is_none() && reply.origin.owner_epoch != session.owner.epoch).then_some(reply)
}

pub fn has_active_background_work(session: &Session) -> bool {
    session.background.still_running || session.background.activities.values().any(|a| a.active)
}

pub fn safe_message(
    agent: &str,
    status: &str,
    kind: RowKind,
    failure_code: Option<FailureCode>,
    tool_info: &ToolInfoMap,
) -> String {
    let label = tool_info.display_name(agent);
    let s = status.to_ascii_lowercase();
    if s == "adapter_failed" {
        return if failure_code == Some(FailureCode::UnreadUnavailable) {
            format!("{label} unread detection is unavailable. Verified activity and approval requests are still visible.")
        } else {
            format!("Cannot read current {label} tasks reliably. Check local permissions.")
        };
    }
    if kind != RowKind::Session && (s == "idle" || s == "presence") {
        return format!("{label} is open");
    }
    if is_running_status(&s) {
        return format!("{label} is running");
    }
    if is_idle_status(&s) {
        return format!("{label} is idle");
    }
    if s == "presence" {
        return format!("{label} is open");
    }
    if s == "inactive" {
        return format!("{label} session ended");
    }
    if is_completion_status(&s) {
        return "New reply".to_owned();
    }
    if s == "confirmed" {
        return "Seen".to_owned();
    }
    if s == "waiting_input" {
        return format!("{label} needs input");
    }
    if s == "waiting_approval" || s == "permission_required" {
        return format!("{label} needs approval");
    }
    if s == "needs_attention" {
        return format!("{label} needs attention");
    }
    if s == "rate_limit_blocked" {
        return format!("{label} rate limit reached");
    }
    if is_failure_status(&s) {
        return format!("{label} failed");
    }
    format!("{label} {}", status_display_text(&s).to_ascii_lowercase())
}

pub fn capacity_diagnostic_message(
    agent: &str,
    code: &str,
    tool_info: &ToolInfoMap,
) -> String {
    let short = tool_info.short_label(agent);
    let display = tool_info.display_name(agent);
    if code == "session_switch_capacity" {
        format!("{short} reached the session switch limit for this process. Restart {display} to continue.")
    } else {
        format!("{short} reached the parallel monitoring limit. Close affected sessions. If the warning persists, stop all {short} activity and restart Coding Lights.")
    }
}

fn max_ts_ref<'a>(a: Option<&'a str>, b: Option<&'a str>) -> Option<&'a str> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if y > x { y } else { x }),
        (None, Some(y)) => Some(y),
        (Some(x), None) => Some(x),
        (None, None) => None,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn derive_turn_facts_signal(
    turn: &Turn,
    agent: &str,
    owner_epoch: u64,
    tool_info: &ToolInfoMap,
    background_active: bool,
    background_capacity_exceeded: bool,
    switch_capacity_reached: bool,
    overflow: bool,
) -> DerivedSignal {
    let boundary_ts = max_ts_ref(turn.began_at.as_deref(), turn.resumed_at.as_deref());
    let migrated = turn.reply.as_ref().filter(|r| {
        r.viewed_at_ms.is_none() && r.origin.owner_epoch != owner_epoch
    });
    let after = |ts: &str, bound: Option<&str>, backfill: bool| {
        backfill || bound.is_none() || ts.is_empty() || bound.is_some_and(|b| ts >= b)
    };

    let active_failure = turn
        .failed
        .as_ref()
        .filter(|f| after(&f.ts, boundary_ts, false))
        .cloned();
    let active_reply = turn
        .reply
        .as_ref()
        .filter(|r| {
            after(
                &r.occurred_at,
                if migrated.is_some() { turn.began_at.as_deref() } else { boundary_ts },
                r.backfill,
            )
        })
        .cloned();
    let active_idle = turn
        .idle
        .as_ref()
        .filter(|i| after(&i.ts, boundary_ts, false))
        .cloned();

    let reply_is_backfill = active_reply.as_ref().is_some_and(|r| r.backfill);
    let win = if let Some(ref r) = active_reply {
        Some((r.occurred_at.as_str(), r.seq))
    } else {
        active_idle.as_ref().map(|i| (i.ts.as_str(), i.seq))
    };

    let mut visible_approval = false;
    let mut visible_input = false;
    let mut check = |kind: AttentionKind,
                     blocking: bool,
                     ambiguous: bool,
                     from_watcher: bool,
                     opened_ts: Option<&str>,
                     visible_after_ms: Option<i64>,
                     seq: u64| {
        if visible_after_ms.is_some() {
            return;
        }
        if blocking
            && !ambiguous
            && let Some(resumed) = turn.resumed_at.as_deref()
            && let Some(opened) = opened_ts
            && !opened.is_empty()
            && opened < resumed
        {
            return;
        }
        // Shared rule with `mark_open_exact_resolved` and `stale_viewed`: non-blocking
        // requests and Hook requests under a DB-backfilled reply are NEVER masked.
        if crate::interactions::can_reply_supersede_request(
            blocking,
            reply_is_backfill,
            from_watcher,
        ) && let Some((wts, wseq)) = win
            && is_request_masked_by_boundary(opened_ts, seq, wts, wseq)
        {
            return;
        }
        match kind {
            AttentionKind::Approval => visible_approval = true,
            AttentionKind::Input => visible_input = true,
        }
    };

    for f in turn.requests.exact.values() {
        if is_exact_open(&turn.requests.exact, f)
            && let Some(kind) = f.kind
        {
            check(
                kind,
                f.blocking,
                false,
                f.from_watcher,
                f.opened_ts.as_deref(),
                f.visible_after_ms,
                f.seq,
            );
        }
    }
    for f in turn.requests.uncertain.values() {
        check(
            f.kind,
            f.blocking,
            f.ambiguous,
            f.from_watcher,
            f.opened_ts.as_deref(),
            f.visible_after_ms,
            f.seq,
        );
    }

    let migrated_owned = migrated.cloned();
    if switch_capacity_reached || background_capacity_exceeded || overflow || turn.overflow || turn.requests.overflow {
        let code = if switch_capacity_reached {
            Some("session_switch_capacity".to_owned())
        } else if background_capacity_exceeded {
            Some("autonomous_capacity".to_owned())
        } else {
            None
        };
        let message = match code.as_deref() {
            Some(c) => capacity_diagnostic_message(agent, c, tool_info),
            None => safe_message(agent, "error", RowKind::Session, None, tool_info),
        };
        return DerivedSignal {
            status: "error".to_owned(),
            color: SignalColor::Red,
            message,
            diagnostic_code: code,
            active_failure,
            active_reply,
            active_idle,
            visible_approval,
            visible_input,
            has_error_priority: true,
            reply_settling: false,
            migrated_reply: migrated_owned,
        };
    }

    if let Some(ref f) = active_failure {
        let status = failure_status(f.kind).to_owned();
        let color = status_to_color(&status);
        let message = safe_message(agent, &status, RowKind::Session, f.code, tool_info);
        return DerivedSignal {
            status,
            color,
            message,
            diagnostic_code: f.code.map(|c| c.as_str().to_owned()),
            active_failure,
            active_reply,
            active_idle,
            visible_approval,
            visible_input,
            has_error_priority: true,
            reply_settling: false,
            migrated_reply: migrated_owned,
        };
    }

    if visible_approval {
        let message = safe_message(agent, "waiting_approval", RowKind::Session, None, tool_info);
        return DerivedSignal {
            status: "waiting_approval".to_owned(),
            color: SignalColor::Yellow,
            message,
            diagnostic_code: None,
            active_failure,
            active_reply,
            active_idle,
            visible_approval,
            visible_input,
            has_error_priority: false,
            reply_settling: false,
            migrated_reply: migrated_owned,
        };
    }

    if visible_input {
        let message = safe_message(agent, "waiting_input", RowKind::Session, None, tool_info);
        return DerivedSignal {
            status: "waiting_input".to_owned(),
            color: SignalColor::Yellow,
            message,
            diagnostic_code: None,
            active_failure,
            active_reply,
            active_idle,
            visible_approval,
            visible_input,
            has_error_priority: false,
            reply_settling: false,
            migrated_reply: migrated_owned,
        };
    }

    if let Some(ref r) = active_reply {
        if r.viewed_at_ms.is_none() {
            let settling = r.visible_after_ms > 0;
            let status = if settling { "running" } else { "waiting_confirm" }.to_owned();
            let color = if settling { SignalColor::Green } else { SignalColor::Yellow };
            let message = safe_message(agent, &status, RowKind::Session, None, tool_info);
            return DerivedSignal {
                status,
                color,
                message,
                diagnostic_code: None,
                active_failure,
                active_reply,
                active_idle,
                visible_approval,
                visible_input,
                has_error_priority: false,
                reply_settling: settling,
                migrated_reply: migrated_owned,
            };
        }
        let status = if background_active { "running" } else { "confirmed" }.to_owned();
        let message = safe_message(agent, &status, RowKind::Session, None, tool_info);
        return DerivedSignal {
            status,
            color: SignalColor::Green,
            message,
            diagnostic_code: None,
            active_failure,
            active_reply,
            active_idle,
            visible_approval,
            visible_input,
            has_error_priority: false,
            reply_settling: false,
            migrated_reply: None,
        };
    }

    if active_idle.is_some() {
        let status = if background_active { "running" } else { "idle" }.to_owned();
        let message = safe_message(agent, &status, RowKind::Session, None, tool_info);
        return DerivedSignal {
            status,
            color: SignalColor::Green,
            message,
            diagnostic_code: None,
            active_failure,
            active_reply,
            active_idle,
            visible_approval,
            visible_input,
            has_error_priority: false,
            reply_settling: false,
            migrated_reply: None,
        };
    }

    let message = safe_message(agent, "running", RowKind::Session, None, tool_info);
    DerivedSignal {
        status: "running".to_owned(),
        color: SignalColor::Green,
        message,
        diagnostic_code: None,
        active_failure,
        active_reply,
        active_idle,
        visible_approval,
        visible_input,
        has_error_priority: false,
        reply_settling: false,
        migrated_reply: None,
    }
}

pub fn derive_signal(session: &Session, ctx: Option<&SignalContext<'_>>, now_ms: i64) -> DerivedSignal {
    let empty_tools = ToolInfoMap::default();
    let (tool_info, bg_cap, switch_cap) = match ctx {
        Some(c) => (
            c.tool_info,
            is_background_capacity_exceeded(
                session,
                c.incomplete_bg_sessions,
                c.bg_evidence_capacity_reached,
            ),
            is_switch_capacity_reached(session, c.bindings),
        ),
        None => (&empty_tools, false, false),
    };
    derive_turn_facts_signal(
        &session.execution.current,
        &session.agent,
        session.owner.epoch,
        tool_info,
        has_active_background_work(session),
        bg_cap,
        switch_cap,
        session_has_unresolved_overflow(session, now_ms),
    )
}
