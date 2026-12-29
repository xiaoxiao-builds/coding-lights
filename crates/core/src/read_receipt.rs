use crate::background::is_background_incomplete;
use crate::interactions::count_open_requests;
use crate::lifecycle::{decide_read_receipt_lifecycle, is_presence_alive, is_session_alive};
use crate::model::{
    session_key, Decision, EventDecision, LifecycleHint, ReadReceiptObservation, ReconcileMeta,
    RecordReceiptInput, ReplyFact, Session, StateChanges, TurnObservation, ViewProof,
};
use crate::ordering::retired_interactions_key;
use crate::owner::{has_process_identity_conflict, is_retired_tag, origin_identity_of};
use crate::signal::{has_active_background_work, migrated_unread_reply, safe_message};
use crate::store::CoreStore;
use crate::turn::mark_turn_viewed;
use crate::types::{
    is_competing_terminal_task, is_completion_status, ClientSurface, EventVia, ReadReceiptSurface,
    RowKind, TurnOp, CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR, CURRENT_TASK_CAPACITY_ERROR,
    STALE_ACKNOWLEDGEMENT_ERROR,
};
use std::collections::BTreeSet;

pub fn has_reliable_reply_stamp(obs: &TurnObservation) -> bool {
    obs.op == TurnOp::Reply
        && matches!(obs.base.via, EventVia::Hook | EventVia::Connector)
        && obs.completion_id.is_none()
        && !obs.base.nano_ts.is_empty()
}

pub fn reply_stamp_of(reply: Option<&ReplyFact>) -> Option<&str> {
    reply
        .filter(|r| r.reliable_stamp && !r.occurred_at.is_empty())
        .map(|r| r.occurred_at.as_str())
}

pub fn is_replay_of_viewed_reply(
    store: &CoreStore,
    obs: &TurnObservation,
    project_id: &str,
    completion_id: Option<&str>,
    existing: Option<&Session>,
    now_ms: i64,
) -> bool {
    if obs.op != TurnOp::Reply {
        return false;
    }
    let reply = existing.and_then(|e| e.execution.current.reply.as_ref());
    let stamp = has_reliable_reply_stamp(obs).then_some(obs.base.nano_ts.as_str());
    let reply_stamp = reply_stamp_of(reply);
    if let Some(r) = reply
        && r.viewed_at_ms.is_some()
    {
        if completion_id.is_some() || r.completion_id.is_some() {
            if completion_id.is_some() && r.completion_id.as_deref() == completion_id {
                return true;
            }
        } else if stamp.is_some() && reply_stamp.is_some() {
            if reply_stamp == stamp {
                return true;
            }
        } else if !obs.base.nano_ts.is_empty()
            && !r.occurred_at.is_empty()
            && obs.base.nano_ts.as_str() <= r.occurred_at.as_str()
        {
            return true;
        }
    }
    let quiet = || match existing {
        None => true,
        Some(ex) => {
            let sig = store.derived_signal(ex, now_ms);
            sig.status == "confirmed"
                || sig.status == "idle"
                || (sig.status == "running" && has_active_background_work(ex))
        }
    };
    if let Some(cid) = completion_id {
        if store.receipts.has_exact_replay(
            obs.base.platform,
            &obs.base.agent,
            &obs.base.task_id,
            cid,
            now_ms,
        ) {
            return existing.is_none_or(|e| e.platform == obs.base.platform);
        }
        let rec = store
            .receipts
            .get_reconcile(&session_key(&obs.base.agent, &obs.base.task_id, project_id));
        let exact_rec = rec
            .filter(|r| r.platform == obs.base.platform && r.completion_id.as_deref() == Some(cid))
            .or_else(|| {
                store.receipts.find_replay_reconcile(
                    obs.base.platform,
                    &obs.base.agent,
                    &obs.base.task_id,
                    cid,
                )
            });
        if exact_rec.is_some() && existing.is_none_or(|e| e.platform == obs.base.platform) {
            return true;
        }
        return obs.completion_id.is_none()
            && obs.turn_id.is_some()
            && quiet()
            && store.receipts.has_local_stamp(
                obs.base.platform,
                &obs.base.agent,
                &obs.base.task_id,
                project_id,
                None,
                None,
                None,
                obs.turn_id.as_deref(),
                now_ms,
            )
            && existing.is_none_or(|e| e.platform == obs.base.platform);
    }
    if stamp.is_none() {
        return obs.completion_id.is_none()
            && obs.turn_id.is_some()
            && quiet()
            && store.receipts.has_local_stamp(
                obs.base.platform,
                &obs.base.agent,
                &obs.base.task_id,
                project_id,
                None,
                None,
                None,
                obs.turn_id.as_deref(),
                now_ms,
            );
    }
    quiet()
        && store.receipts.has_local_stamp(
            obs.base.platform,
            &obs.base.agent,
            &obs.base.task_id,
            project_id,
            obs.surface,
            (!obs.tty.is_empty()).then_some(obs.tty.as_str()),
            stamp,
            obs.turn_id.as_deref(),
            now_ms,
        )
}

