use crate::interactions::{count_open_requests, has_pending_settle_request, promote_due_requests};
use crate::limits::{has_critical_pending_turn, MAX_RECONCILE_RECEIPTS};
use crate::model::{
    Presence, ReconcileMeta, RecordReceiptInput, Session, SessionKey, StateChanges,
};
use crate::owner::is_on_origin_surface;
use crate::signal::{derive_signal, migrated_unread_reply};
use crate::store::CoreStore;
use crate::types::{
    is_actionable_attention_status, is_completion_status, ClientSurface, EventVia, SignalColor,
    CURRENT_STATE_LIVENESS_TIMEOUT_MS, CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS,
    DESKTOP_DORMANT_RETENTION_MS,
};
use std::collections::{BTreeMap, BTreeSet};

pub fn has_settling_fact(session: Option<&Session>) -> bool {
    let Some(s) = session else {
        return false;
    };
    let reply_settling = s
        .execution
        .current
        .reply
        .as_ref()
        .is_some_and(|r| r.viewed_at_ms.is_none() && r.visible_after_ms > 0);
    reply_settling || has_pending_settle_request(&s.execution.current.requests)
}

pub fn is_resumable_session(
    owner_via: EventVia,
    surface: Option<ClientSurface>,
    tty: Option<&str>,
    dormant_since_ms: Option<i64>,
) -> bool {
    if tty.is_some_and(|t| !t.is_empty())
        || matches!(surface, Some(ClientSurface::Terminal | ClientSurface::Unknown))
    {
        return false;
    }
    surface == Some(ClientSurface::Desktop)
        || owner_via == EventVia::Connector
        || dormant_since_ms.is_some()
}

pub struct ReadReceiptLifecycle {
    pub status: &'static str,
    pub terminal: bool,
    pub resume_background: bool,
    pub dormant_since_ms: Option<i64>,
}

