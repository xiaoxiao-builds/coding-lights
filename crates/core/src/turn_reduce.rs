use crate::background::{
    adopt_cold_background, evaluate_reply_background, is_background_incomplete,
    reduce_background_turn, BackgroundOwnerSpec, ReplyBackgroundEval,
};
use crate::delegation::unique_delegation_parent;
use crate::hosts::{is_unlinked_project_id, OrderKind};
use crate::ingress::resolve_presentation_host;
use crate::lifecycle::{decide_turn_dormancy, is_session_alive};
use crate::limits::is_exact_open;
use crate::location::{compute_nav_credentials, resolve_incoming_location, LocationObs};
use crate::model::{
    bg_session_id, session_key, BackgroundState, Decision, DelegationLink, EventDecision,
    ExecutionState, LifecycleHint, ProjectEntry, ReplyOrigin, RequestState, SequenceFence, Session,
    SessionLocation, StateChanges, Turn, TurnObservation,
};
use crate::ordering::{
    evaluate_backfill, evaluate_sequence_order, evaluate_turn_id_order, retired_interactions_key,
    validate_watcher_turn, OrderObs,
};
use crate::owner::{
    background_process_conflict, did_owner_migrate, has_owner_conflict, is_retired_tag,
    is_unbound_session_retired, matches_live_session_target, next_execution_owner,
    origin_identity_of, plan_hook_binding_changes, resolve_hook_process_binding,
    retired_identity_cannot_reclaim, BindingResolution, HookBindingInput, NextOwnerInput,
    OwnerCheck, PlanHookBindingInput,
};
use crate::read_receipt::{has_reliable_reply_stamp, is_replay_of_viewed_reply};
use crate::session_end::is_observable_session_unchanged;
use crate::signal::{
    capacity_diagnostic_message, derive_signal, migrated_unread_reply, safe_message, DerivedSignal,
    SignalContext,
};
use crate::store::CoreStore;
use crate::time_util::parse_timestamp_ms;
use crate::turn::{reduce_turn, reply_notification_ready, should_release_children_on_turn};
use crate::types::{
    compare_signals, is_actionable_attention_status, is_completion_status, is_failure_status,
    ClientSurface, EventVia, FailureKind, InteractionOp, RowKind, SignalColor, TurnOp,
    CURRENT_TASK_CAPACITY_ERROR,
};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

fn equal_priority_sibling_leads(
    store: &CoreStore,
    target: &Session,
    target_sig: &DerivedSignal,
    now_ms: i64,
) -> bool {
    for s in store.sessions.values() {
        if s.key == target.key
            || s.location.project_id != target.location.project_id
            || !is_session_alive(s, store, now_ms)
        {
            continue;
        }
        let o_sig = store.derived_signal(s, now_ms);
        if compare_signals(o_sig.color, &o_sig.status, target_sig.color, &target_sig.status)
            != Ordering::Equal
        {
            continue;
        }
        let leads = s.representative_at_ms > target.representative_at_ms
            || (s.representative_at_ms == target.representative_at_ms
                && s.representative_seq > target.representative_seq);
        if leads
            && (o_sig.status != target_sig.status
                || o_sig.color != target_sig.color
                || o_sig.message != target_sig.message
                || o_sig.diagnostic_code != target_sig.diagnostic_code)
        {
            return true;
        }
    }
    false
}

