use crate::hosts::sha256_hex;
use crate::limits::{
    MAX_GLOBAL_PENDING_TURNS, MAX_OVERFLOWED_TURNS, MAX_PENDING_TURNS_PER_SESSION,
    MAX_RETIRED_TURNS,
};
use crate::model::{
    session_key, EventDecision, PendingTurnEntry, ReplyOrigin, RequestState,
    RetiredInteractionsKey, SequenceFence, Session, SessionObservation, Turn, TurnObservation,
};
use crate::signal::migrated_unread_reply;
use crate::store::CoreStore;
use crate::time_util::parse_timestamp_ms;
use crate::turn::reduce_turn;
use crate::types::{
    is_completion_status, is_failure_status, is_running_status, ClientSurface, EventPlatform,
    EventVia, FailureKind, SessionOp, SessionStartMode, TurnOp, CURRENT_TASK_CAPACITY_ERROR,
    STALE_AUTHORITATIVE_TERMINATION_ERROR, STALE_WATCHER_RECONCILIATION_ERROR,
};
use std::collections::BTreeMap;

fn max_ts_str(vals: &[Option<&str>]) -> Option<String> {
    let mut best: Option<&str> = None;
    for v in vals.iter().copied().flatten() {
        if !v.is_empty() && best.is_none_or(|b| v > b) {
            best = Some(v);
        }
    }
    best.map(str::to_owned)
}

pub fn retired_interactions_key(
    platform: EventPlatform,
    agent: &str,
    task_id: &str,
    turn_id: Option<&str>,
) -> RetiredInteractionsKey {
    RetiredInteractionsKey {
        platform,
        agent: agent.to_owned(),
        task_id: task_id.to_owned(),
        turn_id: turn_id.unwrap_or("").to_owned(),
    }
}

#[derive(Debug, Clone, Default)]
pub struct OrderEvaluation {
    pub ignore_outcome: Option<EventDecision>,
    pub reject_error: Option<&'static str>,
    pub buffered_session: Option<Session>,
    pub base_turn: Option<Turn>,
    pub turn_switched: bool,
    pub pending: Option<BTreeMap<String, PendingTurnEntry>>,
    pub retired_turns: Option<Vec<String>>,
    pub overflowed_turns: Option<Vec<String>>,
    pub pending_overflow: bool,
    pub boundary_ts: Option<String>,
    pub sequence_fence: Option<SequenceFence>,
    pub completion_id: Option<String>,
    pub reply_turn_id: Option<String>,
    pub changed_at_ms: Option<i64>,
    pub record_ended_ts: Option<String>,
    pub suppressed_fence: Option<SequenceFence>,
    pub clear_suppressed: bool,
}

