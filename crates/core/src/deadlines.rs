use crate::interactions::earliest_request_deadline_ms;
use crate::lifecycle::{has_settling_fact, is_presence_pinned};
use crate::limits::{has_critical_pending_turn, PENDING_TURN_STALE_MS};
use crate::store::CoreStore;
use crate::types::{
    is_completion_status, SignalColor, CURRENT_STATE_LIVENESS_TIMEOUT_MS,
    CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS, DESKTOP_DORMANT_RETENTION_MS,
};

fn earlier(a: Option<i64>, b: Option<i64>) -> Option<i64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

pub fn next_memory_deadline_ms(store: &CoreStore, now_ms: i64) -> Option<i64> {
    let mut next: Option<i64> = None;
    for &at in store.watcher_leases.values() {
        next = earlier(next, Some(now_ms.max(at + CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS + 1)));
    }
    for session in store.sessions.values() {
        let turn = &session.execution.current;
        let sig = store.derived_signal(session, now_ms);
        if let Some(ref reply) = turn.reply
            && reply.viewed_at_ms.is_none()
        {
            if reply.visible_after_ms > 0 {
                next = earlier(next, Some(now_ms.max(reply.visible_after_ms)));
            } else if !reply.notified && !sig.has_error_priority && is_completion_status(&sig.status) {
                next = earlier(next, Some(now_ms));
            }
        }
        next = earlier(next, earliest_request_deadline_ms(&turn.requests, now_ms));
        for pending in session.execution.pending.values() {
            let stale_at = pending.first_seen_ms + PENDING_TURN_STALE_MS + 1;
            if stale_at > now_ms {
                next = earlier(next, Some(stale_at));
            }
        }
        if sig.color == SignalColor::Green
            && !has_settling_fact(Some(session))
            && !has_critical_pending_turn(session)
        {
            if let Some(dormant) = session.dormant_since_ms {
                next = earlier(next, Some(now_ms.max(dormant + DESKTOP_DORMANT_RETENTION_MS)));
            } else if !store.is_lease_healthy(session.watcher_lease.as_deref(), now_ms) {
                next = earlier(
                    next,
                    Some(now_ms.max(session.observed_at_ms + CURRENT_STATE_LIVENESS_TIMEOUT_MS + 1)),
                );
            }
        }
    }
    for presence in store.presence.values() {
        if is_presence_pinned(presence, store) {
            continue;
        }
        if !store.is_lease_healthy(presence.watcher_lease.as_deref(), now_ms) {
            next = earlier(
                next,
                Some(now_ms.max(presence.observed_at_ms + CURRENT_STATE_LIVENESS_TIMEOUT_MS + 1)),
            );
        }
    }
    let receipt_due = store.receipts.next_expiry_ms(
        now_ms,
        |k| store.sessions.contains_key(k),
        |l| store.is_lease_healthy(l, now_ms),
    );
    earlier(next, receipt_due)
}