pub fn reduce_turn_event(store: &CoreStore, obs: &TurnObservation, now_ms: i64) -> Decision {
    let existing_before = store.sessions.get(&session_key(
        &obs.base.agent,
        &obs.base.task_id,
        &obs.base.project_id,
    ));
    let loc = resolve_incoming_location(store, LocationObs::Turn(obs), existing_before);
    let project_id = loc.project_id.as_str();
    let project_name = loc.project_name.as_str();
    let cwd = loc.cwd.as_str();
    let key = session_key(&obs.base.agent, &obs.base.task_id, project_id);
    let existing = store.sessions.get(&key);

    if obs.base.via == EventVia::Hook
        && is_unbound_session_retired(
            store,
            obs.base.platform,
            &obs.base.agent,
            &obs.base.task_id,
            &obs.base.nano_ts,
            false,
        )
    {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                "Stale retired session event ignored",
                "idle",
                false,
                false,
                None,
            ),
        };
    }

    if obs.op == TurnOp::Background && obs.background.is_some() {
        let detached = obs.surface.is_none_or(|s| s == ClientSurface::Unknown)
            && obs.tty.is_empty()
            && obs.host_session_id.is_none();
        let stale_detached = detached
            && existing
                .and_then(|e| e.owner.migrated_at_ts.as_deref())
                .is_some_and(|m| !obs.base.nano_ts.is_empty() && obs.base.nano_ts.as_str() < m);
        if let Some(ex) = existing
            && (stale_detached
                || !matches_live_session_target(
                    Some(ex),
                    store,
                    Some(project_id),
                    obs.base.platform,
                    obs.surface,
                    &obs.tty,
                    obs.host_session_id.as_deref(),
                    obs.process_id.as_deref(),
                    obs.process_instance.as_deref(),
                    true,
                    true,
                    !detached,
                    now_ms,
                ))
        {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Stale background activity ignored",
                    store.derived_signal(ex, now_ms).status,
                    false,
                    false,
                    Some(ex.location.project_id.clone()),
                ),
            };
        }
        if existing.is_none() && obs.require_existing {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Event requires existing session",
                    "idle",
                    false,
                    false,
                    None,
                ),
            };
        }
        if let Some(owner_pid) = background_process_conflict(store, obs, project_id, existing) {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Stale background activity ignored",
                    "idle",
                    false,
                    false,
                    owner_pid,
                ),
            };
        }
        if obs.surface == Some(ClientSurface::Unknown) && obs.delegation.is_some() {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Headless delegated hook ignored",
                    "idle",
                    false,
                    false,
                    None,
                ),
            };
        }
        return reduce_background_turn(store, obs, project_id, project_name, existing, now_ms);
    }

    let binding = resolve_hook_process_binding(
        store,
        HookBindingInput::from_turn(obs, project_id, cwd, existing, now_ms),
    );
    match &binding {
        BindingResolution::CapacityError { error } => {
            return Decision::Reject {
                error: (*error).to_owned(),
                capacity_missed: false,
            };
        }
        BindingResolution::Conflict { owner_project_id } => {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Stale session event ignored",
                    "idle",
                    false,
                    false,
                    owner_project_id.clone(),
                ),
            };
        }
        BindingResolution::SwitchLimit { binding: b, .. } => {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Stale session event ignored",
                    "idle",
                    false,
                    false,
                    Some(b.project_id.clone()),
                ),
            };
        }
        _ => {}
    }

    let active_deleg = store.delegations.get(&key);
    let mon_fail = obs.base.via == EventVia::Hook
        && obs.op == TurnOp::Fail
        && obs.surface == Some(ClientSurface::Unknown)
        && obs.delegation.as_ref().is_some_and(|(orch, _)| {
            active_deleg.is_some_and(|d| d.parent_agent == *orch)
                || unique_delegation_parent(store, orch, project_id, now_ms).is_some()
        });
    if obs.base.via == EventVia::Hook
        && obs.surface == Some(ClientSurface::Unknown)
        && obs.delegation.is_some()
        && obs.base.policy.order_mode() != OrderKind::TurnId
        && !mon_fail
    {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                "Headless delegated hook ignored",
                "idle",
                false,
                false,
                None,
            ),
        };
    }
    if obs.delegation.is_some()
        && obs.surface == Some(ClientSurface::Unknown)
        && let Some(ex) = existing
        && active_deleg.is_none()
        && ex.owner.surface.is_some_and(|s| s != ClientSurface::Unknown)
    {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                "Headless delegated hook ignored",
                store.derived_signal(ex, now_ms).status,
                false,
                false,
                Some(ex.location.project_id.clone()),
            ),
        };
    }

    let has_next_turn = obs.turn_id.is_some()
        && existing
            .and_then(|e| e.execution.current.id.as_deref())
            .is_some_and(|cid| Some(cid) != obs.turn_id.as_deref());
    if (obs.require_existing || obs.passive || obs.op == TurnOp::Progress)
        && match existing {
            Some(ex) => !matches_live_session_target(
                Some(ex),
                store,
                Some(project_id),
                obs.base.platform,
                obs.surface,
                &obs.tty,
                obs.host_session_id.as_deref(),
                obs.process_id.as_deref(),
                obs.process_instance.as_deref(),
                obs.base.via != EventVia::Connector,
                obs.op != TurnOp::Progress || has_next_turn,
                false,
                now_ms,
            ),
            None => !mon_fail,
        }
    {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                "Event requires existing session",
                existing.map_or("idle".to_owned(), |s| store.derived_signal(s, now_ms).status),
                false,
                false,
                Some(existing.map_or(project_id, |s| s.location.project_id.as_str()).to_owned()),
            ),
        };
    }

    let replaces_surface = !obs.passive && obs.base.policy.replaces_surface;
    let resolved_surface = if replaces_surface {
        obs.surface
    } else if (obs.op == TurnOp::Progress || obs.passive)
        && obs.surface == Some(ClientSurface::Unknown)
        && existing.is_some_and(|e| e.owner.surface.is_some_and(|s| s != ClientSurface::Unknown))
    {
        existing.and_then(|e| e.owner.surface)
    } else {
        obs.surface.or_else(|| {
            (obs.op != TurnOp::Begin && obs.base.via != EventVia::Connector && obs.tty.is_empty())
                .then(|| existing.and_then(|e| e.owner.surface))
                .flatten()
        })
    };
    let (bound_pid, bound_disp) = match &binding {
        BindingResolution::Bound {
            process_id,
            displayed_process_id,
            ..
        } => (Some(process_id.as_str()), displayed_process_id.as_deref()),
        _ => (None, None),
    };
    let has_unread = existing
        .and_then(|e| e.execution.current.reply.as_ref())
        .is_some_and(|r| r.viewed_at_ms.is_none());
    let surface_mig = (obs.op == TurnOp::Begin || has_unread || (replaces_surface && obs.op != TurnOp::Reply))
        && did_owner_migrate(
            existing,
            resolved_surface,
            &obs.tty,
            obs.host_session_id.as_deref(),
            bound_pid.or(obs.process_id.as_deref()),
            obs.process_instance.as_deref(),
        );

    if let Some(ex) = existing {
        let prev_sig = store.derived_signal(ex, now_ms);
        let ignore_live = |msg: &str| Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                msg,
                &prev_sig.status,
                false,
                false,
                Some(ex.location.project_id.clone()),
            ),
        };
        if ex.platform != obs.base.platform {
            return ignore_live("Stale session turn ignored");
        }
        if obs.op == TurnOp::Begin {
            if retired_identity_cannot_reclaim(
                Some(ex),
                obs.base.via == EventVia::Connector,
                &obs.tty,
                obs.host_session_id.as_deref(),
                obs.process_id.as_deref(),
                obs.process_instance.as_deref(),
                &obs.base.nano_ts,
            ) {
                return ignore_live("Stale session turn ignored");
            }
            let already_mig = migrated_unread_reply(ex);
            let unread = already_mig.or_else(|| {
                (!obs.base.policy.is_extension()
                    && !obs.base.policy.authoritative_watcher()
                    && surface_mig
                    && has_unread)
                    .then_some(ex.execution.current.reply.as_ref())
                    .flatten()
                    .filter(|r| {
                        r.origin.surface.is_some_and(|s| s != ClientSurface::Unknown)
                            || r.origin.tty.is_some()
                    })
            });
            if let Some(unread) = unread {
                let orig = origin_identity_of(ex).expect("unread reply has origin");
                let pos_surface = resolved_surface.is_some_and(|s| s != ClientSurface::Unknown)
                    && (resolved_surface != Some(ClientSurface::Terminal) || !obs.tty.is_empty());
                let same_surf = resolved_surface == ex.owner.surface
                    && (resolved_surface != Some(ClientSurface::Terminal)
                        || ex.owner.tty.as_deref().unwrap_or("") == obs.tty);
                let same_orig_term = resolved_surface == Some(ClientSurface::Terminal)
                    && orig.tty.as_deref().is_some_and(|t| t == obs.tty);
                let has_turn_proof = (obs.base.policy.order_mode() == OrderKind::TurnId
                    && obs.turn_id.as_deref().is_some_and(|tid| {
                        ex.execution.current.id.as_deref() != Some(tid)
                            && unread.turn_id.as_deref() != Some(tid)
                            && !ex.execution.retired_turns.iter().any(|r| r == tid)
                    }))
                    || (obs.base.policy.order_mode() == OrderKind::ExecutionSeq
                        && obs.execution_seq.is_some_and(|seq| {
                            ex.execution
                                .sequence_fence
                                .as_ref()
                                .and_then(|f| f.seq)
                                .is_none_or(|pseq| seq > pseq)
                        }));
                let stale_order = (obs.base.policy.order_mode() == OrderKind::TurnId
                    && obs.turn_id.is_some()
                    && !has_turn_proof)
                    || (obs.base.policy.order_mode() == OrderKind::ExecutionSeq
                        && obs.execution_seq.is_some()
                        && !has_turn_proof);
                let desk_id_ok = resolved_surface != Some(ClientSurface::Desktop)
                    || if already_mig.is_some() && ex.owner.host_session_id.is_some() {
                        obs.host_session_id == ex.owner.host_session_id
                    } else {
                        obs.host_session_id.is_some() || has_turn_proof
                    };
                let term_id_ok = resolved_surface != Some(ClientSurface::Terminal)
                    || ((if same_surf {
                        (ex.owner.process_id.is_none() || obs.process_id == ex.owner.process_id)
                            && (ex.owner.process_instance.is_none()
                                || obs.process_instance == ex.owner.process_instance)
                    } else {
                        obs.process_id.is_some() || obs.process_instance.is_some() || has_turn_proof
                    }) && (!same_orig_term
                        || ((orig.process_id.is_none() || obs.process_id == orig.process_id)
                            && (orig.process_instance.is_none()
                                || obs.process_instance == orig.process_instance))));
                let has_time = ex.owner.migrated_at_ts.is_some() || !unread.occurred_at.is_empty();
                let dist_owner = (same_surf || already_mig.is_none())
                    && (obs.host_session_id.as_deref().is_some_and(|h| {
                        (already_mig.is_none()
                            || ex.owner.host_session_id.is_none()
                            || ex.owner.host_session_id.as_deref() == Some(h))
                            && orig.host_session_id.as_deref() != Some(h)
                    }) || obs.process_id.as_deref().is_some_and(|p| {
                        (already_mig.is_none()
                            || ex.owner.process_id.is_none()
                            || ex.owner.process_id.as_deref() == Some(p))
                            && orig.process_id.as_deref() != Some(p)
                    }) || obs.process_instance.as_deref().is_some_and(|pi| {
                        (already_mig.is_none()
                            || ex.owner.process_instance.is_none()
                            || ex.owner.process_instance.as_deref() == Some(pi))
                            && orig.process_instance.as_deref() != Some(pi)
                    }));
                let after_mig = if has_time {
                    !obs.base.nano_ts.is_empty()
                        && ex
                            .owner
                            .migrated_at_ts
                            .as_deref()
                            .is_none_or(|m| obs.base.nano_ts.as_str() > m)
                        && (unread.occurred_at.is_empty()
                            || obs.base.nano_ts.as_str() > unread.occurred_at.as_str())
                } else {
                    !obs.base.nano_ts.is_empty() || dist_owner
                };
                if stale_order || !pos_surface || !desk_id_ok || !term_id_ok || !after_mig {
                    return ignore_live("Stale session turn ignored");
                }
            }
            if obs.base.policy.order_mode() != OrderKind::TurnId
                && obs.turn_id.is_none()
                && !obs.base.nano_ts.is_empty()
                && ex
                    .execution
                    .current
                    .latest_ts
                    .as_deref()
                    .is_some_and(|l| obs.base.nano_ts.as_str() < l)
            {
                return ignore_live("Stale turn begin ignored");
            }
        } else {
            let bound_id = ex.owner.surface.is_some()
                || ex.owner.tty.is_some()
                || ex.owner.host_session_id.is_some()
                || ex.owner.process_id.is_some();
            let proj_mis = obs.base.via == EventVia::Hook
                && ex.location.project_id != project_id
                && !is_unlinked_project_id(&ex.location.project_id)
                && !is_unlinked_project_id(project_id)
                && (bound_id || cwd.is_empty());
            let rebind_revoked = ex.location.nav_host_revoked
                && obs.op == TurnOp::Attention
                && !obs.passive
                && obs.surface == Some(ClientSurface::Desktop)
                && obs.host_session_id.as_deref().is_some_and(|h| {
                    !is_retired_tag(&ex.owner, None, Some(h), None, None)
                });
            let reject_unknown = obs.base.via == EventVia::Hook
                && (obs.interaction.as_ref().is_some_and(|i| i.op == InteractionOp::Resolve)
                    || matches!(obs.op, TurnOp::Reply | TurnOp::Fail | TurnOp::Idle));
            if proj_mis
                || (!rebind_revoked
                    && has_owner_conflict(
                        ex,
                        OwnerCheck {
                            platform: Some(obs.base.platform),
                            surface: obs.surface,
                            tty: &obs.tty,
                            host_session_id: obs.host_session_id.as_deref(),
                            process_id: obs.process_id.as_deref(),
                            process_instance: obs.process_instance.as_deref(),
                            check_surface: obs.base.via != EventVia::Connector,
                            reject_unknown_against_known: reject_unknown,
                            reject_missing_against_known: obs.base.via == EventVia::Hook
                                && obs.interaction.as_ref().is_some_and(|i| i.op == InteractionOp::Resolve),
                        },
                    ))
            {
                return ignore_live("Stale session turn ignored");
            }
        }
    }

    let begin_mig = obs.op == TurnOp::Begin && surface_mig;
    let rebind_host = existing.is_some_and(|ex| {
        ex.location.nav_host_revoked
            && obs.op != TurnOp::Progress
            && !obs.passive
            && resolved_surface != Some(ClientSurface::Terminal)
            && obs.host_session_id.is_some()
            && obs.host_session_id != ex.owner.host_session_id
    });
    let replace_disp = obs.base.via == EventVia::Hook && !obs.passive && bound_pid.is_some();
    let resolved_owner = next_execution_owner(
        existing,
        surface_mig || rebind_host,
        NextOwnerInput {
            surface: resolved_surface,
            tty: &obs.tty,
            host_session_id: obs.host_session_id.as_deref(),
            process_id: bound_pid,
            displayed_process_id: bound_disp,
            process_instance: obs.process_instance.as_deref(),
            nano_ts: &obs.base.nano_ts,
            replaces_surface,
            replace_displayed_process_id: replace_disp,
        },
    );
    let reply_origin = (obs.op == TurnOp::Reply).then(|| ReplyOrigin {
        owner_epoch: resolved_owner.epoch,
        surface: resolved_owner.surface,
        tty: resolved_owner.tty.clone(),
        host_session_id: resolved_owner.host_session_id.clone(),
        process_id: resolved_owner.process_id.clone(),
        process_instance: resolved_owner.process_instance.clone(),
        platform: obs.base.platform,
    });

    let mut completion_id = obs.completion_id.clone();
    let mut reply_turn_id: Option<String> = None;
    let mut base_turn: Option<Turn> = None;
    let mut turn_switched = false;
    let mut next_pending = existing
        .map(|e| e.execution.pending.clone())
        .unwrap_or_default();
    let mut next_retired = existing
        .map(|e| e.execution.retired_turns.clone())
        .unwrap_or_default();
    let mut next_overflowed = existing
        .map(|e| e.execution.overflowed_turns.clone())
        .unwrap_or_default();
    let mut next_pending_ov = existing.is_some_and(|e| e.execution.pending_overflow);
    let mut next_boundary = existing.and_then(|e| e.execution.boundary_ts.clone());
    let mut next_fence = existing.and_then(|e| e.execution.sequence_fence.clone());
    let mut changed_at_ms: Option<i64> = None;
    let mut suppressed_fence: Option<(String, SequenceFence)> = None;
    let mut clear_suppressed = false;

    let has_active_deleg = existing.is_some_and(|ex| {
        store.delegations.values().any(|d| {
            !d.ambiguous
                && d.parent_key.as_deref() == Some(ex.key.as_str())
                && d.parent_generation.as_deref() == Some(ex.generation.as_str())
        }) || store.has_active_delegated_model(&ex.key)
    });

    if obs.base.via == EventVia::Hook
        && (obs.base.policy.order_mode() == OrderKind::TurnId || obs.turn_id.is_some())
    {
        let ev = evaluate_turn_id_order(
            store,
            OrderObs::Turn(obs),
            project_id,
            project_name,
            existing,
            now_ms,
            reply_origin.clone(),
        );
        if let Some(err) = ev.reject_error {
            if let Some(buffered) = ev.buffered_session {
                let mut changes = StateChanges::default();
                changes.upsert_sessions.push(buffered);
                return Decision::Apply {
                    changes: Box::new(changes),
                    outcome: EventDecision::err(err),
                    lifecycle: None,
                };
            }
            return Decision::Reject {
                error: err.to_owned(),
                capacity_missed: false,
            };
        }
        if let Some(outcome) = ev.ignore_outcome {
            if let Some(buffered) = ev.buffered_session {
                let mut changes = StateChanges::default();
                changes.upsert_sessions.push(buffered);
                return Decision::Apply {
                    changes: Box::new(changes),
                    outcome,
                    lifecycle: None,
                };
            }
            return Decision::Ignore { outcome };
        }
        base_turn = ev.base_turn;
        turn_switched = ev.turn_switched;
        if let Some(p) = ev.pending {
            next_pending = p;
        }
        if let Some(r) = ev.retired_turns {
            next_retired = r;
        }
        next_overflowed = ev.overflowed_turns.unwrap_or_default();
        next_pending_ov = ev.pending_overflow;
        next_boundary = ev.boundary_ts;
        if ev.completion_id.is_some() {
            completion_id = ev.completion_id;
        }
        reply_turn_id = ev.reply_turn_id;
        changed_at_ms = ev.changed_at_ms;
    } else if obs.base.via == EventVia::Hook
        && (obs.base.policy.order_mode() == OrderKind::ExecutionSeq
            || obs.execution_seq.is_some()
            || obs.readonly_order
            || obs.unfinished)
    {
        let ev = evaluate_sequence_order(
            store,
            OrderObs::Turn(obs),
            project_id,
            project_name,
            existing,
            now_ms,
        );
        if let Some(outcome) = ev.ignore_outcome {
            return Decision::Ignore { outcome };
        }
        next_fence = ev.sequence_fence;
        if let Some(sf) = ev.suppressed_fence {
            suppressed_fence = Some((key.clone(), sf));
        }
        clear_suppressed = ev.clear_suppressed;
    } else if obs.backfill {
        let ev = evaluate_backfill(
            store,
            obs,
            project_id,
            project_name,
            existing,
            has_active_deleg,
            now_ms,
        );
        if let Some(err) = ev.reject_error {
            return Decision::Reject {
                error: err.to_owned(),
                capacity_missed: false,
            };
        }
        if let Some(outcome) = ev.ignore_outcome {
            return Decision::Ignore { outcome };
        }
        if ev.completion_id.is_some() {
            completion_id = ev.completion_id;
        }
        if ev.sequence_fence.is_some() {
            next_fence = ev.sequence_fence;
        }
        changed_at_ms = ev.changed_at_ms;
    } else if obs.base.via == EventVia::Watcher
        && let Some(err) = validate_watcher_turn(store, obs, project_id, existing, has_active_deleg, now_ms)
    {
        return Decision::Reject {
            error: err.to_owned(),
            capacity_missed: false,
        };
    }

    let cleared_bg =
        begin_mig && obs.base.policy.supports_background() && !store.bg_evidence_capacity_reached;
    let (cold_adopted, cold_remove_keys) = if existing.is_none() && obs.base.policy.supports_background() {
        let spec = BackgroundOwnerSpec {
            task_id: &obs.base.task_id,
            agent: &obs.base.agent,
            platform: obs.base.platform,
            surface: resolved_owner.surface,
            tty: resolved_owner.tty.as_deref(),
            host_session_id: resolved_owner.host_session_id.as_deref(),
            process_id: resolved_owner.process_id.as_deref(),
            process_instance: resolved_owner.process_instance.as_deref(),
            owner_epoch: Some(resolved_owner.epoch),
        };
        adopt_cold_background(store, &spec)
    } else {
        (BTreeMap::new(), Vec::new())
    };
    let mut bg_activities = if let Some(ex) = existing
        && !begin_mig
    {
        ex.background.activities.clone()
    } else {
        cold_adopted
    };
    let bg_cap_exceeded = obs.base.policy.supports_background()
        && !cleared_bg
        && is_background_incomplete(store, &obs.base.task_id, &obs.base.agent, obs.base.platform);
    if obs.base.policy.supports_background() && obs.base.via == EventVia::Hook {
        if bg_cap_exceeded
            && let Some(ex) = existing
        {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    capacity_diagnostic_message(&obs.base.agent, "autonomous_capacity", &store.tool_info),
                    "error",
                    false,
                    false,
                    Some(ex.location.project_id.clone()),
                ),
            };
        }
        if !bg_cap_exceeded && obs.op == TurnOp::Reply && obs.background.is_some() {
            match evaluate_reply_background(&bg_activities, obs.background.as_ref()) {
                Some(ReplyBackgroundEval::Untrusted) => {
                    return Decision::Ignore {
                        outcome: EventDecision::ok(
                            project_id,
                            project_name,
                            "Parallel activity evidence is incomplete",
                            existing.map_or("running".to_owned(), |s| store.derived_signal(s, now_ms).status),
                            false,
                            false,
                            None,
                        ),
                    };
                }
                Some(ReplyBackgroundEval::Clear)
                    if obs.background.as_ref().and_then(|b| b.idle_teammates) == Some(0) =>
                {
                    bg_activities.clear();
                }
                _ => {}
            }
        }
    }

    if !bg_cap_exceeded
        && is_replay_of_viewed_reply(
            store,
            obs,
            project_id,
            completion_id.as_deref(),
            existing,
            now_ms,
        )
    {
        let p_sig = existing.map(|s| store.derived_signal(s, now_ms));
        let status = p_sig.as_ref().map_or("confirmed", |s| s.status.as_str());
        let msg = p_sig
            .as_ref()
            .map(|s| s.message.clone())
            .unwrap_or_else(|| safe_message(&obs.base.agent, status, RowKind::Session, None, &store.tool_info));
        return Decision::Ignore {
            outcome: EventDecision::ok(project_id, project_name, msg, status, false, false, None),
        };
    }

    let is_non_id_begin = obs.op == TurnOp::Begin
        && (obs.base.via != EventVia::Hook || obs.base.policy.order_mode() != OrderKind::TurnId)
        && obs.turn_id.is_none();
    let new_hook_begin = obs.op == TurnOp::Begin
        && obs.base.via == EventVia::Hook
        && obs.turn_id.is_none()
        && !obs.base.nano_ts.is_empty()
        && existing
            .and_then(|e| e.execution.current.began_at.as_deref())
            .is_some_and(|b| obs.base.nano_ts.as_str() > b);
    let base_turn = match base_turn {
        Some(bt) => bt,
        None => {
            if let Some(ex) = existing {
                let bt = ex.execution.current.clone();
                if is_non_id_begin {
                    let had_ended = bt.reply.is_some() || bt.failed.is_some() || bt.idle.is_some();
                    let not_before_reply = obs.base.nano_ts.is_empty()
                        || !bt
                            .reply
                            .as_ref()
                            .is_some_and(|r| !r.occurred_at.is_empty() && r.occurred_at.as_str() >= obs.base.nano_ts.as_str());
                    turn_switched = (had_ended || new_hook_begin) && not_before_reply;
                }
                bt
            } else {
                let ret_ex = (obs.op == TurnOp::Attention)
                    .then(|| {
                        store
                            .retired_interactions
                            .get(&retired_interactions_key(
                                obs.base.platform,
                                &obs.base.agent,
                                &obs.base.task_id,
                                None,
                            ))
                            .map(|(m, _)| m.clone())
                    })
                    .flatten();
                match ret_ex {
                    Some(exact) => Turn {
                        requests: RequestState {
                            exact,
                            uncertain: BTreeMap::new(),
                            overflow: false,
                            hook_overflow: false,
                        },
                        ..Turn::default()
                    },
                    None => Turn::default(),
                }
            }
        }
    };

    let reduced = reduce_turn(
        &base_turn,
        obs,
        now_ms,
        resolved_owner.epoch,
        store.can_defer_settle,
        completion_id,
        reply_turn_id,
        has_reliable_reply_stamp(obs),
        reply_origin,
    );
    if reduced.capacity_exceeded {
        if let Some(ex) = existing {
            let mut bumped = ex.clone();
            bumped.generation = store.gen_for(&format!("turnov:{key}"));
            bumped.execution.current = reduced.turn;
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
        return Decision::Reject {
            error: CURRENT_TASK_CAPACITY_ERROR.to_owned(),
            capacity_missed: true,
        };
    }

    if let Some(ref nb) = next_boundary
        && !obs.passive
        && (obs.op != TurnOp::Progress || turn_switched)
        && let Some(ref lts) = reduced.turn.latest_ts
        && lts.as_str() > nb.as_str()
    {
        next_boundary = Some(lts.clone());
    }

    let prev_sig = existing.map(|s| store.derived_signal(s, now_ms));
    let still_running = if obs.passive {
        existing.is_some_and(|e| e.background.still_running)
    } else if obs.op == TurnOp::Reply {
        obs.background.as_ref().and_then(|b| b.still_running) == Some(true)
    } else if begin_mig {
        false
    } else {
        existing.is_some_and(|e| e.background.still_running)
    };
    let next_bg = if obs.base.policy.supports_background() {
        BackgroundState {
            activities: bg_activities,
            still_running,
        }
    } else {
        BackgroundState::default()
    };

    let filtered_bg: BTreeSet<crate::model::BgSessionKey>;
    let next_ctx = if cleared_bg {
        let rm_id = bg_session_id(&obs.base.task_id, &obs.base.agent, obs.base.platform);
        filtered_bg = store
            .incomplete_bg_sessions
            .iter()
            .filter(|v| *v != &rm_id)
            .cloned()
            .collect();
        SignalContext {
            bindings: &store.bindings,
            incomplete_bg_sessions: &filtered_bg,
            bg_evidence_capacity_reached: store.bg_evidence_capacity_reached,
            tool_info: &store.tool_info,
        }
    } else {
        store.signal_context()
    };

    let next_hook_workspace = crate::location::next_hook_workspace(
        obs.base.via,
        &obs.base.project_id,
        obs.project_name.as_deref(),
        &obs.cwd,
        existing,
    );
    let preview = Session {
        key: key.clone(),
        agent: obs.base.agent.clone(),
        task_id: obs.base.task_id.clone(),
        platform: obs.base.platform,
        generation: existing
            .map(|e| e.generation.clone())
            .unwrap_or_else(|| store.gen_for(&format!("turn:{key}"))),
        session_generation: existing
            .map(|e| e.session_generation.clone())
            .unwrap_or_else(|| store.gen_for(&format!("turnsg:{key}"))),
        location: SessionLocation {
            project_id: project_id.to_owned(),
            project_name: project_name.to_owned(),
            cwd: cwd.to_owned(),
            authoritative: (obs.authoritative_workspace && project_id == obs.base.project_id)
                || existing.is_some_and(|e| e.location.authoritative),
            sidebar_project_id: None,
            presentation_host: None,
            nav_host_revoked: false,
        },
        owner: resolved_owner.clone(),
        execution: ExecutionState {
            current: reduced.turn.clone(),
            pending: next_pending.clone(),
            retired_turns: next_retired.clone(),
            overflowed_turns: next_overflowed.clone(),
            pending_overflow: next_pending_ov,
            boundary_ts: next_boundary.clone(),
            sequence_fence: next_fence.clone(),
            turn_op: Some(obs.op),
            owner_via: obs.base.via,
        },
        background: next_bg.clone(),
        has_lifecycle_hook: obs.base.via == EventVia::Hook
            || existing.is_some_and(|e| e.has_lifecycle_hook),
        hook_workspace: next_hook_workspace.clone(),
        explicit_project_name: existing.and_then(|e| e.explicit_project_name.clone()),
        group_label: None,
        observed_at_ms: now_ms,
        changed_at_ms: now_ms,
        representative_at_ms: now_ms,
        representative_seq: existing.map_or(0, |e| e.representative_seq),
        dormant_since_ms: None,
        watcher_lease: None,
        supports_background: obs.base.policy.supports_background(),
        hides_unbound_idle_non_terminal: false,
        is_extension: false,
    };
    let next_sig = derive_signal(&preview, Some(&next_ctx), now_ms);
    let preserve = !turn_switched
        && !surface_mig
        && existing.is_some()
        && !bg_cap_exceeded
        && !reduced.turn.overflow
        && !reduced.turn.requests.overflow
        && reduced.state_noop
        && prev_sig.as_ref().is_some_and(|p| next_sig.status == p.status);

    if !turn_switched && reduced.ignored && !obs.passive && !replace_disp {
        let Some(ex) = existing else {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Late resolved interaction ignored",
                    "idle",
                    false,
                    false,
                    None,
                ),
            };
        };
        if preserve {
            let p_sig = prev_sig.as_ref().expect("existing has prev_sig");
            let touched = reduced.turn != base_turn || next_boundary != ex.execution.boundary_ts;
            let pname = store
                .projects
                .get(&ex.location.project_id)
                .map(|p| p.project_name.as_str())
                .unwrap_or(project_name);
            let outcome = EventDecision::ok(
                &ex.location.project_id,
                pname,
                &p_sig.message,
                &p_sig.status,
                false,
                false,
                Some(ex.location.project_id.clone()),
            );
            if touched {
                let mut updated = ex.clone();
                updated.execution.current = reduced.turn;
                updated.execution.boundary_ts = next_boundary;
                updated.observed_at_ms = now_ms;
                let mut changes = StateChanges::default();
                changes.upsert_sessions.push(updated);
                return Decision::Apply {
                    changes: Box::new(changes),
                    outcome,
                    lifecycle: None,
                };
            }
            return Decision::Ignore { outcome };
        }
    }

    let matching_owner =
        existing.is_some_and(|ex| ex.location.project_id == project_id && ex.platform == obs.base.platform);
    let is_visible_reply =
        is_completion_status(&next_sig.status) && !bg_cap_exceeded && !reduced.turn.overflow;
    let dismissed_reply = store.is_dismissed(&obs.base.agent) && is_visible_reply;
    let is_delegated = active_deleg.is_some_and(|d| d.parent_key.is_some() && !d.ambiguous);
    if dismissed_reply && obs.delegation.is_some() && !matching_owner {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                next_sig.message,
                next_sig.status,
                false,
                false,
                None,
            ),
        };
    }

    let eff_surface = if preserve {
        existing.expect("checked").owner.surface
    } else {
        resolved_surface
    };
    let headless_deleg = obs.base.via == EventVia::Hook
        && eff_surface == Some(ClientSurface::Unknown)
        && (obs.delegation.is_some() || active_deleg.is_some());
    if headless_deleg
        && !is_failure_status(&next_sig.status)
        && !is_actionable_attention_status(&next_sig.status)
        && !next_sig.has_error_priority
        && (next_sig.color == SignalColor::Green || is_completion_status(&next_sig.status))
        && reduced.turn.requests.uncertain.is_empty()
        && !reduced
            .turn
            .requests
            .exact
            .values()
            .any(|f| is_exact_open(&reduced.turn.requests.exact, f))
    {
        let Some(ex) = existing else {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Headless delegated hook ignored",
                    "idle",
                    false,
                    false,
                    None,
                ),
            };
        };
        let mut changes = StateChanges::default();
        changes.remove_sessions.push(ex.key.clone());
        changes.set_suppressed_stop = suppressed_fence;
        return Decision::Apply {
            changes: Box::new(changes),
            outcome: EventDecision::ok(
                project_id,
                project_name,
                safe_message(&obs.base.agent, "inactive", RowKind::Session, None, &store.tool_info),
                "inactive",
                true,
                false,
                None,
            ),
            lifecycle: Some(LifecycleHint {
                agent: obs.base.agent.clone(),
                task_id: obs.base.task_id.clone(),
                status: "inactive".to_owned(),
                is_presence: false,
                is_removal: true,
                delegated: true,
            }),
        };
    }

    if is_visible_reply && matching_owner && (is_delegated || (dismissed_reply && active_deleg.is_some())) {
        let mut changes = StateChanges::default();
        changes.remove_sessions.push(key);
        changes.set_suppressed_stop = suppressed_fence;
        return Decision::Apply {
            changes: Box::new(changes),
            outcome: EventDecision::ok(
                project_id,
                project_name,
                next_sig.message,
                next_sig.status.clone(),
                existing.is_some(),
                false,
                None,
            ),
            lifecycle: Some(LifecycleHint {
                agent: obs.base.agent.clone(),
                task_id: obs.base.task_id.clone(),
                status: next_sig.status,
                is_presence: false,
                is_removal: true,
                delegated: true,
            }),
        };
    }

    if existing.is_none() && !store.presence.contains_key(&key) && store.live_count() >= store.capacity {
        return Decision::Reject {
            error: CURRENT_TASK_CAPACITY_ERROR.to_owned(),
            capacity_missed: true,
        };
    }

    let hook_takeover =
        preserve && obs.base.via == EventVia::Hook && existing.expect("checked").execution.owner_via == EventVia::Watcher;
    let rate_upgrade = obs.base.via == EventVia::Watcher
        && obs.op == TurnOp::Fail
        && obs.failure == Some(FailureKind::RateLimit);
    let weak_watcher = obs.base.via == EventVia::Watcher
        && existing.is_some_and(|e| e.execution.owner_via == EventVia::Hook)
        && (obs.passive || obs.op == TurnOp::Progress);
    let eff_via = if preserve {
        if hook_takeover {
            EventVia::Hook
        } else {
            existing.expect("checked").execution.owner_via
        }
    } else if (rate_upgrade || weak_watcher) && existing.is_some() {
        existing.expect("checked").execution.owner_via
    } else {
        obs.base.via
    };
    let keep_id = preserve || obs.passive || weak_watcher;
    let fill_tty = (preserve
        && existing.is_some_and(|e| {
            e.owner.tty.is_none() && !obs.tty.is_empty() && e.owner.surface != Some(ClientSurface::Desktop)
        }))
    .then(|| obs.tty.clone());
    let eff_owner = if preserve {
        let mut o = existing.expect("checked").owner.clone();
        if let Some(ref ft) = fill_tty {
            o.tty = Some(ft.clone());
        }
        if replace_disp {
            o.displayed_process_id = bound_disp.map(str::to_owned);
        }
        o
    } else {
        resolved_owner
    };
    let (nav_host_id, nav_revoked) = compute_nav_credentials(
        existing,
        eff_owner.surface,
        obs.host_session_id.as_deref(),
        begin_mig,
        !preserve && obs.op != TurnOp::Progress && !obs.passive,
    );
    let target_pid = if preserve {
        existing.expect("checked").location.project_id.as_str()
    } else {
        project_id
    };
    let target_name = if preserve {
        store
            .projects
            .get(target_pid)
            .map(|p| p.project_name.as_str())
            .unwrap_or(project_name)
    } else {
        project_name
    };
    let target_cwd = if preserve {
        existing.expect("checked").location.cwd.as_str()
    } else {
        cwd
    };
    let pres_host = resolve_presentation_host(
        &obs.base.policy,
        &obs.base.agent,
        obs.base.platform,
        &obs.base.task_id,
        eff_owner.tty.as_deref(),
        eff_owner.surface,
        if nav_revoked { None } else { nav_host_id.as_deref() },
        eff_via,
        existing
            .filter(|e| e.location.project_id == target_pid)
            .and_then(|e| e.location.presentation_host.as_deref()),
    );
    let reply_raw_ms = if is_completion_status(&next_sig.status) {
        reduced
            .turn
            .reply
            .as_ref()
            .filter(|r| !r.occurred_at.is_empty())
            .map(|r| parse_timestamp_ms(Some(&r.occurred_at)))
            .filter(|&ms| ms > 0)
            .or(changed_at_ms)
    } else {
        changed_at_ms
    };
    let eff_changed_at = if preserve {
        existing.expect("checked").changed_at_ms
    } else {
        reply_raw_ms.unwrap_or(now_ms)
    };
    let will_notify_now = reply_notification_ready(
        existing,
        &reduced.turn,
        &next_sig.status,
        turn_switched,
        next_sig.has_error_priority,
        Some(&store.signal_context()),
        now_ms,
    ) && !next_sig.reply_settling
        && !(dismissed_reply && (obs.delegation.is_some() || active_deleg.is_some()));
    let mut final_turn = reduced.turn;
    if will_notify_now
        && let Some(ref mut r) = final_turn.reply
    {
        r.notified = true;
    }
    let cand_owner = if keep_id
        && let Some(ex) = existing
    {
        let mut o = eff_owner;
        o.process_id = ex.owner.process_id.clone();
        if !replace_disp {
            o.displayed_process_id = ex.owner.displayed_process_id.clone();
        }
        o.process_instance = ex.owner.process_instance.clone();
        o
    } else {
        eff_owner
    };
    let cand_key = session_key(&obs.base.agent, &obs.base.task_id, target_pid);
    let cand_session = Session {
        key: cand_key.clone(),
        agent: obs.base.agent.clone(),
        task_id: obs.base.task_id.clone(),
        platform: obs.base.platform,
        generation: existing
            .map(|e| e.generation.clone())
            .unwrap_or_else(|| store.gen_for(&format!("turn:{key}"))),
        session_generation: existing
            .filter(|e| e.location.project_id == target_pid && e.location.presentation_host == pres_host)
            .map(|e| e.session_generation.clone())
            .unwrap_or_else(|| store.gen_for(&format!("turnsg:{key}"))),
        location: SessionLocation {
            project_id: target_pid.to_owned(),
            project_name: target_name.to_owned(),
            cwd: target_cwd.to_owned(),
            authoritative: if preserve {
                existing.expect("checked").location.authoritative
            } else {
                (obs.authoritative_workspace && project_id == obs.base.project_id)
                    || existing.is_some_and(|e| e.location.authoritative)
            },
            sidebar_project_id: if preserve {
                existing.expect("checked").location.sidebar_project_id.clone()
            } else if cand_owner.surface == Some(ClientSurface::Desktop) {
                loc.sidebar_project_id.clone().or_else(|| {
                    existing
                        .filter(|e| {
                            e.owner.surface == Some(ClientSurface::Desktop)
                                && e.location.project_id == project_id
                        })
                        .and_then(|e| e.location.sidebar_project_id.clone())
                })
            } else {
                None
            },
            presentation_host: pres_host,
            nav_host_revoked: nav_revoked,
        },
        owner: cand_owner.clone(),
        execution: ExecutionState {
            current: final_turn,
            pending: next_pending,
            retired_turns: next_retired,
            overflowed_turns: next_overflowed,
            pending_overflow: next_pending_ov,
            boundary_ts: next_boundary,
            sequence_fence: next_fence,
            turn_op: if preserve || obs.passive {
                existing.map_or(Some(obs.op), |e| e.execution.turn_op)
            } else {
                Some(obs.op)
            },
            owner_via: eff_via,
        },
        background: if obs.passive {
            existing.map_or(next_bg, |e| e.background.clone())
        } else {
            next_bg
        },
        has_lifecycle_hook: if preserve {
            hook_takeover || existing.expect("checked").has_lifecycle_hook
        } else {
            obs.base.via == EventVia::Hook || existing.is_some_and(|e| e.has_lifecycle_hook)
        },
        hook_workspace: if reduced.ignored
            || (preserve
                && !hook_takeover
                && target_pid != obs.base.project_id
                && existing.is_some_and(|e| e.hook_workspace.is_some()))
        {
            existing.and_then(|e| e.hook_workspace.clone())
        } else {
            next_hook_workspace
        },
        explicit_project_name: if reduced.ignored
            || (preserve && !hook_takeover && target_pid != obs.base.project_id)
        {
            existing.and_then(|e| e.explicit_project_name.clone())
        } else {
            crate::location::next_explicit_project_name(
                &obs.base.project_id,
                obs.project_name.as_deref(),
                target_pid,
                existing.and_then(|e| e.explicit_project_name.as_deref()),
                existing.map(|e| e.location.project_id.as_str()),
            )
        },
        group_label: obs.group_label.clone().or_else(|| {
            existing
                .filter(|e| e.execution.owner_via == eff_via)
                .and_then(|e| e.group_label.clone())
        }),
        observed_at_ms: now_ms,
        changed_at_ms: eff_changed_at,
        representative_at_ms: if preserve {
            existing.expect("checked").representative_at_ms
        } else {
            eff_changed_at
        },
        representative_seq: existing.map_or(0, |e| e.representative_seq),
        dormant_since_ms: decide_turn_dormancy(
            eff_via,
            cand_owner.surface,
            cand_owner.tty.as_deref(),
            &next_sig.status,
            obs.passive,
            preserve,
            existing.and_then(|e| e.dormant_since_ms),
            now_ms,
        ),
        watcher_lease: obs.base.policy.watcher_lease.map(str::to_owned),
        supports_background: obs.base.policy.supports_background(),
        hides_unbound_idle_non_terminal: obs.base.policy.hides_unbound_idle_non_terminal(),
        is_extension: obs.base.policy.is_extension(),
    };

    let cand_sig = derive_signal(&cand_session, Some(&next_ctx), now_ms);
    let unchanged = existing.is_some_and(|ex| {
        prev_sig.as_ref().is_some_and(|ps| {
            !turn_switched
                && !will_notify_now
                && !new_hook_begin
                && !hook_takeover
                && is_observable_session_unchanged(ex, ps, &cand_session, &cand_sig)
        })
    });
    let rep_refresh = unchanged
        && obs.op == TurnOp::Attention
        && !reduced.ignored
        && existing.is_some_and(|ex| equal_priority_sibling_leads(store, ex, &cand_sig, now_ms));
    let mut final_session = cand_session;
    if unchanged {
        let ex = existing.expect("checked");
        final_session.generation = ex.generation.clone();
        final_session.changed_at_ms = ex.changed_at_ms;
        final_session.representative_at_ms = if rep_refresh { now_ms } else { ex.representative_at_ms };
        final_session.representative_seq = if rep_refresh {
            store.representative_seq + 1
        } else {
            ex.representative_seq
        };
    } else {
        if !(preserve && !hook_takeover && fill_tty.is_none()) {
            final_session.generation = store.gen_for(&format!("turn:{}", final_session.key));
        }
        final_session.representative_seq = if preserve {
            existing.expect("checked").representative_seq
        } else {
            store.representative_seq + 1
        };
    }

    let begins_new_user_turn = obs.op == TurnOp::Begin
        && (obs.base.via == EventVia::Connector
            || (obs.base.via == EventVia::Hook && obs.base.policy.order_mode() != OrderKind::ExecutionSeq));
    let releases_children =
        should_release_children_on_turn(obs, &cand_sig.status, preserve, begins_new_user_turn);
    let clear_ack = !preserve
        && cand_sig.status != "confirmed"
        && !(cand_sig.status == "idle"
            && prev_sig
                .as_ref()
                .is_some_and(|p| matches!(p.status.as_str(), "confirmed" | "idle")));
    let bind_changes = plan_hook_binding_changes(
        store,
        &binding,
        PlanHookBindingInput {
            agent: &obs.base.agent,
            task_id: &obs.base.task_id,
            project_id: target_pid,
            project_name: target_name,
            cwd: target_cwd,
            platform: obs.base.platform,
            tty: cand_owner.tty.as_deref().unwrap_or(""),
            policy: &obs.base.policy,
            is_end: false,
            allow_unlinked: false,
            now_ms,
            nano_ts: &obs.base.nano_ts,
        },
    );

    let final_key = final_session.key.clone();
    let mut changes = StateChanges::default();
    changes.upsert_sessions.push(final_session);
    if store.presence.contains_key(&final_key) && !obs.base.policy.is_extension() {
        changes.remove_presences.push(final_key.clone());
    }
    changes.upsert_projects.push(ProjectEntry {
        project_id: target_pid.to_owned(),
        project_name: target_name.to_owned(),
        repo_path: (!target_cwd.is_empty()).then(|| target_cwd.to_owned()),
    });
    if obs.op == TurnOp::Begin {
        changes.clear_retired_interactions_for.push((
            obs.base.platform,
            obs.base.agent.clone(),
            obs.base.task_id.clone(),
        ));
    }
    changes.remove_cold_background = cold_remove_keys;
    if cleared_bg {
        changes.remove_incomplete_bg_sessions.push(bg_session_id(
            &obs.base.task_id,
            &obs.base.agent,
            obs.base.platform,
        ));
    }
    if clear_suppressed && (!preserve || hook_takeover) {
        changes.clear_suppressed_stop = Some(key);
    }
    if clear_ack {
        changes.clear_reconcile_receipts.push(final_key.clone());
    }
    if existing.is_some_and(|e| e.location.project_id != target_pid) {
        changes.update_reconcile_project = Some((final_key.clone(), target_pid.to_owned()));
    }
    if releases_children {
        changes.new_turn_for_delegation = Some(final_key.clone());
    }
    if let Some((ref parent_agent, origin)) = obs.delegation
        && active_deleg.is_none()
    {
        changes.upsert_delegations.push(DelegationLink {
            child_key: final_key.clone(),
            child_agent: store.tool_info.canonical_id(&obs.base.agent).to_owned(),
            parent_agent: parent_agent.clone(),
            origin,
            parent_key: None,
            parent_generation: None,
            released: false,
            ambiguous: false,
        });
    }

    Decision::Apply {
        changes: Box::new(changes.merge(bind_changes)),
        outcome: EventDecision::ok(
            target_pid,
            target_name,
            cand_sig.message,
            cand_sig.status.clone(),
            !unchanged || rep_refresh,
            will_notify_now,
            Some(target_pid.to_owned()),
        ),
        lifecycle: Some(LifecycleHint {
            agent: obs.base.agent.clone(),
            task_id: obs.base.task_id.clone(),
            status: cand_sig.status,
            is_presence: false,
            is_removal: false,
            delegated: obs.delegation.is_some() || active_deleg.is_some(),
        }),
    }
}