fn terminal_view_is_ambiguous(
    store: &CoreStore,
    target: &Session,
    proof_tty: Option<&str>,
    now_ms: i64,
) -> bool {
    let Some(proof_tty) = proof_tty else {
        return false;
    };
    if store.missed_tasks_incomplete {
        return true;
    }
    let orig = origin_identity_of(target);
    let expected_pid = orig.as_ref().and_then(|o| o.process_id.as_deref());
    let expected_inst = orig.as_ref().and_then(|o| o.process_instance.as_deref());
    for other in store.sessions.values() {
        if other.key == target.key || !is_session_alive(other, store, now_ms) {
            continue;
        }
        let other_sig = store.derived_signal(other, now_ms);
        if other.owner.surface != Some(ClientSurface::Desktop)
            && is_competing_terminal_task(
                &target.location.project_id,
                &target.agent,
                &target.task_id,
                Some(proof_tty),
                target.platform,
                &other.location.project_id,
                &other.agent,
                &other.task_id,
                other.owner.tty.as_deref(),
                other.platform,
                &other_sig.status,
            )
        {
            return true;
        }
        if other.platform == target.platform
            && other.owner.surface == Some(ClientSurface::Terminal)
            && other.owner.tty.as_deref() == Some(proof_tty)
            && (other
                .owner
                .process_id
                .as_deref()
                .is_some_and(|p| Some(p) != expected_pid)
                || other
                    .owner
                    .process_instance
                    .as_deref()
                    .is_some_and(|pi| Some(pi) != expected_inst))
        {
            return true;
        }
        if let Some(ref r) = other.execution.current.reply
            && other.platform == target.platform
            && r.viewed_at_ms.is_none()
            && r.origin.surface == Some(ClientSurface::Terminal)
            && r.origin.tty.as_deref() == Some(proof_tty)
        {
            return true;
        }
    }
    let mut live_proc_ids = BTreeSet::new();
    for p in store.presence.values() {
        if p.is_process_presence
            && p.platform == target.platform
            && p.tty.as_deref() == Some(proof_tty)
            && is_presence_alive(p, store, now_ms)
        {
            if expected_pid.is_some_and(|ep| p.task_id != ep) {
                return true;
            }
            live_proc_ids.insert(p.task_id.as_str());
        }
    }
    expected_pid.is_none() && live_proc_ids.len() > 1
}