pub fn decide_read_receipt_lifecycle(
    session: &Session,
    has_active_bg: bool,
    current_status: &str,
    now_ms: i64,
    has_pending_work: bool,
) -> ReadReceiptLifecycle {
    if has_active_bg && is_completion_status(current_status) {
        return ReadReceiptLifecycle {
            status: "running",
            terminal: false,
            resume_background: true,
            dormant_since_ms: None,
        };
    }
    let keep_dormant = is_resumable_session(
        session.execution.owner_via,
        session.owner.surface,
        session.owner.tty.as_deref(),
        session.dormant_since_ms,
    );
    ReadReceiptLifecycle {
        status: "confirmed",
        terminal: !keep_dormant && !has_pending_work,
        resume_background: false,
        dormant_since_ms: (keep_dormant && !has_pending_work).then_some(now_ms),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn decide_turn_dormancy(
    owner_via: EventVia,
    surface: Option<ClientSurface>,
    tty: Option<&str>,
    status: &str,
    passive: bool,
    preserve_state: bool,
    previous_dormant_since_ms: Option<i64>,
    now_ms: i64,
) -> Option<i64> {
    let s = status.to_ascii_lowercase();
    if is_resumable_session(owner_via, surface, tty, previous_dormant_since_ms)
        && matches!(s.as_str(), "confirmed" | "idle" | "presence")
    {
        return Some(previous_dormant_since_ms.unwrap_or(now_ms));
    }
    if preserve_state || (passive && previous_dormant_since_ms.is_some()) {
        previous_dormant_since_ms
    } else {
        None
    }
}

pub enum HookEndDecision {
    Retire,
    KeepDormant {
        status: String,
        dormant_since_ms: Option<i64>,
        preserve_state: bool,
        noop_replay: bool,
        fallback_origin: bool,
    },
}

pub fn decide_hook_session_end(
    session: Option<&Session>,
    now_ms: i64,
    store: &CoreStore,
) -> HookEndDecision {
    let Some(s) = session else {
        return HookEndDecision::Retire;
    };
    let ctx = store.signal_context();
    let sig = derive_signal(s, Some(&ctx), now_ms);
    if migrated_unread_reply(s).is_some() {
        let on_migrated = !is_on_origin_surface(s);
        return HookEndDecision::KeepDormant {
            status: if on_migrated { "waiting_confirm".to_owned() } else { sig.status },
            dormant_since_ms: None,
            preserve_state: !on_migrated,
            noop_replay: false,
            fallback_origin: on_migrated,
        };
    }
    if has_settling_fact(Some(s)) {
        return HookEndDecision::KeepDormant {
            status: sig.status,
            dormant_since_ms: None,
            preserve_state: true,
            noop_replay: false,
            fallback_origin: false,
        };
    }
    if s.owner.tty.is_some()
        || (s.owner.surface != Some(ClientSurface::Desktop) && s.dormant_since_ms.is_none())
    {
        return HookEndDecision::Retire;
    }
    let has_unsettled = sig.active_reply.as_ref().is_some_and(|r| r.viewed_at_ms.is_none())
        || count_open_requests(&s.execution.current.requests) > 0;
    if is_completion_status(&sig.status)
        || is_actionable_attention_status(&sig.status)
        || sig.color == SignalColor::Red
        || has_unsettled
    {
        return HookEndDecision::KeepDormant {
            status: sig.status,
            dormant_since_ms: None,
            preserve_state: true,
            noop_replay: false,
            fallback_origin: false,
        };
    }
    let next_status = if sig.status == "confirmed" { "confirmed" } else { "idle" };
    HookEndDecision::KeepDormant {
        status: next_status.to_owned(),
        dormant_since_ms: Some(s.dormant_since_ms.unwrap_or(now_ms)),
        preserve_state: false,
        noop_replay: s.dormant_since_ms.is_some() && sig.status == next_status,
        fallback_origin: false,
    }
}

pub fn is_session_alive(session: &Session, store: &CoreStore, now_ms: i64) -> bool {
    let ctx = store.signal_context();
    if derive_signal(session, Some(&ctx), now_ms).color != SignalColor::Green {
        return true;
    }
    if has_settling_fact(Some(session)) || has_critical_pending_turn(session) {
        return true;
    }
    if let Some(dormant) = session.dormant_since_ms {
        return now_ms - dormant < DESKTOP_DORMANT_RETENTION_MS;
    }
    now_ms - session.observed_at_ms <= CURRENT_STATE_LIVENESS_TIMEOUT_MS
        || store.is_lease_healthy(session.watcher_lease.as_deref(), now_ms)
}

pub fn is_presence_pinned(presence: &Presence, store: &CoreStore) -> bool {
    presence.is_process_presence
        && store
            .bindings
            .get(&presence.task_id)
            .is_some_and(|b| b.switch_capacity_reached)
}

pub fn is_presence_alive(presence: &Presence, store: &CoreStore, now_ms: i64) -> bool {
    if is_presence_pinned(presence, store) {
        return true;
    }
    now_ms - presence.observed_at_ms <= CURRENT_STATE_LIVENESS_TIMEOUT_MS
        || store.is_lease_healthy(presence.watcher_lease.as_deref(), now_ms)
}

pub struct TickOutcome {
    pub changes: StateChanges,
    pub settled_notification_projects: Vec<String>,
    pub has_changes: bool,
}

pub fn reduce_tick(store: &CoreStore, now_ms: i64) -> TickOutcome {
    let ctx = store.signal_context();
    let mut promoted_map: BTreeMap<SessionKey, Session> = BTreeMap::new();
    let mut settled_notifications: Vec<(String, SessionKey)> = Vec::new();
    let mut rep_seq = store.representative_seq;

    for session in store.sessions.values() {
        let mut next = session.clone();
        let mut mutated = false;
        let (promoted_reqs, req_changed) = promote_due_requests(&next.execution.current.requests, now_ms);
        if req_changed {
            let before_sig = derive_signal(&next, Some(&ctx), now_ms);
            let mut cand = next.clone();
            cand.execution.current.requests = promoted_reqs;
            let after_sig = derive_signal(&cand, Some(&ctx), now_ms);
            let vis_chg = after_sig.status != before_sig.status || after_sig.color != before_sig.color;
            rep_seq += 1;
            cand.generation = store.gen_for(&format!("tick:{}", next.key));
            cand.representative_seq = rep_seq;
            if vis_chg && !after_sig.has_error_priority && !before_sig.has_error_priority {
                cand.changed_at_ms = now_ms;
                cand.representative_at_ms = now_ms;
            }
            next = cand;
            mutated = true;
        }
        if let Some(ref reply) = next.execution.current.reply
            && reply.viewed_at_ms.is_none()
            && now_ms >= reply.visible_after_ms
            && (reply.visible_after_ms > 0 || !reply.notified)
        {
            let was_settling = reply.visible_after_ms > 0;
            let mut cleared = next.clone();
            if was_settling
                && let Some(ref mut r) = cleared.execution.current.reply
            {
                r.visible_after_ms = 0;
            }
            let sig = derive_signal(&cleared, Some(&ctx), now_ms);
            let can_notify = !reply.notified && !sig.has_error_priority && is_completion_status(&sig.status);
            if was_settling || can_notify {
                if can_notify
                    && let Some(ref mut r) = cleared.execution.current.reply
                {
                    r.notified = true;
                }
                if was_settling {
                    rep_seq += 1;
                    cleared.generation = store.gen_for(&format!("tickr:{}", next.key));
                    cleared.representative_seq = rep_seq;
                }
                if can_notify {
                    settled_notifications.push((cleared.location.project_id.clone(), cleared.key.clone()));
                }
                next = cleared;
                mutated = true;
            }
        }
        if mutated {
            promoted_map.insert(next.key.clone(), next);
        }
    }

    // Plan prune changes against promoted session view
    let mut active_leases: BTreeMap<String, i64> = BTreeMap::new();
    let mut remove_expired_leases = Vec::new();
    for (lease, &at) in &store.watcher_leases {
        if now_ms - at >= 0 && now_ms - at <= CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS {
            active_leases.insert(lease.clone(), at);
        } else {
            remove_expired_leases.push(lease.clone());
        }
    }
    let lease_ok = |l: Option<&str>| l.is_some_and(|name| active_leases.contains_key(name));
    let session_at = |k: &str| promoted_map.get(k).or_else(|| store.sessions.get(k));
    let presence_live = |p: &Presence| {
        is_presence_pinned(p, store)
            || now_ms - p.observed_at_ms <= CURRENT_STATE_LIVENESS_TIMEOUT_MS
            || lease_ok(p.watcher_lease.as_deref())
    };
    let proc_pres_live = |pid: &str, agent: &str, platform: crate::types::EventPlatform, tty: &str| {
        store.presence.values().any(|p| {
            p.is_process_presence
                && p.task_id == pid
                && p.agent == agent
                && p.platform == platform
                && p.tty.as_deref() == Some(tty)
                && presence_live(p)
        })
    };

    let mut pinned_pids: BTreeSet<String> = BTreeSet::new();
    for k in store.sessions.keys() {
        let s = session_at(k).expect("exists");
        if let Some(ref r) = s.execution.current.reply
            && r.viewed_at_ms.is_none()
            && s.owner.epoch > 1
            && let Some(opid) = r.origin.process_id.as_deref().or(s.owner.origin_process_id.as_deref())
        {
            pinned_pids.insert(opid.to_owned());
        }
    }

    let mut remove_bindings = Vec::new();
    let mut remove_retired_owners = Vec::new();
    let mut set_retired_owners = Vec::new();
    for (pid, b) in &store.bindings {
        if b.switch_capacity_reached
            || pinned_pids.contains(pid)
            || (now_ms - b.observed_at_ms >= 0 && now_ms - b.observed_at_ms <= CURRENT_STATE_LIVENESS_TIMEOUT_MS)
            || proc_pres_live(pid, &b.agent, b.platform, &b.tty)
        {
            continue;
        }
        remove_bindings.push(pid.clone());
        remove_retired_owners.push(pid.clone());
    }
    let removed_bind_set: BTreeSet<&str> = remove_bindings.iter().map(String::as_str).collect();
    for (pid, list) in &store.retired_owners {
        if (store.bindings.contains_key(pid) && !removed_bind_set.contains(pid.as_str()))
            || pinned_pids.contains(pid)
        {
            continue;
        }
        let kept: Vec<_> = list
            .iter()
            .filter(|r| {
                now_ms - r.observed_at_ms <= CURRENT_STATE_LIVENESS_TIMEOUT_MS
                    || proc_pres_live(pid, &r.agent, r.platform, &r.tty)
            })
            .cloned()
            .collect();
        if kept.is_empty() {
            remove_retired_owners.push(pid.clone());
        } else if kept.len() != list.len() {
            set_retired_owners.push((pid.clone(), kept));
        }
    }

    let mut remove_sessions = Vec::new();
    let mut clear_reconcile_receipts = Vec::new();
    for k in store.sessions.keys() {
        let s = session_at(k).expect("exists");
        let alive = derive_signal(s, Some(&ctx), now_ms).color != SignalColor::Green
            || has_settling_fact(Some(s))
            || has_critical_pending_turn(s)
            || match s.dormant_since_ms {
                Some(d) => now_ms - d < DESKTOP_DORMANT_RETENTION_MS,
                None => {
                    now_ms - s.observed_at_ms <= CURRENT_STATE_LIVENESS_TIMEOUT_MS
                        || lease_ok(s.watcher_lease.as_deref())
                }
            };
        if alive {
            continue;
        }
        remove_sessions.push(s.key.clone());
        if let Some(rec) = store.receipts.get_reconcile(&s.key) {
            let keep = rec.completion_id.is_some()
                || (rec
                    .reconcile
                    .as_ref()
                    .is_some_and(|r| r.completion_observed_at_ms.is_some())
                    && lease_ok(s.watcher_lease.as_deref()));
            if !keep {
                clear_reconcile_receipts.push(s.key.clone());
            }
        }
    }

    let mut remove_presences = Vec::new();
    for p in store.presence.values() {
        if presence_live(p) {
            continue;
        }
        remove_presences.push(p.key.clone());
        if p.is_process_presence
            && let Some(bound) = store.bindings.get(&p.task_id)
            && !bound.switch_capacity_reached
            && !pinned_pids.contains(&p.task_id)
            && bound.platform == p.platform
            && p.tty.as_deref().is_none_or(|t| t == bound.tty)
        {
            remove_bindings.push(p.task_id.clone());
            remove_retired_owners.push(p.task_id.clone());
        }
    }

    let prune_retired_unbound: Vec<_> = store
        .retired_unbound
        .iter()
        .filter(|(_, e)| now_ms - e.observed_at_ms > CURRENT_STATE_LIVENESS_TIMEOUT_MS)
        .map(|(k, _)| k.clone())
        .collect();
    let prune_retired_interactions: Vec<_> = store
        .retired_interactions
        .iter()
        .filter(|(_, (_, at))| now_ms - *at > CURRENT_STATE_LIVENESS_TIMEOUT_MS)
        .map(|(k, _)| k.clone())
        .collect();

    let removed_set: BTreeSet<&str> = remove_sessions.iter().map(String::as_str).collect();
    let receipts_prunable = store.receipts.has_prunable(
        now_ms,
        |k| store.sessions.contains_key(k) && !removed_set.contains(k),
        lease_ok,
    );
    let upsert_sessions: Vec<Session> = promoted_map
        .into_values()
        .filter(|s| !removed_set.contains(s.key.as_str()))
        .collect();
    let settled_notification_projects: Vec<String> = settled_notifications
        .into_iter()
        .filter(|(_, k)| !removed_set.contains(k.as_str()))
        .map(|(pid, _)| pid)
        .collect();

    let has_changes = !remove_expired_leases.is_empty()
        || !remove_bindings.is_empty()
        || !remove_retired_owners.is_empty()
        || !set_retired_owners.is_empty()
        || !remove_sessions.is_empty()
        || !remove_presences.is_empty()
        || !clear_reconcile_receipts.is_empty()
        || !prune_retired_unbound.is_empty()
        || !prune_retired_interactions.is_empty()
        || receipts_prunable
        || !upsert_sessions.is_empty();

    TickOutcome {
        changes: StateChanges {
            upsert_sessions,
            remove_sessions,
            remove_presences,
            remove_bindings,
            remove_retired_owners,
            set_retired_owners,
            clear_reconcile_receipts,
            prune_retired_unbound,
            prune_retired_interactions,
            remove_expired_leases,
            prune_receipts: true,
            ..StateChanges::default()
        },
        settled_notification_projects,
        has_changes,
    }
}

pub fn reduce_dismiss_agent(store: &CoreStore, agent: &str, now_ms: i64) -> (StateChanges, Vec<String>, bool) {
    let canonical = store.tool_info.canonical_id(agent);
    let presence_task_ids: Vec<String> = store
        .presence
        .values()
        .filter(|p| store.tool_info.canonical_id(&p.agent) == canonical)
        .map(|p| p.task_id.clone())
        .collect();

    let ctx = store.signal_context();
    let mut to_retire = Vec::new();
    let mut new_reconcile_slots = 0usize;
    for s in store.sessions.values() {
        if store.tool_info.canonical_id(&s.agent) != canonical {
            continue;
        }
        let sig = derive_signal(s, Some(&ctx), now_ms);
        let cid = is_completion_status(&sig.status)
            .then(|| sig.active_reply.as_ref().and_then(|r| r.completion_id.clone()))
            .flatten();
        let tid = sig.active_reply.as_ref().and_then(|r| r.turn_id.clone());
        if cid.is_some() && store.receipts.get_reconcile(&s.key).is_none() {
            new_reconcile_slots += 1;
        }
        to_retire.push((s, cid, tid));
    }

    let can_ack_all = store.receipts.reconcile_size() + new_reconcile_slots <= MAX_RECONCILE_RECEIPTS;
    let mut remove_sessions = Vec::new();
    let mut record_receipts = Vec::new();
    for (s, cid, tid) in to_retire {
        if let Some(completion_id) = cid {
            let has_rec = store.receipts.get_reconcile(&s.key).is_some();
            if !has_rec && !can_ack_all {
                record_receipts.push(RecordReceiptInput {
                    platform: s.platform,
                    agent: s.agent.clone(),
                    task_id: s.task_id.clone(),
                    completion_id: Some(completion_id),
                    turn_id: tid,
                    watcher_lease: s.watcher_lease.clone(),
                    ..RecordReceiptInput::default()
                });
                continue;
            }
            record_receipts.push(RecordReceiptInput {
                platform: s.platform,
                agent: s.agent.clone(),
                task_id: s.task_id.clone(),
                completion_id: Some(completion_id),
                turn_id: tid,
                watcher_lease: s.watcher_lease.clone(),
                reconcile: (!has_rec).then(|| ReconcileMeta {
                    project_id: s.location.project_id.clone(),
                    source: EventVia::Desktop,
                    generation: store.gen_for(&format!("dismiss:{}", s.key)),
                    completion_observed_at_ms: Some(s.changed_at_ms),
                    hook_completion: s.execution.boundary_ts.is_some(),
                }),
                ..RecordReceiptInput::default()
            });
        }
        remove_sessions.push(s.key.clone());
    }
    let removed_any = !remove_sessions.is_empty();
    (
        StateChanges {
            remove_sessions,
            record_receipts,
            ..StateChanges::default()
        },
        presence_task_ids,
        removed_any,
    )
}
