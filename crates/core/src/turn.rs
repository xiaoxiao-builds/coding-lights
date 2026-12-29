use crate::interactions::{apply_request_transition, mark_open_exact_resolved, RequestTransitionInput};
use crate::limits::is_exact_open;
use crate::model::{
    FailureFact, IdleFact, ReplyFact, ReplyOrigin, RequestState, Session, ToolInfoMap, Turn,
    TurnObservation,
};
use crate::signal::{derive_signal, derive_turn_facts_signal, SignalContext};
use crate::types::{
    is_completion_status, is_failure_status, is_running_status, EventVia, FailureKind,
    InteractionOp, TurnOp,
};

fn max_ts_opt(a: Option<&str>, b: Option<&str>) -> Option<String> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if y > x { y } else { x }.to_owned()),
        (None, Some(y)) => Some(y.to_owned()),
        (Some(x), None) => Some(x.to_owned()),
        (None, None) => None,
    }
}

fn same_reply_identity(prev: Option<&ReplyFact>, next: &ReplyFact, via: EventVia) -> bool {
    let Some(prev) = prev else {
        return false;
    };
    if prev.completion_id.is_some() || next.completion_id.is_some() {
        return prev.completion_id.is_some() && prev.completion_id == next.completion_id;
    }
    if !prev.occurred_at.is_empty() && !next.occurred_at.is_empty() {
        return prev.occurred_at == next.occurred_at;
    }
    via == EventVia::Watcher
        && prev.viewed_at_ms.is_none()
        && prev.occurred_at.is_empty()
        && next.occurred_at.is_empty()
}

fn visible_open_count(requests: &RequestState) -> usize {
    requests
        .exact
        .values()
        .filter(|f| is_exact_open(&requests.exact, f) && f.visible_after_ms.is_none())
        .count()
        + requests
            .uncertain
            .values()
            .filter(|f| f.visible_after_ms.is_none())
            .count()
}