fn verify_view_proof(
    store: &CoreStore,
    obs: &ReadReceiptObservation,
    session: &Session,
    now_ms: i64,
) -> (bool, Option<String>) {
    let Some(ref reply) = session.execution.current.reply else {
        return (false, None);
    };
    match &obs.proof {
        ViewProof::ExactResult { completion_id } => (
            reply.completion_id.as_deref() == Some(completion_id.as_str()),
            None,
        ),
        ViewProof::ObservedSurface {
            surface,
            tty,
            host_session_id,
            process_id,
            process_instance,
        } => {
            let Some(proof_surface) = *surface else {
                return (false, None);
            };
            let Some(origin) = origin_identity_of(session) else {
                return (false, None);
            };
            if origin.surface == Some(ClientSurface::Unknown) {
                return (false, None);
            }
            if origin.surface == Some(ClientSurface::Terminal) || origin.tty.is_some() {
                let Some(origin_tty) = origin.tty.as_deref() else {
                    return (false, None);
                };
                if proof_surface != ReadReceiptSurface::Terminal
                    || tty.as_deref() != Some(origin_tty)
                {
                    return (false, None);
                }
                let mig = migrated_unread_reply(session).is_some();
                let expected_pid = origin.process_id.as_deref();
                let expected_inst = origin.process_instance.as_deref();
                if process_instance.is_some() && process_instance.as_deref() != expected_inst {
                    return (false, None);
                }
                let is_s_live = |s: &Session| is_session_alive(s, store, now_ms);
                let is_p_live = |p: &crate::model::Presence| is_presence_alive(p, store, now_ms);
                if let Some(ep) = expected_pid
                    && has_process_identity_conflict(
                        store,
                        ep,
                        &session.task_id,
                        session.platform,
                        origin_tty,
                        Some(&is_s_live),
                        Some(&is_p_live),
                    )
                {
                    return (false, None);
                }
                if let Some(pp) = process_id.as_deref() {
                    let bound = store.bindings.get(pp);
                    let retired = store
                        .retired_owners
                        .get(pp)
                        .is_some_and(|list| list.iter().any(|r| r.session_task_id == session.task_id));
                    if expected_pid != Some(pp)
                        || bound.is_some_and(|b| b.session_task_id != session.task_id)
                        || (retired && !mig)
                    {
                        return (false, None);
                    }
                }
                if mig
                    && session.owner.surface == Some(ClientSurface::Terminal)
                    && session.owner.tty.as_deref() == Some(origin_tty)
                    && ((expected_pid.is_some()
                        && session.owner.process_id.is_some()
                        && session.owner.process_id.as_deref() != expected_pid)
                        || (expected_inst.is_some()
                            && session.owner.process_instance.is_some()
                            && session.owner.process_instance.as_deref() != expected_inst))
                {
                    return (false, None);
                }
                return (true, Some(origin_tty.to_owned()));
            }
            if proof_surface != ReadReceiptSurface::Desktop
                || tty.is_some()
                || process_id.is_some()
                || process_instance.is_some()
            {
                return (false, None);
            }
            if migrated_unread_reply(session).is_some() {
                if let Some(oh) = origin.host_session_id.as_deref() {
                    return (host_session_id.as_deref() == Some(oh), None);
                }
                if host_session_id.is_some() {
                    return (false, None);
                }
                return (
                    session.owner.tty.is_none()
                        && session.owner.host_session_id.is_none()
                        && session.owner.surface == origin.surface
                        && session.owner.process_instance == origin.process_instance,
                    None,
                );
            }
            if let Some(ph) = host_session_id.as_deref()
                && is_retired_tag(&session.owner, None, Some(ph), None, None)
            {
                return (false, None);
            }
            if let (Some(oh), Some(ph)) = (origin.host_session_id.as_deref(), host_session_id.as_deref())
                && ph != oh
            {
                return (false, None);
            }
            if session.owner.tty.is_some()
                || matches!(
                    session.owner.surface,
                    Some(ClientSurface::Terminal | ClientSurface::Unknown)
                )
            {
                return (false, None);
            }
            (true, None)
        }
    }
}

