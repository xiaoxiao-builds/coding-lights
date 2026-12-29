use crate::health::CapacitySubReason;
use crate::model::{
    BgSessionKey, ExactRequestFact, ExactRequestKey, ProcessBinding, RetiredProcessOwner, Session,
    Turn,
};
use crate::types::{AttentionKind, CURRENT_STATE_LIVENESS_TIMEOUT_MS};
use std::collections::{BTreeMap, BTreeSet};

pub const MAX_SESSIONS: usize = 256;
pub const MAX_RECONCILE_RECEIPTS: usize = 256;
pub const MAX_COMPLETION_REPLAYS: usize = 4096;
pub const COMPLETION_REPLAY_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const MAX_PENDING_TURNS_PER_SESSION: usize = 32;
pub const MAX_GLOBAL_PENDING_TURNS: usize = 256;
pub const PENDING_TURN_STALE_MS: i64 = CURRENT_STATE_LIVENESS_TIMEOUT_MS;
pub const MAX_OVERFLOWED_TURNS: usize = 64;
pub const MAX_RETIRED_TURNS: usize = 16;
pub const MAX_OPEN_REQUESTS: usize = 16;
pub const MAX_EXACT_REQUESTS: usize = 256;
pub const MAX_BACKGROUND_ACTIVITIES: usize = 256;
pub const MAX_INCOMPLETE_BG_SESSIONS: usize = 256;
pub const MAX_PROCESS_BINDINGS: usize = 256;
pub const MAX_RETIRED_OWNERS_PER_PROCESS: usize = 64;
pub const MAX_RETIRED_EXECUTION_TAGS: usize = 64;
pub const MAX_RETIRED_UNBOUND_SESSIONS: usize = 256;
pub const MAX_RETIRED_TURN_INTERACTIONS: usize = 256;
pub const MAX_PRESENTATION_BYTES: usize = 32 * 1024;

pub fn exact_request_id(
    scope: Option<&str>,
    kind: Option<AttentionKind>,
    blocking: bool,
    key: &str,
) -> ExactRequestKey {
    ExactRequestKey {
        scope: scope.unwrap_or("").to_owned(),
        kind,
        blocking,
        key: key.to_owned(),
    }
}

pub fn is_exact_open(
    exact: &BTreeMap<ExactRequestKey, ExactRequestFact>,
    fact: &ExactRequestFact,
) -> bool {
    let Some(kind) = fact.kind else {
        return false;
    };
    let Some(opened_ts) = fact.opened_ts.as_deref() else {
        return false;
    };
    if fact.resolved_ts.is_some() {
        return false;
    }
    let tomb_id = exact_request_id(fact.scope.as_deref(), None, fact.blocking, &fact.key);
    let Some(tomb) = exact.get(&tomb_id) else {
        return true;
    };
    if !fact.from_watcher && tomb.from_watcher {
        return true;
    }
    let Some(tomb_ts) = tomb.resolved_ts.as_deref() else {
        return true;
    };
    if !opened_ts.is_empty() && (tomb_ts.is_empty() || tomb_ts < opened_ts) {
        return true;
    }
    let other_kind = match kind {
        AttentionKind::Approval => AttentionKind::Input,
        AttentionKind::Input => AttentionKind::Approval,
    };
    let other_id = exact_request_id(fact.scope.as_deref(), Some(other_kind), fact.blocking, &fact.key);
    exact
        .get(&other_id)
        .is_some_and(|other| other.opened_ts.is_some() || other.resolved_ts.is_some())
}

pub fn is_critical_pending_turn(turn: &Turn) -> bool {
    turn.failed.is_some()
        || turn.reply.is_some()
        || turn.overflow
        || turn.requests.overflow
        || !turn.requests.uncertain.is_empty()
        || turn
            .requests
            .exact
            .values()
            .any(|fact| is_exact_open(&turn.requests.exact, fact))
}

pub fn has_critical_pending_turn(session: &Session) -> bool {
    session
        .execution
        .pending
        .values()
        .any(|entry| is_critical_pending_turn(&entry.turn))
}

pub fn session_has_pending_turn_stale(session: &Session, now_ms: i64) -> bool {
    session
        .execution
        .pending
        .values()
        .any(|entry| is_critical_pending_turn(&entry.turn) && now_ms - entry.first_seen_ms > PENDING_TURN_STALE_MS)
}

pub fn session_has_unresolved_overflow(session: &Session, now_ms: i64) -> bool {
    let exec = &session.execution;
    if exec.current.overflow
        || exec.current.requests.overflow
        || exec.pending_overflow
        || !exec.overflowed_turns.is_empty()
    {
        return true;
    }
    if exec
        .pending
        .values()
        .any(|entry| entry.turn.overflow || entry.turn.requests.overflow)
    {
        return true;
    }
    session_has_pending_turn_stale(session, now_ms)
}

pub fn accepts_process_binding_key(
    bindings: &BTreeMap<String, ProcessBinding>,
    retired_owners: &BTreeMap<String, Vec<RetiredProcessOwner>>,
    process_id: &str,
) -> bool {
    if bindings.contains_key(process_id) || retired_owners.contains_key(process_id) {
        return true;
    }
    let mut keys: BTreeSet<&str> = bindings.keys().map(String::as_str).collect();
    keys.extend(retired_owners.keys().map(String::as_str));
    keys.len() < MAX_PROCESS_BINDINGS
}

/// Structured redacted capacity sub-reasons (replacing the legacy 6-way collapse into `"capacity"`).
pub fn collect_capacity_sub_reasons(
    missed_tasks_incomplete: bool,
    replay_capacity_reached: bool,
    bg_evidence_capacity_reached: bool,
    incomplete_bg_sessions: &BTreeSet<BgSessionKey>,
    bindings: &BTreeMap<String, ProcessBinding>,
    sessions: &BTreeMap<String, Session>,
    now_ms: i64,
) -> Vec<CapacitySubReason> {
    let mut reasons = Vec::new();
    if missed_tasks_incomplete {
        reasons.push(CapacitySubReason::MissedTasks);
    }
    if replay_capacity_reached {
        reasons.push(CapacitySubReason::ReplayBookFull);
    }
    if bg_evidence_capacity_reached {
        reasons.push(CapacitySubReason::BackgroundEvidenceFull);
    }
    if !incomplete_bg_sessions.is_empty() {
        reasons.push(CapacitySubReason::IncompleteBackgroundSession);
    }
    if bindings.values().any(|b| b.switch_capacity_reached) {
        reasons.push(CapacitySubReason::ProcessSwitchLimit);
    }
    if sessions.values().any(|s| session_has_unresolved_overflow(s, now_ms)) {
        reasons.push(CapacitySubReason::SessionOverflowOrStalePendingTurn);
    }
    reasons
}