pub enum OrderObs<'a> {
    Session(&'a SessionObservation),
    Turn(&'a TurnObservation),
}

impl<'a> OrderObs<'a> {
    fn base(&self) -> &'a crate::model::BaseObservation {
        match self {
            Self::Session(s) => &s.base,
            Self::Turn(t) => &t.base,
        }
    }

    fn surface(&self) -> Option<ClientSurface> {
        match self {
            Self::Session(s) => s.surface,
            Self::Turn(t) => t.surface,
        }
    }

    fn tty(&self) -> &'a str {
        match self {
            Self::Session(s) => &s.tty,
            Self::Turn(t) => &t.tty,
        }
    }

    fn process_instance(&self) -> Option<&'a str> {
        match self {
            Self::Session(s) => s.process_instance.as_deref(),
            Self::Turn(t) => t.process_instance.as_deref(),
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_turn_id_order(
    store: &CoreStore,
    obs: OrderObs<'_>,
    project_id: &str,
    project_name: &str,
    existing: Option<&Session>,
    now_ms: i64,
    reply_origin: Option<ReplyOrigin>,
) -> OrderEvaluation {
    let base = obs.base();
    let sig = existing.map(|s| store.derived_signal(s, now_ms));
    let exec = existing.map(|s| &s.execution);
    let turn_obs = match obs {
        OrderObs::Turn(t) => Some(t),
        OrderObs::Session(_) => None,
    };
    let sess_obs = match obs {
        OrderObs::Session(s) => Some(s),
        OrderObs::Turn(_) => None,
    };
    let turn_id = turn_obs.and_then(|t| t.turn_id.as_deref());
    let ts = base.nano_ts.as_str();
    let source_ms = parse_timestamp_ms(base.timestamp.as_deref());
    let ignore = || OrderEvaluation {
        ignore_outcome: Some(EventDecision::ok(
            project_id,
            project_name,
            "Turn lifecycle already superseded",
            sig.as_ref().map_or("idle", |s| s.status.as_str()),
            false,
            false,
            Some(existing.map_or(project_id, |s| s.location.project_id.as_str()).to_owned()),
        )),
        ..OrderEvaluation::default()
    };

    let is_open = sess_obs.is_some_and(|s| s.op == SessionOp::Open);
    let is_end = sess_obs.is_some_and(|s| s.op == SessionOp::End);
    let is_begin = turn_obs.is_some_and(|t| t.op == TurnOp::Begin);
    let is_resume = turn_obs.is_some_and(|t| t.op == TurnOp::Resume);
    let is_progress = turn_obs.is_some_and(|t| t.op == TurnOp::Progress);
    let is_reply = turn_obs.is_some_and(|t| t.op == TurnOp::Reply);
    let same_session = existing.is_some_and(|ex| {
        ex.location.project_id == project_id
            && ex.owner.surface == obs.surface()
            && obs.surface() != Some(ClientSurface::Unknown)
            && ex.owner.process_instance.as_deref() == obs.process_instance()
    });
    let same_owner = same_session
        || existing.is_some_and(|ex| {
            obs.surface() == Some(ClientSurface::Unknown)
                && ex.owner.surface == Some(ClientSurface::Unknown)
                && ex.location.project_id == project_id
        });
    let cur_id = exec.and_then(|e| e.current.id.as_deref());
    let same_turn = same_owner && turn_id.is_some() && cur_id.is_some() && cur_id == turn_id;
    let next_turn = turn_id.is_some() && cur_id.is_some() && turn_id != cur_id;
    let replied_or_confirmed = sig.as_ref().is_some_and(|s| {
        is_completion_status(&s.status) || s.status == "confirmed" || s.reply_settling
    });

    if turn_obs.is_some_and(|t| t.passive) {
        if existing.is_none() || !same_owner || next_turn {
            return ignore();
        }
        let ex = exec.expect("checked");
        return OrderEvaluation {
            base_turn: Some(ex.current.clone()),
            turn_switched: false,
            pending: Some(ex.pending.clone()),
            retired_turns: Some(ex.retired_turns.clone()),
            overflowed_turns: Some(ex.overflowed_turns.clone()),
            pending_overflow: ex.pending_overflow,
            boundary_ts: ex.boundary_ts.clone(),
            ..OrderEvaluation::default()
        };
    }

    if is_end
        && let Some(ex) = existing
        && (ex.location.project_id != project_id
            || ex.platform != base.platform
            || ex.owner.surface.unwrap_or(ClientSurface::Desktop) != obs.surface().unwrap_or(ClientSurface::Unknown)
            || (obs.surface() == Some(ClientSurface::Terminal)
                && (ex.owner.tty.as_deref().unwrap_or("") != obs.tty()
                    || ex.owner.process_instance.as_deref() != obs.process_instance())))
    {
        return OrderEvaluation {
            reject_error: Some(STALE_AUTHORITATIVE_TERMINATION_ERROR),
            ..OrderEvaluation::default()
        };
    }

    if is_open
        && sess_obs.is_some_and(|s| s.mode == Some(SessionStartMode::Resume))
        && let Some(ex) = existing
        && obs.surface() != Some(ClientSurface::Unknown)
        && !same_owner
        && (ex.execution.boundary_ts.is_none()
            || ts.is_empty()
            || ex.execution.boundary_ts.as_deref().is_some_and(|b| ts > b))
    {
        return OrderEvaluation {
            base_turn: Some(ex.execution.current.clone()),
            turn_switched: false,
            pending: Some(ex.execution.pending.clone()),
            retired_turns: Some(ex.execution.retired_turns.clone()),
            overflowed_turns: Some(ex.execution.overflowed_turns.clone()),
            pending_overflow: ex.execution.pending_overflow,
            boundary_ts: max_ts_str(&[ex.execution.boundary_ts.as_deref(), Some(ts)]),
            ..OrderEvaluation::default()
        };
    }

    let ended_ts = store.ended_sessions.get(&base.task_id).map(String::as_str).unwrap_or("");
    if (!ts.is_empty() && ts <= ended_ts)
        || turn_id.is_some_and(|tid| exec.is_some_and(|e| e.retired_turns.iter().any(|r| r == tid)))
        || (is_open && (existing.is_some() || obs.surface() == Some(ClientSurface::Desktop)))
        || existing.is_some_and(|ex| {
            !ex.has_lifecycle_hook
                && !ex.execution.current.reply.as_ref().is_some_and(|r| r.backfill)
                && ex.execution.owner_via != EventVia::Hook
                && source_ms > 0
                && source_ms < ex.changed_at_ms
                && !(is_reply
                    && sig
                        .as_ref()
                        .is_some_and(|s| is_completion_status(&s.status) || s.reply_settling))
        })
    {
        return ignore();
    }

    if obs.surface() == Some(ClientSurface::Unknown)
        && !is_end
        && (existing.is_some_and(|ex| ex.owner.surface != Some(ClientSurface::Unknown))
            || (existing.is_none()
                && !turn_obs.is_some_and(|t| matches!(t.op, TurnOp::Attention | TurnOp::Fail))))
    {
        return ignore();
    }
    if existing.is_some()
        && !is_begin
        && !is_end
        && exec.and_then(|e| e.boundary_ts.as_ref()).is_some()
        && !same_owner
    {
        return ignore();
    }

    let has_mig = existing.and_then(migrated_unread_reply).is_some();
    let idle_resume = is_resume
        && same_session
        && turn_id.is_some()
        && cur_id.is_none()
        && sig.as_ref().is_some_and(|s| s.status == "idle")
        && !has_mig;
    let next_turn_resume = is_resume && same_session && next_turn && !has_mig;
    let post_reply_switch = is_progress && same_session && replied_or_confirmed && next_turn && !has_mig;
    if is_resume && !same_turn && !next_turn_resume && !idle_resume {
        return ignore();
    }

    let mut completion_id: Option<String> = None;
    let mut reply_turn_id: Option<String> = None;
    let prev_reply = exec.and_then(|e| e.current.reply.as_ref());
    let mut distinct_reply = false;
    if let Some(t_obs) = turn_obs
        && is_reply
    {
        let reuse = t_obs.completion_id.is_none()
            && turn_id.is_none()
            && sig
                .as_ref()
                .is_some_and(|s| is_completion_status(&s.status) || s.reply_settling)
            && prev_reply.and_then(|r| r.completion_id.as_ref()).is_some();
        completion_id = t_obs.completion_id.clone().or_else(|| {
            if let Some(tid) = turn_id {
                let stamp = if !ts.is_empty() {
                    ts
                } else {
                    base.timestamp.as_deref().unwrap_or("")
                };
                let encoded = serde_json::to_string(&(&base.task_id, tid, stamp)).expect("tuple serializes");
                Some(sha256_hex(encoded.as_bytes()))
            } else if reuse {
                prev_reply.and_then(|r| r.completion_id.clone())
            } else {
                None
            }
        });
        reply_turn_id = turn_id
            .map(str::to_owned)
            .or_else(|| if reuse { prev_reply.and_then(|r| r.turn_id.clone()) } else { None });
        if let Some(ref cid) = completion_id
            && store
                .receipts
                .has_exact_replay(base.platform, &base.agent, &base.task_id, cid, now_ms)
        {
            return ignore();
        }
        if t_obs.completion_id.is_none()
            && let Some(tid) = turn_id
            && Some(tid) != cur_id
            && store.receipts.has_local_stamp(
                base.platform,
                &base.agent,
                &base.task_id,
                project_id,
                None,
                None,
                None,
                Some(tid),
                now_ms,
            )
        {
            return ignore();
        }
        let same_turn_synth = t_obs.completion_id.is_none() && turn_id.is_some() && cur_id == turn_id;
        let same_id = (completion_id.is_none() && prev_reply.and_then(|r| r.completion_id.as_ref()).is_none())
            || (completion_id.is_some()
                && completion_id.as_deref() == prev_reply.and_then(|r| r.completion_id.as_deref()));
        distinct_reply = !same_turn_synth
            && (!same_id
                || (!ts.is_empty()
                    && prev_reply
                        .map(|r| r.occurred_at.as_str())
                        .filter(|s| !s.is_empty())
                        .is_some_and(|p| ts > p)));
        if sig.as_ref().is_some_and(|s| s.status == "confirmed")
            && (turn_id.is_none() || cur_id == turn_id)
            && !distinct_reply
        {
            return ignore();
        }
    }

    if let Some(t_obs) = turn_obs
        && cur_id.is_some()
        && let Some(ex) = existing
        && !is_begin
        && !is_resume
        && next_turn
        && (!replied_or_confirmed || has_mig)
        && sig.as_ref().is_none_or(|s| s.status != "idle")
        && same_owner
    {
        let tid = turn_id.expect("next_turn implies turn_id");
        let existing_pending = ex.execution.pending.get(tid);
        if existing_pending.is_none()
            && (ex.execution.pending.len() >= MAX_PENDING_TURNS_PER_SESSION
                || store.total_pending_turns() >= MAX_GLOBAL_PENDING_TURNS)
        {
            let mut next_ov = ex.execution.overflowed_turns.clone();
            let add_ov = !next_ov.iter().any(|x| x == tid);
            let mut pending_ov = ex.execution.pending_overflow;
            if add_ov {
                if next_ov.len() < MAX_OVERFLOWED_TURNS {
                    next_ov.push(tid.to_owned());
                } else {
                    pending_ov = true;
                }
            }
            let mut buffered = ex.clone();
            buffered.generation = store.gen_for(&format!("pendov:{}", ex.key));
            buffered.execution.overflowed_turns = next_ov;
            buffered.execution.pending_overflow = pending_ov;
            return OrderEvaluation {
                reject_error: Some(CURRENT_TASK_CAPACITY_ERROR),
                buffered_session: Some(buffered),
                ..OrderEvaluation::default()
            };
        }
        let base_pending = existing_pending
            .map(|p| p.turn.clone())
            .unwrap_or_else(|| Turn {
                id: Some(tid.to_owned()),
                ..Turn::default()
            });
        let reliable_stamp = completion_id.is_none()
            && matches!(base.via, EventVia::Hook | EventVia::Connector)
            && !ts.is_empty();
        let reduced = reduce_turn(
            &base_pending,
            t_obs,
            now_ms,
            ex.owner.epoch,
            store.can_defer_settle,
            completion_id,
            reply_turn_id,
            reliable_stamp,
            reply_origin,
        );
        let mut buffered = ex.clone();
        buffered.execution.pending.insert(
            tid.to_owned(),
            PendingTurnEntry {
                turn: reduced.turn,
                first_seen_ms: existing_pending.map_or(now_ms, |p| p.first_seen_ms),
            },
        );
        return if reduced.capacity_exceeded {
            OrderEvaluation {
                reject_error: Some(CURRENT_TASK_CAPACITY_ERROR),
                buffered_session: Some(buffered),
                ..OrderEvaluation::default()
            }
        } else {
            OrderEvaluation {
                buffered_session: Some(buffered),
                ignore_outcome: ignore().ignore_outcome,
                ..OrderEvaluation::default()
            }
        };
    }

    if is_progress
        && !post_reply_switch
        && !same_turn
        && sig.as_ref().is_none_or(|s| {
            !matches!(
                s.status.to_ascii_lowercase().as_str(),
                "running" | "working" | "waiting_approval" | "waiting_input"
            )
        })
    {
        return ignore();
    }

    let open_to_begin = is_begin
        && exec.is_some_and(|e| e.owner_via == EventVia::Hook)
        && sig.as_ref().is_some_and(|s| s.status == "idle")
        && cur_id.is_none()
        && turn_id.is_some();
    let allow_distinct_reply_at_boundary = is_reply
        && distinct_reply
        && (exec.and_then(|e| e.boundary_ts.as_deref()).is_none()
            || ts.is_empty()
            || exec.and_then(|e| e.boundary_ts.as_deref()).is_some_and(|b| ts >= b));
    if !same_turn
        && let Some(b) = exec.and_then(|e| e.boundary_ts.as_deref())
        && !ts.is_empty()
        && (if allow_distinct_reply_at_boundary { ts < b } else { ts <= b })
        && !open_to_begin
        && !is_end
    {
        return ignore();
    }
    if turn_id.is_none()
        && !is_begin
        && !is_end
        && !allow_distinct_reply_at_boundary
        && let Some(ex) = exec
        && ex.boundary_ts.is_some()
        && (ex.owner_via == EventVia::Hook || sig.as_ref().is_some_and(|s| s.status == "confirmed"))
        && (replied_or_confirmed || ex.turn_op == Some(TurnOp::Idle))
    {
        return ignore();
    }

    let mut record_ended_ts: Option<String> = None;
    if is_end {
        if existing.is_none()
            && store
                .receipts
                .get_reconcile(&session_key(&base.agent, &base.task_id, project_id))
                .is_some()
        {
            return OrderEvaluation {
                ignore_outcome: ignore().ignore_outcome,
                record_ended_ts: (obs.surface() == Some(ClientSurface::Terminal) && !ts.is_empty())
                    .then(|| ts.to_owned()),
                ..OrderEvaluation::default()
            };
        }
        record_ended_ts = Some(ts.to_owned());
    }

    let turn_switched = turn_obs.is_some()
        && (next_turn
            || ((is_begin || idle_resume)
                && existing.is_some()
                && (cur_id.is_none() || cur_id != turn_id)));
    let bucket = if turn_switched && same_owner {
        turn_id.and_then(|tid| exec.and_then(|e| e.pending.get(tid)).map(|p| p.turn.clone()))
    } else {
        None
    };
    let was_ov = turn_switched
        && same_owner
        && exec.is_some_and(|e| {
            e.pending_overflow || turn_id.is_some_and(|tid| e.overflowed_turns.iter().any(|x| x == tid))
        });
    let retired_exact = if existing.is_none() && turn_obs.is_some_and(|t| t.op == TurnOp::Attention) {
        store
            .retired_interactions
            .get(&retired_interactions_key(base.platform, &base.agent, &base.task_id, turn_id))
            .map(|(m, _)| m.clone())
            .or_else(|| {
                turn_id.and_then(|_| {
                    store
                        .retired_interactions
                        .get(&retired_interactions_key(base.platform, &base.agent, &base.task_id, None))
                        .map(|(m, _)| m.clone())
                })
            })
    } else {
        None
    };
    let base_turn = if turn_switched {
        let mut t = bucket.unwrap_or_default();
        if let Some(tid) = turn_id {
            t.id = Some(tid.to_owned());
        }
        if was_ov {
            t.overflow = true;
        }
        t
    } else if let Some(ex) = exec {
        ex.current.clone()
    } else {
        let mut t = Turn {
            id: turn_id.map(str::to_owned),
            ..Turn::default()
        };
        if let Some(exact) = retired_exact {
            t.requests = RequestState {
                exact,
                uncertain: BTreeMap::new(),
                overflow: false,
                hook_overflow: false,
            };
        }
        t
    };

    let retired_turns = if let Some(cid) = cur_id
        && (is_begin || next_turn)
        && Some(cid) != turn_id
    {
        let mut list = exec.map(|e| e.retired_turns.clone()).unwrap_or_default();
        if list.len() >= MAX_RETIRED_TURNS {
            let start = list.len() - (MAX_RETIRED_TURNS - 1);
            list = list.split_off(start);
        }
        list.push(cid.to_owned());
        list
    } else {
        exec.map(|e| e.retired_turns.clone()).unwrap_or_default()
    };

    let mut pending = BTreeMap::new();
    if same_owner
        && let Some(ex) = exec
    {
        for (pid, entry) in &ex.pending {
            if Some(pid.as_str()) != turn_id && !retired_turns.iter().any(|r| r == pid) {
                pending.insert(pid.clone(), entry.clone());
            }
        }
    }
    let overflowed_turns = if same_owner {
        exec.map(|e| {
            e.overflowed_turns
                .iter()
                .filter(|id| Some(id.as_str()) != turn_id && !retired_turns.iter().any(|r| r == *id))
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    let boundary_ts = if !is_progress || turn_switched {
        max_ts_str(&[
            exec.and_then(|e| e.boundary_ts.as_deref()),
            Some(ts),
            base_turn.latest_ts.as_deref(),
        ])
    } else {
        exec.and_then(|e| e.boundary_ts.clone())
    };

    OrderEvaluation {
        base_turn: Some(base_turn),
        turn_switched,
        pending: Some(pending),
        retired_turns: Some(retired_turns),
        overflowed_turns: Some(overflowed_turns),
        pending_overflow: same_owner && exec.is_some_and(|e| e.pending_overflow),
        boundary_ts,
        completion_id,
        reply_turn_id,
        changed_at_ms: (source_ms > 0).then_some(source_ms),
        record_ended_ts,
        ..OrderEvaluation::default()
    }
}

pub fn evaluate_sequence_order(
    store: &CoreStore,
    obs: OrderObs<'_>,
    project_id: &str,
    project_name: &str,
    existing: Option<&Session>,
    now_ms: i64,
) -> OrderEvaluation {
    let base = obs.base();
    let key = session_key(&base.agent, &base.task_id, project_id);
    let sig = existing.map(|s| store.derived_signal(s, now_ms));
    let turn_obs = match obs {
        OrderObs::Turn(t) => Some(t),
        OrderObs::Session(_) => None,
    };
    let sess_obs = match obs {
        OrderObs::Session(s) => Some(s),
        OrderObs::Turn(_) => None,
    };
    let is_open = sess_obs.is_some_and(|s| matches!(s.op, SessionOp::Open | SessionOp::Presence));
    let is_unfinished = turn_obs.is_some_and(|t| t.op == TurnOp::Progress && t.unfinished);
    let is_stop_like = turn_obs
        .is_some_and(|t| matches!(t.op, TurnOp::Reply | TurnOp::Idle | TurnOp::Fail) || is_unfinished);
    let exec_seq = turn_obs.and_then(|t| t.execution_seq);
    let ignore = |msg: &str| OrderEvaluation {
        ignore_outcome: Some(EventDecision::ok(
            project_id,
            project_name,
            msg,
            sig.as_ref().map_or("idle", |s| s.status.as_str()),
            false,
            false,
            Some(existing.map_or(project_id, |s| s.location.project_id.as_str()).to_owned()),
        )),
        ..OrderEvaluation::default()
    };

    if is_open
        && (existing.is_some_and(|e| e.execution.current.reply.as_ref().is_some_and(|r| r.backfill))
            || existing.is_some_and(|e| {
                e.owner.surface == Some(ClientSurface::Desktop)
                    && e.owner.tty.is_none()
                    && sig
                        .as_ref()
                        .is_some_and(|s| is_completion_status(&s.status) || s.status == "confirmed")
            }))
    {
        return ignore("Passive session start ignored");
    }
    if turn_obs.is_some_and(|t| t.op == TurnOp::Progress && t.readonly_order)
        && sig.as_ref().is_none_or(|s| !is_running_status(&s.status))
    {
        return ignore("Trailing post-invocation ignored");
    }
    let prev = existing
        .and_then(|e| e.execution.sequence_fence.as_ref())
        .or_else(|| store.presence.get(&key).and_then(|p| p.sequence_fence.as_ref()))
        .or_else(|| store.suppressed_stops.get(&key));
    let ts = base.nano_ts.as_str();
    let unnumbered = is_stop_like
        && exec_seq.is_none()
        && !is_unfinished
        && sig
            .as_ref()
            .is_some_and(|s| matches!(s.status.as_str(), "waiting_confirm" | "confirmed"));
    if let Some(prev) = prev
        && ((!ts.is_empty() && ts <= prev.ts.as_str())
            || unnumbered
            || (exec_seq.is_some()
                && prev.seq.is_some()
                && (exec_seq < prev.seq || (exec_seq == prev.seq && !prev.unfinished_stop))))
    {
        return ignore("Stale execution event ignored");
    }
    let was_attn = sig
        .as_ref()
        .is_some_and(|s| matches!(s.status.as_str(), "waiting_approval" | "waiting_input"));
    let deleg = store.delegations.get(&key);
    if is_unfinished
        && base.platform == EventPlatform::Macos
        && obs.surface() == Some(ClientSurface::Desktop)
        && obs.tty().is_empty()
        && !existing.is_some_and(|e| {
            e.platform == base.platform
                && e.owner.surface == Some(ClientSurface::Desktop)
                && e.owner.tty.is_none()
                && (sig.as_ref().is_some_and(|s| s.status == "running") || was_attn)
        })
        && !deleg.is_some_and(|d| d.parent_key.is_some() && !d.ambiguous)
    {
        return ignore("Unfinished stop without an active turn ignored");
    }

    let fence = SequenceFence {
        ts: ts.to_owned(),
        seq: exec_seq.or_else(|| prev.and_then(|p| p.seq)),
        unfinished_stop: if is_stop_like {
            is_unfinished
        } else {
            !is_open && prev.is_some_and(|p| p.unfinished_stop)
        },
    };
    let preserve = turn_obs.is_some_and(|t| t.passive) || (is_open && existing.is_some());
    OrderEvaluation {
        sequence_fence: if preserve { prev.cloned() } else { Some(fence.clone()) },
        suppressed_fence: Some(SequenceFence {
            unfinished_stop: false,
            ..fence
        }),
        clear_suppressed: true,
        ..OrderEvaluation::default()
    }
}

pub fn evaluate_backfill(
    store: &CoreStore,
    obs: &TurnObservation,
    project_id: &str,
    project_name: &str,
    existing: Option<&Session>,
    has_active_delegation: bool,
    now_ms: i64,
) -> OrderEvaluation {
    let base = &obs.base;
    if !base.policy.supports_cold_boot_backfill() && !base.policy.authoritative_watcher() {
        return OrderEvaluation {
            reject_error: Some(STALE_WATCHER_RECONCILIATION_ERROR),
            ..OrderEvaluation::default()
        };
    }
    let source_ms = parse_timestamp_ms(base.timestamp.as_deref());
    let cid = obs.completion_id.as_deref();
    let sig = existing.map(|s| store.derived_signal(s, now_ms));
    let key = session_key(&base.agent, &base.task_id, project_id);
    let prev_ack = store.receipts.get_reconcile(&key).or_else(|| {
        cid.and_then(|c| {
            store
                .receipts
                .find_replay_reconcile(base.platform, &base.agent, &base.task_id, c)
        })
    });
    let guarded = cid.is_some_and(|c| {
        store
            .receipts
            .has_exact_replay(base.platform, &base.agent, &base.task_id, c, now_ms)
    });

    if base.policy.supports_cold_boot_backfill() {
        if obs
            .expected_generation
            .as_deref()
            .is_some_and(|g| existing.map(|s| s.generation.as_str()) != Some(g))
        {
            return OrderEvaluation {
                reject_error: Some(STALE_WATCHER_RECONCILIATION_ERROR),
                ..OrderEvaluation::default()
            };
        }
        if existing.is_some_and(|s| s.has_lifecycle_hook || s.execution.boundary_ts.is_some())
            || sig.as_ref().is_some_and(|s| s.status == "confirmed")
            || store.ended_sessions.contains_key(&base.task_id)
            || guarded
            || prev_ack.is_some_and(|p| cid.is_none() || p.completion_id.as_deref() == cid)
        {
            return OrderEvaluation {
                ignore_outcome: Some(EventDecision::ok(
                    project_id,
                    project_name,
                    "Cold-boot unread already superseded",
                    sig.as_ref().map_or("idle", |s| s.status.as_str()),
                    false,
                    false,
                    Some(existing.map_or(project_id, |s| s.location.project_id.as_str()).to_owned()),
                )),
                ..OrderEvaluation::default()
            };
        }
        return OrderEvaluation {
            completion_id: obs.completion_id.clone(),
            changed_at_ms: (source_ms > 0).then_some(source_ms),
            ..OrderEvaluation::default()
        };
    }

    let valid_desktop = existing.is_some_and(|ex| {
        ex.owner.surface == Some(ClientSurface::Desktop)
            && ex.owner.tty.is_none()
            && ex.platform == base.platform
            && obs.expected_generation.as_deref() == Some(ex.generation.as_str())
    });
    if obs.expected_generation.is_some() && !valid_desktop {
        return OrderEvaluation {
            reject_error: Some(STALE_WATCHER_RECONCILIATION_ERROR),
            ..OrderEvaluation::default()
        };
    }
    let was_attn = sig
        .as_ref()
        .is_some_and(|s| matches!(s.status.as_str(), "waiting_approval" | "waiting_input"));
    let settle_ms = base.policy.watcher_running_settle_ms().unwrap_or(3000);
    let lag_ms = base.policy.watcher_db_lag_ms().unwrap_or(2000);
    let settled_run = sig.as_ref().is_some_and(|s| s.status == "running")
        && existing.is_some_and(|ex| now_ms - ex.changed_at_ms >= settle_ms);
    let protected_task = existing.is_some_and(|ex| {
        let Some(ref s) = sig else {
            return false;
        };
        ex.platform != base.platform
            || ex.owner.surface != Some(ClientSurface::Desktop)
            || ex.owner.tty.is_some()
            || ((s.status == "running" || was_attn) && has_active_delegation)
            || (!matches!(s.status.as_str(), "idle" | "recent" | "presence" | "confirmed")
                && !(valid_desktop && (was_attn || (settled_run && source_ms >= ex.changed_at_ms - lag_ms))))
    });
    let older = sig.as_ref().is_some_and(|s| s.status == "confirmed")
        && existing.is_some_and(|ex| {
            ex.execution.current.reply.as_ref().and_then(|r| r.completion_id.as_deref()) == cid
                || source_ms <= ex.changed_at_ms
                || ex.execution.sequence_fence.as_ref().is_some_and(|f| {
                    let fms = parse_timestamp_ms(Some(&f.ts));
                    fms > 0 && source_ms <= fms + lag_ms
                })
        });
    if guarded
        || prev_ack.is_some_and(|p| p.completion_id.as_deref() == cid)
        || protected_task
        || older
    {
        return OrderEvaluation {
            ignore_outcome: Some(EventDecision::ok(
                project_id,
                project_name,
                "Stale unread backfill ignored",
                sig.as_ref().map_or("waiting_confirm", |s| s.status.as_str()),
                false,
                false,
                Some(existing.map_or(project_id, |s| s.location.project_id.as_str()).to_owned()),
            )),
            ..OrderEvaluation::default()
        };
    }
    OrderEvaluation {
        completion_id: obs.completion_id.clone(),
        sequence_fence: existing.and_then(|e| e.execution.sequence_fence.clone()),
        changed_at_ms: (source_ms > 0).then_some(source_ms),
        ..OrderEvaluation::default()
    }
}

pub fn validate_watcher_turn(
    store: &CoreStore,
    obs: &TurnObservation,
    project_id: &str,
    existing: Option<&Session>,
    has_active_delegation: bool,
    now_ms: i64,
) -> Option<&'static str> {
    if obs.base.via != EventVia::Watcher {
        return None;
    }
    let sig = existing.map(|s| store.derived_signal(s, now_ms));
    if obs.op == TurnOp::Fail && obs.failure == Some(FailureKind::RateLimit) {
        let ok = obs.expected_generation.is_some()
            && existing.is_some_and(|ex| {
                obs.expected_generation.as_deref() == Some(ex.generation.as_str())
                    && ex.location.project_id == project_id
                    && ex.platform == obs.base.platform
                    && ex.has_lifecycle_hook
            });
        return (!ok).then_some(STALE_WATCHER_RECONCILIATION_ERROR);
    }
    if let Some(exp) = obs.expected_generation.as_deref()
        && existing.is_none_or(|ex| {
            ex.generation != exp
                || ex.location.project_id != project_id
                || ex.platform != obs.base.platform
        })
    {
        return Some(STALE_WATCHER_RECONCILIATION_ERROR);
    }
    if !obs.base.policy.authoritative_watcher() {
        if obs.op == TurnOp::Idle
            && let Some(ex) = existing
            && let Some(ref s) = sig
            && (ex.execution.owner_via == EventVia::Hook
                || ex.has_lifecycle_hook
                || migrated_unread_reply(ex).is_some()
                || s.status == "waiting_approval"
                || s.status == "waiting_input"
                || is_failure_status(&s.status))
        {
            return Some(STALE_WATCHER_RECONCILIATION_ERROR);
        }
        return None;
    }
    let was_attn = sig
        .as_ref()
        .is_some_and(|s| matches!(s.status.as_str(), "waiting_approval" | "waiting_input"));
    let was_dorm = sig
        .as_ref()
        .is_some_and(|s| matches!(s.status.as_str(), "idle" | "confirmed"));
    let settle_ms = obs.base.policy.watcher_running_settle_ms().unwrap_or(3000);
    let settled_run = sig.as_ref().is_some_and(|s| s.status == "running")
        && existing.is_some_and(|ex| now_ms - ex.changed_at_ms >= settle_ms);
    let valid_owner = existing.is_some_and(|ex| {
        ex.owner.surface == Some(ClientSurface::Desktop)
            && ex.owner.tty.is_none()
            && ex.platform == obs.base.platform
            && obs.expected_generation.as_deref() == Some(ex.generation.as_str())
            && ex.location.project_id == project_id
    });
    match obs.op {
        TurnOp::Idle => {
            let bad = ((!settled_run || existing.and_then(migrated_unread_reply).is_some()) && !was_attn)
                || !valid_owner
                || (sig.as_ref().is_some_and(|s| s.status == "running") && has_active_delegation);
            bad.then_some(STALE_WATCHER_RECONCILIATION_ERROR)
        }
        TurnOp::Begin | TurnOp::Progress | TurnOp::Resume => {
            let bad = match obs.expected_generation {
                None => existing.is_some(),
                Some(_) => !(was_attn || was_dorm) || !valid_owner,
            };
            bad.then_some(STALE_WATCHER_RECONCILIATION_ERROR)
        }
        TurnOp::Attention => {
            let bad = match obs.expected_generation {
                Some(_) => !valid_owner,
                None => existing.is_some(),
            };
            bad.then_some(STALE_WATCHER_RECONCILIATION_ERROR)
        }
        _ => None,
    }
}