pub fn reduce_read_receipt(
    store: &CoreStore,
    obs: &ReadReceiptObservation,
    now_ms: i64,
) -> Decision {
    let key = session_key(&obs.base.agent, &obs.base.task_id, &obs.base.project_id);
    let Some(existing) = store.sessions.get(&key) else {
        return Decision::Reject {
            error: STALE_ACKNOWLEDGEMENT_ERROR.to_owned(),
            capacity_missed: false,
        };
    };
    if existing.location.project_id != obs.base.project_id
        || existing.platform != obs.base.platform
        || existing.generation != obs.expected_generation
    {
        return Decision::Reject {
            error: STALE_ACKNOWLEDGEMENT_ERROR.to_owned(),
            capacity_missed: false,
        };
    }
    if obs.base.policy.supports_background()
        && is_background_incomplete(store, &obs.base.task_id, &obs.base.agent, obs.base.platform)
    {
        return Decision::Reject {
            error: STALE_ACKNOWLEDGEMENT_ERROR.to_owned(),
            capacity_missed: false,
        };
    }
    let sig = store.derived_signal(existing, now_ms);
    let Some(ref active_reply) = sig.active_reply else {
        return Decision::Reject {
            error: STALE_ACKNOWLEDGEMENT_ERROR.to_owned(),
            capacity_missed: false,
        };
    };
    if sig.reply_settling
        || sig.has_error_priority
        || !is_completion_status(&sig.status)
        || (obs.base.policy.requires_completion_id_for_ack()
            && active_reply.completion_id.is_some()
            && obs.completion_id.is_none())
        || active_reply.completion_id != obs.completion_id
    {
        return Decision::Reject {
            error: STALE_ACKNOWLEDGEMENT_ERROR.to_owned(),
            capacity_missed: false,
        };
    }
    let (authorized, proof_tty) = verify_view_proof(store, obs, existing, now_ms);
    let receipt_source_matches = !obs.base.policy.desktop_read_receipt_via_watcher()
        || matches!(obs.proof, ViewProof::ExactResult { .. })
        || if proof_tty.is_some() || existing.owner.tty.is_some() {
            obs.base.via == EventVia::Desktop && obs.surface != Some(ReadReceiptSurface::Desktop)
        } else {
            obs.base.via == EventVia::Watcher && obs.surface == Some(ReadReceiptSurface::Desktop)
        };
    if !authorized
        || !receipt_source_matches
        || terminal_view_is_ambiguous(store, existing, proof_tty.as_deref(), now_ms)
    {
        return Decision::Reject {
            error: STALE_ACKNOWLEDGEMENT_ERROR.to_owned(),
            capacity_missed: false,
        };
    }

    let independent_replay_only = obs.completion_id.is_some()
        && existing.execution.owner_via == EventVia::Hook
        && existing.owner.surface == Some(ClientSurface::Terminal)
        && existing.owner.tty.is_some();
    let can_remember_reconcile =
        !obs.base.policy.requires_completion_id_for_ack() || obs.completion_id.is_some();
    if !independent_replay_only
        && can_remember_reconcile
        && !store.receipts.can_accept_reconcile(
            &key,
            |k| store.sessions.contains_key(k),
            |l| store.is_lease_healthy(l, now_ms),
            now_ms,
        )
    {
        return Decision::Reject {
            error: CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR.to_owned(),
            capacity_missed: false,
        };
    }

    let (viewed_turn, cap_exceeded) =
        mark_turn_viewed(&existing.execution.current, &obs.base.nano_ts, now_ms);
    if cap_exceeded {
        let mut bumped = existing.clone();
        bumped.generation = store.gen_for(&format!("ackov:{key}"));
        bumped.execution.current = viewed_turn;
        bumped.observed_at_ms = now_ms;
        bumped.changed_at_ms = now_ms;
        bumped.representative_at_ms = now_ms;
        bumped.representative_seq = store.representative_seq + 1;
        let mut changes = StateChanges::default();
        changes.upsert_sessions.push(bumped);
        return Decision::Apply {
            changes: Box::new(changes),
            outcome: EventDecision::err(CURRENT_TASK_CAPACITY_ERROR),
            lifecycle: None,
        };
    }

    let project_name = obs
        .project_name
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            store
                .projects
                .get(&existing.location.project_id)
                .map(|p| p.project_name.clone())
        })
        .unwrap_or_else(|| existing.location.project_name.clone());
    let has_pending_work =
        count_open_requests(&viewed_turn.requests) > 0 || !existing.execution.pending.is_empty();
    let life = decide_read_receipt_lifecycle(
        existing,
        has_active_background_work(existing),
        &sig.status,
        now_ms,
        has_pending_work,
    );
    let reconcile = (!independent_replay_only && can_remember_reconcile).then(|| ReconcileMeta {
        project_id: existing.location.project_id.clone(),
        source: obs.base.via,
        generation: store.gen_for(&format!("reconcile:{key}")),
        completion_observed_at_ms: (obs.completion_id.is_none()
            || active_reply.completion_id == obs.completion_id)
            .then_some(existing.changed_at_ms),
        hook_completion: existing.execution.boundary_ts.is_some(),
    });
    let message = safe_message(&obs.base.agent, life.status, RowKind::Session, None, &store.tool_info);
    let stamp = reply_stamp_of(Some(active_reply)).map(str::to_owned);
    let mut record_receipts = Vec::new();
    if obs.completion_id.is_some()
        || reconcile.is_some()
        || stamp.is_some()
        || active_reply.turn_id.is_some()
    {
        record_receipts.push(RecordReceiptInput {
            platform: obs.base.platform,
            agent: obs.base.agent.clone(),
            task_id: existing.task_id.clone(),
            completion_id: obs.completion_id.clone(),
            turn_id: active_reply.turn_id.clone(),
            reply_stamp: stamp,
            raw_scope: active_reply.raw_scope.clone(),
            project_id: Some(existing.location.project_id.clone()),
            surface: active_reply.origin.surface,
            tty: active_reply.origin.tty.clone(),
            watcher_lease: existing.watcher_lease.clone(),
            reconcile: reconcile.clone(),
        });
    }

    if life.terminal {
        let ret_key = retired_interactions_key(
            obs.base.platform,
            &obs.base.agent,
            &obs.base.task_id,
            existing
                .execution
                .current
                .id
                .as_deref()
                .or(active_reply.turn_id.as_deref()),
        );
        let mut changes = StateChanges::default();
        changes.remove_sessions.push(key.clone());
        if store.presence.contains_key(&key) {
            changes.remove_presences.push(key.clone());
        }
        if !viewed_turn.requests.exact.is_empty() {
            changes
                .remember_retired_interactions
                .push((ret_key, viewed_turn.requests.exact, now_ms));
        }
        changes.record_receipts = record_receipts;
        return Decision::Apply {
            changes: Box::new(changes),
            outcome: EventDecision::ok(
                &existing.location.project_id,
                project_name,
                message,
                life.status,
                true,
                false,
                None,
            ),
            lifecycle: Some(LifecycleHint {
                agent: obs.base.agent.clone(),
                task_id: obs.base.task_id.clone(),
                status: life.status.to_owned(),
                is_presence: false,
                is_removal: true,
                delegated: store.delegations.contains_key(&key),
            }),
        };
    }

    let mut updated = existing.clone();
    updated.generation = store.gen_for(&format!("ack:{key}"));
    if !life.resume_background {
        updated.execution.owner_via = obs.base.via;
    }
    updated.execution.current = viewed_turn;
    updated.dormant_since_ms = life.dormant_since_ms;
    updated.observed_at_ms = now_ms;
    updated.changed_at_ms = now_ms;
    updated.representative_at_ms = now_ms;
    updated.representative_seq = store.representative_seq + 1;
    let next_sig = store.derived_signal(&updated, now_ms);

    let mut changes = StateChanges::default();
    changes.upsert_sessions.push(updated);
    changes.record_receipts = record_receipts;
    if reconcile.is_none() && !independent_replay_only {
        changes.clear_reconcile_receipts.push(key.clone());
    }
    Decision::Apply {
        changes: Box::new(changes),
        outcome: EventDecision::ok(
            &existing.location.project_id,
            project_name,
            next_sig.message,
            next_sig.status.clone(),
            true,
            false,
            None,
        ),
        lifecycle: Some(LifecycleHint {
            agent: obs.base.agent.clone(),
            task_id: obs.base.task_id.clone(),
            status: next_sig.status,
            is_presence: false,
            is_removal: false,
            delegated: store.delegations.contains_key(&key),
        }),
    }
}