#[derive(Debug, Clone)]
pub struct TurnReduction {
    pub turn: Turn,
    pub ignored: bool,
    pub capacity_exceeded: bool,
    pub state_noop: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn reduce_turn(
    previous: &Turn,
    obs: &TurnObservation,
    now_ms: i64,
    owner_epoch: u64,
    can_defer_settle: bool,
    completion_id: Option<String>,
    reply_turn_id: Option<String>,
    reliable_stamp: bool,
    reply_origin: Option<ReplyOrigin>,
) -> TurnReduction {
    if obs.passive {
        return TurnReduction {
            turn: previous.clone(),
            ignored: true,
            capacity_exceeded: false,
            state_noop: true,
        };
    }

    let ts = obs.base.nano_ts.as_str();
    let ts_opt = (!ts.is_empty()).then_some(ts);
    let seq = previous.next_seq + 1;
    let id = obs.turn_id.clone().or_else(|| previous.id.clone());
    let latest_ts = if ts.is_empty() {
        previous.latest_ts.clone()
    } else {
        max_ts_opt(previous.latest_ts.as_deref(), Some(ts))
    };
    let is_non_watcher = obs.base.via != EventVia::Watcher && !obs.backfill;
    let hook_latest_ts = if is_non_watcher && !ts.is_empty() {
        max_ts_opt(previous.hook_latest_ts.as_deref(), Some(ts))
    } else {
        previous.hook_latest_ts.clone()
    };
    let empty_tools = ToolInfoMap::default();
    let sig_of = |t: &Turn| {
        derive_turn_facts_signal(t, &obs.base.agent, owner_epoch, &empty_tools, false, false, false, false)
    };
    let req_step = || {
        apply_request_transition(RequestTransitionInput {
            previous: &previous.requests,
            op: obs.op,
            attention: obs.attention,
            hint: obs.interaction.as_ref(),
            turn_id: obs.turn_id.as_deref(),
            timestamp: obs.base.timestamp.as_deref(),
            now_ms,
            approval_settle_ms: obs.base.policy.approval_settle_ms(),
            owner_epoch: Some(owner_epoch),
            seq,
            from_watcher: obs.base.via == EventVia::Watcher,
        })
    };

    if obs.interaction.as_ref().is_some_and(|h| h.op == InteractionOp::Snapshot) {
        let req = req_step();
        if req.capacity_exceeded {
            let mut next = previous.clone();
            next.requests = req.requests;
            next.next_seq = seq;
            return TurnReduction {
                turn: next,
                ignored: false,
                capacity_exceeded: true,
                state_noop: false,
            };
        }
        let keep_unread = previous.reply.as_ref().is_some_and(|r| r.viewed_at_ms.is_none());
        let has_open_requests = crate::interactions::count_open_requests(&req.requests) > 0;
        let is_begin = obs.op == TurnOp::Begin;
        let mut next = previous.clone();
        next.id = id;
        if is_begin && !ts.is_empty() {
            next.began_at = max_ts_opt(previous.began_at.as_deref(), Some(ts));
        }
        if is_begin && !keep_unread {
            next.reply = None;
            next.idle = None;
            next.failed = None;
        }
        if obs.op == TurnOp::Idle && previous.failed.is_none() && !keep_unread && !has_open_requests {
            next.idle = Some(IdleFact { ts: ts.to_owned(), seq });
        }
        next.requests = req.requests;
        next.latest_ts = latest_ts;
        next.hook_latest_ts = hook_latest_ts;
        next.next_seq = seq;
        return TurnReduction {
            turn: next,
            ignored: false,
            capacity_exceeded: false,
            state_noop: false,
        };
    }

    if obs.op == TurnOp::Begin {
        let duplicate = previous.began_at.as_deref().is_some_and(|b| ts.is_empty() || ts <= b);
        let began_at = if ts.is_empty() {
            previous.began_at.clone()
        } else {
            max_ts_opt(previous.began_at.as_deref(), Some(ts))
        };
        let req = req_step();
        if obs.turn_id.is_none() {
            let next = Turn {
                id: None,
                began_at,
                resumed_at: previous
                    .resumed_at
                    .clone()
                    .filter(|r| !ts.is_empty() && r.as_str() >= ts),
                failed: previous
                    .failed
                    .clone()
                    .filter(|f| !ts.is_empty() && f.ts.as_str() >= ts),
                reply: previous
                    .reply
                    .clone()
                    .filter(|r| !ts.is_empty() && r.occurred_at.as_str() >= ts),
                idle: previous
                    .idle
                    .clone()
                    .filter(|i| !ts.is_empty() && i.ts.as_str() >= ts),
                requests: req.requests,
                latest_ts,
                hook_latest_ts,
                overflow: false,
                next_seq: seq,
            };
            return TurnReduction {
                turn: next,
                ignored: false,
                capacity_exceeded: false,
                state_noop: false,
            };
        }
        if previous.id.is_some() && previous.id == id && previous.began_at.is_some() {
            return TurnReduction {
                turn: previous.clone(),
                ignored: true,
                capacity_exceeded: false,
                state_noop: true,
            };
        }
        let mut next = previous.clone();
        next.id = id.clone();
        next.began_at = began_at;
        next.requests = req.requests;
        next.latest_ts = latest_ts;
        next.hook_latest_ts = hook_latest_ts;
        next.next_seq = seq;
        return TurnReduction {
            turn: next,
            ignored: false,
            capacity_exceeded: false,
            state_noop: duplicate && previous.id.is_some() && previous.id == id,
        };
    }

    if obs.op == TurnOp::Resume {
        let h = obs.interaction.as_ref();
        let full = h.is_none_or(|x| x.key.is_none() && x.kind.is_none() && x.scope.is_none() && x.blocking != Some(false));
        let resumed_at = if full && !ts.is_empty() {
            max_ts_opt(previous.resumed_at.as_deref(), Some(ts))
        } else {
            previous.resumed_at.clone()
        };
        let req = req_step();
        if req.capacity_exceeded {
            let mut next = previous.clone();
            next.requests = req.requests;
            next.next_seq = seq;
            return TurnReduction {
                turn: next,
                ignored: false,
                capacity_exceeded: true,
                state_noop: false,
            };
        }
        let supersedes_reply = full
            && previous.reply.as_ref().is_some_and(|r| {
                (r.viewed_at_ms.is_some() || r.origin.owner_epoch == owner_epoch)
                    && (r.occurred_at.is_empty()
                        || resumed_at.as_deref().is_none_or(|rt| rt > r.occurred_at.as_str()))
            });
        let before = sig_of(previous);
        let mut next = previous.clone();
        next.id = id;
        next.resumed_at = resumed_at;
        if supersedes_reply {
            next.reply = None;
        }
        next.requests = req.requests;
        next.latest_ts = latest_ts;
        next.hook_latest_ts = hook_latest_ts;
        next.next_seq = seq;
        let after = sig_of(&next);
        return TurnReduction {
            state_noop: before.status == after.status
                && visible_open_count(&previous.requests) == visible_open_count(&next.requests),
            turn: next,
            ignored: req.ignored,
            capacity_exceeded: false,
        };
    }

    if obs.op == TurnOp::Fail {
        let boundary = max_ts_opt(previous.began_at.as_deref(), previous.resumed_at.as_deref());
        let cand = FailureFact {
            kind: obs.failure.unwrap_or(FailureKind::Failed),
            code: obs.failure_code,
            ts: ts.to_owned(),
            seq,
        };
        let failed = match previous.failed.as_ref() {
            None => Some(cand),
            Some(prev) if prev.ts.is_empty() || ts.is_empty() || ts >= prev.ts.as_str() => Some(cand),
            Some(prev) => Some(prev.clone()),
        };
        let mut next = previous.clone();
        next.id = id;
        next.failed = failed;
        next.latest_ts = latest_ts;
        next.hook_latest_ts = hook_latest_ts;
        next.next_seq = seq;
        let state_noop = boundary.as_deref().is_some_and(|b| !ts.is_empty() && ts < b);
        return TurnReduction {
            turn: next,
            ignored: false,
            capacity_exceeded: false,
            state_noop,
        };
    }

    if obs.op == TurnOp::Reply {
        let boundary = max_ts_opt(previous.began_at.as_deref(), previous.resumed_at.as_deref());
        let superseded = !obs.backfill && boundary.as_deref().is_some_and(|b| !ts.is_empty() && ts < b);
        if superseded {
            let mut next = previous.clone();
            next.id = id;
            next.latest_ts = latest_ts;
            next.hook_latest_ts = hook_latest_ts;
            next.next_seq = seq;
            return TurnReduction {
                turn: next,
                ignored: true,
                capacity_exceeded: false,
                state_noop: true,
            };
        }
        let older = previous
            .reply
            .as_ref()
            .is_some_and(|r| !r.occurred_at.is_empty() && !ts.is_empty() && ts < r.occurred_at.as_str());
        let migrated_unread = previous.reply.as_ref().is_some_and(|r| {
            r.viewed_at_ms.is_none()
                && r.origin.owner_epoch != owner_epoch
                && previous
                    .began_at
                    .as_deref()
                    .is_none_or(|b| r.occurred_at.is_empty() || b <= r.occurred_at.as_str())
        });
        let delay = if can_defer_settle
            && obs.base.policy.reply_settle_ms() > 0
            && obs.base.via == EventVia::Hook
            && obs.surface == Some(crate::types::ClientSurface::Desktop)
            && obs.turn_id.is_some()
            && completion_id.is_some()
        {
            obs.base.policy.reply_settle_ms()
        } else {
            0
        };
        let origin = reply_origin.unwrap_or_else(|| ReplyOrigin {
            owner_epoch,
            surface: obs.surface,
            tty: (!obs.tty.is_empty()).then(|| obs.tty.clone()),
            host_session_id: obs.host_session_id.clone(),
            process_id: obs.process_id.clone(),
            process_instance: obs.process_instance.clone(),
            platform: obs.base.platform,
        });
        let raw_scope = if reliable_stamp
            && (obs.surface != origin.surface || obs.tty != origin.tty.as_deref().unwrap_or(""))
        {
            Some((
                obs.surface.map_or("", crate::types::ClientSurface::as_str).to_owned(),
                obs.tty.clone(),
            ))
        } else {
            None
        };
        let cand = ReplyFact {
            completion_id,
            turn_id: reply_turn_id,
            reliable_stamp,
            raw_scope,
            occurred_at: ts.to_owned(),
            origin,
            visible_after_ms: if delay > 0 { now_ms + delay } else { 0 },
            notified: false,
            viewed_at_ms: None,
            backfill: obs.backfill,
            seq,
        };
        let same_identity = same_reply_identity(previous.reply.as_ref(), &cand, obs.base.via);
        let mut duplicate = false;
        let mut upgraded_from_backfill = false;
        let reply = if same_identity {
            duplicate = true;
            let mut kept = previous.reply.clone().expect("checked");
            // Real Hook reply matching a prior DB backfill reply MUST upgrade `backfill`
            // from `true` to `false` AND adopt the real Hook's authoritative timestamp/origin
            // boundary (preserving already-established `viewed_at_ms` & `notified`) so an
            // inflated DB timestamp never masks a genuine Hook approval occurring after the real reply.
            if kept.backfill && !obs.backfill {
                upgraded_from_backfill = true;
                kept.backfill = false;
                // Unconditionally adopt Hook's timestamp (even empty) so a DB timestamp is NEVER
                // certified as a Hook fact when upgrading a matching completion_id!
                kept.occurred_at = cand.occurred_at;
                if cand.turn_id.is_some() {
                    kept.turn_id = cand.turn_id;
                }
                kept.reliable_stamp = cand.reliable_stamp;
                kept.raw_scope = cand.raw_scope;
                kept.origin = cand.origin;
                kept.seq = cand.seq;
            }
            kept
        } else if (older || migrated_unread) && previous.reply.is_some() {
            previous.reply.clone().expect("checked")
        } else {
            cand
        };
        let mut next = previous.clone();
        next.id = id;
        next.reply = Some(reply);
        // When a real Hook reply replaces a DB backfill reply, recompute `latest_ts` from
        // Hook-certified timestamps so an inflated DB timestamp never blocks a subsequent Begin!
        next.latest_ts = if upgraded_from_backfill {
            hook_latest_ts.clone()
        } else {
            latest_ts
        };
        next.hook_latest_ts = hook_latest_ts;
        next.next_seq = seq;
        return TurnReduction {
            turn: next,
            ignored: false,
            capacity_exceeded: false,
            state_noop: !upgraded_from_backfill && (older || migrated_unread || duplicate),
        };
    }

    if obs.op == TurnOp::Idle {
        let boundary = max_ts_opt(previous.began_at.as_deref(), previous.resumed_at.as_deref());
        let superseded = boundary.as_deref().is_some_and(|b| !ts.is_empty() && ts < b);
        let source_reset = obs.base.via == EventVia::Watcher && obs.turn_id.is_none();
        let idle = match previous.idle.as_ref() {
            None => Some(IdleFact { ts: ts.to_owned(), seq }),
            Some(prev) if prev.ts.is_empty() || ts.is_empty() || ts >= prev.ts.as_str() => {
                Some(IdleFact { ts: ts.to_owned(), seq })
            }
            Some(prev) => Some(prev.clone()),
        };
        let before = sig_of(previous);
        let mut next = previous.clone();
        next.id = id;
        if source_reset {
            next.reply = None;
        }
        next.idle = idle;
        next.latest_ts = latest_ts;
        next.hook_latest_ts = hook_latest_ts;
        next.next_seq = seq;
        return TurnReduction {
            turn: next,
            ignored: false,
            capacity_exceeded: false,
            state_noop: superseded
                || before.active_failure.is_some()
                || (!source_reset && before.active_reply.is_some()),
        };
    }

    let before = sig_of(previous);
    if obs.op == TurnOp::Attention {
        let blocking = obs.interaction.as_ref().is_none_or(|h| h.blocking != Some(false));
        let stale_resumed = blocking
            && ts_opt.is_some_and(|t| previous.resumed_at.as_deref().is_some_and(|r| t < r));
        let stale_began = blocking
            && obs.turn_id.is_none()
            && ts_opt.is_some_and(|t| previous.began_at.as_deref().is_some_and(|b| t < b));
        let from_watcher = obs.base.via == EventVia::Watcher;
        let stale_viewed = ts_opt.is_some_and(|t| {
            before.active_reply.as_ref().is_some_and(|r| {
                r.viewed_at_ms.is_some()
                    && crate::interactions::can_reply_supersede_request(
                        blocking,
                        r.backfill,
                        from_watcher,
                    )
                    && !r.occurred_at.is_empty()
                    && t < r.occurred_at.as_str()
            })
        });
        if stale_resumed || stale_began || stale_viewed {
            return TurnReduction {
                turn: previous.clone(),
                ignored: true,
                capacity_exceeded: false,
                state_noop: true,
            };
        }
    }

    let req = req_step();
    if req.capacity_exceeded {
        let mut next = previous.clone();
        next.requests = req.requests;
        next.next_seq = seq;
        return TurnReduction {
            turn: next,
            ignored: false,
            capacity_exceeded: true,
            state_noop: false,
        };
    }

    let wakes_idle = obs.op == TurnOp::Progress
        && !req.ignored
        && !obs.readonly_order
        && before.active_failure.is_none()
        && before.active_reply.is_none()
        && !before.has_error_priority
        && before.active_idle.is_some();

    let mut next = previous.clone();
    next.id = id;
    if wakes_idle {
        next.idle = None;
    }
    next.requests = req.requests;
    next.latest_ts = latest_ts;
    next.hook_latest_ts = hook_latest_ts;
    next.next_seq = seq;
    let after = sig_of(&next);
    let settled = before.active_failure.is_some()
        || before.active_reply.is_some()
        || before.has_error_priority
        || (before.active_idle.is_some() && !wakes_idle);
    let progress_noop = obs.op == TurnOp::Progress && (req.ignored || settled);
    let masked_attention = obs.op == TurnOp::Attention
        && !req.ignored
        && ((after.has_error_priority && before.has_error_priority && after.status == before.status)
            || (after.status == before.status
                && visible_open_count(&previous.requests) == visible_open_count(&next.requests)
                && (before.active_reply.is_some() || before.active_idle.is_some())));

    TurnReduction {
        turn: next,
        ignored: req.ignored || masked_attention,
        capacity_exceeded: false,
        state_noop: req.ignored || progress_noop || masked_attention,
    }
}

pub fn mark_turn_viewed(turn: &Turn, resolved_ts: &str, now_ms: i64) -> (Turn, bool) {
    let boundary = turn.reply.as_ref().map(|r| (r.occurred_at.as_str(), r.seq));
    let reply_is_backfill = turn.reply.as_ref().is_some_and(|r| r.backfill);
    let (requests, exceeded) =
        mark_open_exact_resolved(&turn.requests, resolved_ts, boundary, reply_is_backfill);
    if exceeded {
        let mut next = turn.clone();
        next.requests = requests;
        return (next, true);
    }
    let mut next = turn.clone();
    if let Some(ref mut r) = next.reply {
        r.viewed_at_ms = Some(now_ms);
    }
    next.requests = requests;
    (next, false)
}

pub fn should_release_children_on_turn(
    obs: &TurnObservation,
    status: &str,
    preserve: bool,
    new_turn: bool,
) -> bool {
    !preserve
        && ((new_turn && is_running_status(status))
            || (obs.execution_seq.is_some()
                && (is_completion_status(status) || status == "idle" || is_failure_status(status))))
}

pub fn reply_notification_ready(
    previous: Option<&Session>,
    next_turn: &Turn,
    status: &str,
    switched: bool,
    has_error: bool,
    ctx: Option<&SignalContext<'_>>,
    now_ms: i64,
) -> bool {
    if !is_completion_status(status) || has_error {
        return false;
    }
    let Some(ref reply) = next_turn.reply else {
        return false;
    };
    if reply.notified {
        return false;
    }
    let Some(prev) = previous else {
        return true;
    };
    if switched {
        return true;
    }
    let prev_sig = derive_signal(prev, ctx, now_ms);
    !(is_completion_status(&prev_sig.status)
        && (reply.completion_id.is_none()
            || prev.execution.current.reply.as_ref().and_then(|r| r.completion_id.as_deref())
                == reply.completion_id.as_deref()))
}
