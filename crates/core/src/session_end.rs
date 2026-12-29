use crate::background::{
    cold_background_keys_for_session, is_background_incomplete, BackgroundOwnerSpec,
};
use crate::hosts::OrderKind;
use crate::lifecycle::{decide_hook_session_end, has_settling_fact, HookEndDecision};
use crate::limits::has_critical_pending_turn;
use crate::model::{
    bg_session_id, Decision, EventDecision, IdleFact, LifecycleHint, Presence, Session,
    SessionObservation, StateChanges, Turn,
};
use crate::ordering::{evaluate_turn_id_order, OrderObs};
use crate::owner::{
    fallback_origin_changes, has_owner_conflict, plan_hook_binding_changes,
    preserve_migrated_session_fallback, resolve_hook_process_binding, BindingResolution,
    HookBindingInput, OwnerCheck, PlanHookBindingInput,
};
use crate::read_receipt::reply_stamp_of;
use crate::signal::{
    derive_signal, is_switch_capacity_reached, migrated_unread_reply, safe_message, DerivedSignal,
    SignalContext,
};
use crate::store::CoreStore;
use crate::types::{
    ClientSurface, EventVia, RowKind, STALE_AUTHORITATIVE_TERMINATION_ERROR,
    STALE_WATCHER_RECONCILIATION_ERROR,
};
use std::collections::BTreeSet;

pub fn is_observable_session_unchanged(
    prev: &Session,
    prev_sig: &DerivedSignal,
    next: &Session,
    next_sig: &DerivedSignal,
) -> bool {
    prev.location.project_id == next.location.project_id
        && prev.location.project_name == next.location.project_name
        && prev.location.cwd == next.location.cwd
        && prev.location.authoritative == next.location.authoritative
        && prev.location.sidebar_project_id == next.location.sidebar_project_id
        && prev.location.presentation_host == next.location.presentation_host
        && prev.location.nav_host_revoked == next.location.nav_host_revoked
        && prev.owner.surface == next.owner.surface
        && prev.owner.tty == next.owner.tty
        && prev.owner.host_session_id == next.owner.host_session_id
        && prev.owner.displayed_process_id == next.owner.displayed_process_id
        && prev.owner.process_instance == next.owner.process_instance
        && prev.execution.owner_via == next.execution.owner_via
        && prev.has_lifecycle_hook == next.has_lifecycle_hook
        && prev.group_label == next.group_label
        && prev_sig.status == next_sig.status
        && prev_sig.color == next_sig.color
        && prev_sig.message == next_sig.message
        && prev_sig.diagnostic_code == next_sig.diagnostic_code
        && prev_sig.active_reply.as_ref().and_then(|r| r.completion_id.as_deref())
            == next_sig.active_reply.as_ref().and_then(|r| r.completion_id.as_deref())
        && prev_sig.active_reply.as_ref().and_then(|r| r.turn_id.as_deref())
            == next_sig.active_reply.as_ref().and_then(|r| r.turn_id.as_deref())
        && reply_stamp_of(prev_sig.active_reply.as_ref())
            == reply_stamp_of(next_sig.active_reply.as_ref())
        && prev_sig.active_reply.as_ref().map(|r| r.occurred_at.as_str())
            == next_sig.active_reply.as_ref().map(|r| r.occurred_at.as_str())
        && prev_sig.active_reply.as_ref().map(|r| r.seq)
            == next_sig.active_reply.as_ref().map(|r| r.seq)
        && prev_sig.migrated_reply.as_ref().map(|r| r.origin.surface)
            == next_sig.migrated_reply.as_ref().map(|r| r.origin.surface)
        && prev_sig.migrated_reply.as_ref().and_then(|r| r.origin.tty.as_deref())
            == next_sig.migrated_reply.as_ref().and_then(|r| r.origin.tty.as_deref())
        && prev.execution.current.reply.as_ref().is_some_and(|r| r.backfill)
            == next.execution.current.reply.as_ref().is_some_and(|r| r.backfill)
        && prev.dormant_since_ms.is_some() == next.dormant_since_ms.is_some()
}

#[allow(clippy::too_many_arguments)]
pub fn reduce_session_end(
    store: &CoreStore,
    obs: &SessionObservation,
    project_id: &str,
    project_name: &str,
    cwd: &str,
    key: &str,
    existing: Option<&Session>,
    existing_pres: Option<&Presence>,
    now_ms: i64,
) -> Decision {
    let prev_ack = store.receipts.get_reconcile(key);

    if matches!(obs.base.via, EventVia::Watcher | EventVia::Connector) {
        let has_row = existing.is_some() || existing_pres.is_some();
        let row_proj = existing
            .map(|e| e.location.project_id.as_str())
            .or_else(|| existing_pres.map(|p| p.project_id.as_str()));
        let row_gen = existing
            .map(|e| e.generation.as_str())
            .or_else(|| existing_pres.map(|p| p.generation.as_str()));
        let row_platform = existing.map(|e| e.platform).or_else(|| existing_pres.map(|p| p.platform));

        let exit_owner_spec = if let Some(ex) = existing {
            BackgroundOwnerSpec {
                task_id: &obs.base.task_id,
                agent: &obs.base.agent,
                platform: obs.base.platform,
                surface: ex.owner.surface,
                tty: ex.owner.tty.as_deref(),
                host_session_id: ex.owner.host_session_id.as_deref(),
                process_id: ex.owner.process_id.as_deref(),
                process_instance: ex.owner.process_instance.as_deref(),
                owner_epoch: Some(ex.owner.epoch),
            }
        } else if let Some(ep) = existing_pres {
            BackgroundOwnerSpec {
                task_id: &obs.base.task_id,
                agent: &obs.base.agent,
                platform: obs.base.platform,
                surface: ep.surface,
                tty: ep.tty.as_deref(),
                host_session_id: None,
                process_id: None,
                process_instance: None,
                owner_epoch: None,
            }
        } else {
            BackgroundOwnerSpec {
                task_id: &obs.base.task_id,
                agent: &obs.base.agent,
                platform: obs.base.platform,
                surface: obs.surface,
                tty: (!obs.tty.is_empty()).then_some(obs.tty.as_str()),
                host_session_id: obs.host_session_id.as_deref(),
                process_id: obs.process_id.as_deref(),
                process_instance: obs.process_instance.as_deref(),
                owner_epoch: None,
            }
        };

        let bg_cleanup = if has_row && obs.base.policy.supports_background() {
            StateChanges {
                remove_incomplete_bg_sessions: vec![bg_session_id(
                    &obs.base.task_id,
                    &obs.base.agent,
                    obs.base.platform,
                )],
                remove_cold_background: cold_background_keys_for_session(
                    store,
                    &obs.base.task_id,
                    &obs.base.agent,
                    obs.base.platform,
                    Some(&exit_owner_spec),
                ),
                ..StateChanges::default()
            }
        } else {
            StateChanges::default()
        };

        let fallback_decision = |s: &Session, bg: StateChanges| {
            let fc = fallback_origin_changes(store, s, now_ms, None, None, None);
            let fb = preserve_migrated_session_fallback(
                s,
                now_ms,
                store,
                &obs.base.policy,
                fc.restored_pid,
                &obs.base.nano_ts,
                fc.fallback_failed,
            );
            let fb_sig = store.derived_signal(&fb, now_ms);
            let mut chg = StateChanges::default();
            chg.upsert_sessions.push(fb);
            let merged = chg.merge(bg).merge(fc.changes);
            Decision::Apply {
                changes: Box::new(merged),
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    fb_sig.message,
                    fb_sig.status.clone(),
                    true,
                    false,
                    None,
                ),
                lifecycle: Some(LifecycleHint {
                    agent: obs.base.agent.clone(),
                    task_id: obs.base.task_id.clone(),
                    status: fb_sig.status,
                    is_presence: false,
                    is_removal: false,
                    delegated: store.delegations.contains_key(key),
                }),
            }
        };

        let bound = (obs.base.via == EventVia::Watcher)
            .then(|| store.bindings.get(&obs.base.task_id))
            .flatten();
        let tty_mismatch = !obs.tty.is_empty()
            && (existing.is_some_and(|e| {
                e.owner.surface == Some(ClientSurface::Desktop)
                    || e.owner.tty.as_deref() != Some(obs.tty.as_str())
            }) || existing_pres.is_some_and(|p| {
                p.surface == Some(ClientSurface::Desktop)
                    || p.tty.as_deref().is_some_and(|t| t != obs.tty.as_str())
            }) || bound.is_some_and(|b| b.tty != obs.tty));
        let eff_sess_surf = existing.and_then(|e| {
            e.owner
                .surface
                .filter(|&s| s != ClientSurface::Unknown)
                .or_else(|| e.owner.tty.as_ref().map(|_| ClientSurface::Terminal))
        });
        let eff_pres_surf = existing_pres.and_then(|p| {
            p.surface
                .filter(|&s| s != ClientSurface::Unknown)
                .or_else(|| p.tty.as_ref().map(|_| ClientSurface::Terminal))
        });
        let surf_mismatch = obs.surface.is_some_and(|s| s != ClientSurface::Unknown)
            && (eff_sess_surf.is_some_and(|es| Some(es) != obs.surface)
                || eff_pres_surf.is_some_and(|ep| Some(ep) != obs.surface)
                || (bound.is_some() && obs.surface != Some(ClientSurface::Terminal)));

        if obs.base.via == EventVia::Watcher {
            if (obs.backfill
                && (!(obs.base.policy.supports_cold_boot_backfill()
                    || obs.base.policy.authoritative_watcher())
                    || !existing
                        .and_then(|e| e.execution.current.reply.as_ref())
                        .is_some_and(|r| r.backfill)))
                || obs.expected_generation.is_none()
                || (has_row
                    && (row_gen != obs.expected_generation.as_deref()
                        || row_proj != Some(project_id)
                        || row_platform != Some(obs.base.platform)))
                || tty_mismatch
                || surf_mismatch
                || (!has_row
                    && prev_ack.is_some_and(|a| {
                        a.reconcile.as_ref().map(|r| r.generation.as_str())
                            != obs.expected_generation.as_deref()
                    }))
                || prev_ack.is_some_and(|a| a.platform != obs.base.platform)
                || (!has_row
                    && prev_ack.is_none()
                    && (store.missed_tasks_incomplete || bound.is_some_and(|b| b.switch_capacity_reached)))
                || has_settling_fact(existing)
                || existing.is_some_and(|e| {
                    has_critical_pending_turn(e) || is_switch_capacity_reached(e, &store.bindings)
                })
            {
                return Decision::Reject {
                    error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
                    capacity_missed: false,
                };
            }
            if !has_row && prev_ack.is_none() {
                return Decision::Ignore {
                    outcome: EventDecision::ok(
                        project_id,
                        project_name,
                        safe_message(&obs.base.agent, "inactive", RowKind::Session, None, &store.tool_info),
                        "inactive",
                        false,
                        false,
                        None,
                    ),
                };
            }
            let surface_matches = !obs.base.policy.watcher_end_verifies_surface()
                || existing.is_none_or(|e| {
                    if obs.surface == Some(ClientSurface::Terminal) {
                        e.owner.surface == Some(ClientSurface::Terminal)
                            && e.owner.tty.as_deref().unwrap_or("") == obs.tty
                    } else {
                        e.owner.surface == Some(ClientSurface::Desktop) && e.owner.tty.is_none()
                    }
                });
            if !surface_matches {
                return Decision::Reject {
                    error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
                    capacity_missed: false,
                };
            }
            if let Some(ex) = existing
                && migrated_unread_reply(ex).is_some()
            {
                return if obs.base.policy.watcher_end_verifies_surface() {
                    fallback_decision(ex, bg_cleanup)
                } else {
                    Decision::Reject {
                        error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
                        capacity_missed: false,
                    }
                };
            }
        } else {
            let match_row = has_row && row_proj == Some(project_id) && row_platform == Some(obs.base.platform);
            let match_ack = !has_row
                && prev_ack.is_some_and(|a| {
                    a.reconcile.as_ref().is_some_and(|r| r.project_id == project_id)
                        && a.platform == obs.base.platform
                });
            if (obs.expected_generation.is_some()
                && !(match_row && row_gen == obs.expected_generation.as_deref())
                && !(match_ack
                    && prev_ack
                        .and_then(|a| a.reconcile.as_ref())
                        .map(|r| r.generation.as_str())
                        == obs.expected_generation.as_deref()))
                || (has_row && !match_row)
                || tty_mismatch
                || surf_mismatch
                || has_settling_fact(existing)
                || existing.is_some_and(has_critical_pending_turn)
            {
                return Decision::Reject {
                    error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
                    capacity_missed: false,
                };
            }
            if !has_row && prev_ack.is_none() {
                return Decision::Ignore {
                    outcome: EventDecision::ok(
                        project_id,
                        project_name,
                        safe_message(&obs.base.agent, "inactive", RowKind::Session, None, &store.tool_info),
                        "inactive",
                        false,
                        false,
                        None,
                    ),
                };
            }
            if let Some(ex) = existing
                && migrated_unread_reply(ex).is_some()
            {
                let proves_exit = obs.surface.is_some()
                    && obs.surface == ex.owner.surface
                    && (obs.surface != Some(ClientSurface::Terminal)
                        || (!obs.tty.is_empty() && ex.owner.tty.as_deref() == Some(obs.tty.as_str())));
                return if proves_exit {
                    fallback_decision(ex, bg_cleanup)
                } else {
                    Decision::Reject {
                        error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
                        capacity_missed: false,
                    }
                };
            }
        }

        let mut proc_changes = StateChanges::default();
        if obs.base.via == EventVia::Watcher
            && obs.base.policy.supports_process_binding()
            && obs.base.policy.is_process_presence_task
            && has_row
            && bound.is_none_or(|b| b.platform == obs.base.platform && (obs.tty.is_empty() || b.tty == obs.tty))
        {
            if let Some(b) = bound {
                let bound_sess = store.sessions.get(&b.session_key);
                let bound_owner_spec = if let Some(bs) = bound_sess {
                    BackgroundOwnerSpec {
                        task_id: &b.session_task_id,
                        agent: &obs.base.agent,
                        platform: b.platform,
                        surface: bs.owner.surface,
                        tty: bs.owner.tty.as_deref(),
                        host_session_id: bs.owner.host_session_id.as_deref(),
                        process_id: bs.owner.process_id.as_deref(),
                        process_instance: bs.owner.process_instance.as_deref(),
                        owner_epoch: Some(bs.owner.epoch),
                    }
                } else {
                    BackgroundOwnerSpec {
                        task_id: &b.session_task_id,
                        agent: &obs.base.agent,
                        platform: b.platform,
                        surface: Some(ClientSurface::Terminal),
                        tty: Some(b.tty.as_str()),
                        host_session_id: None,
                        process_id: Some(b.process_id.as_str()),
                        process_instance: None,
                        owner_epoch: None,
                    }
                };
                let bound_bg_incomp = bg_session_id(&b.session_task_id, &obs.base.agent, b.platform);
                let bound_bg_cold = cold_background_keys_for_session(
                    store,
                    &b.session_task_id,
                    &obs.base.agent,
                    b.platform,
                    Some(&bound_owner_spec),
                );
                if let Some(bs) = bound_sess
                    && migrated_unread_reply(bs).is_some()
                {
                    let fc = fallback_origin_changes(
                        store,
                        bs,
                        now_ms,
                        None,
                        None,
                        Some(&obs.base.task_id),
                    );
                    proc_changes.upsert_sessions.push(preserve_migrated_session_fallback(
                        bs,
                        now_ms,
                        store,
                        &obs.base.policy,
                        fc.restored_pid,
                        &obs.base.nano_ts,
                        fc.fallback_failed,
                    ));
                    proc_changes.remove_incomplete_bg_sessions.push(bound_bg_incomp);
                    proc_changes.remove_cold_background.extend(bound_bg_cold);
                    proc_changes = proc_changes.merge(fc.changes);
                } else if bound_sess.is_none_or(|bs| {
                    bs.location.project_id == b.project_id && bs.platform == b.platform
                }) {
                    proc_changes.remove_sessions.push(b.session_key.clone());
                    proc_changes.clear_reconcile_receipts.push(b.session_key.clone());
                    proc_changes.remove_incomplete_bg_sessions.push(bound_bg_incomp);
                    proc_changes.remove_cold_background.extend(bound_bg_cold);
                }
            }
            proc_changes.remove_bindings.push(obs.base.task_id.clone());
            proc_changes.remove_retired_owners.push(obs.base.task_id.clone());
        }

        let state_changed = has_row || prev_ack.is_some() || !proc_changes.remove_bindings.is_empty();
        let mut base_changes = StateChanges::default();
        if existing.is_some() {
            base_changes.remove_sessions.push(key.to_owned());
        }
        if existing_pres.is_some() {
            base_changes.remove_presences.push(key.to_owned());
        }
        base_changes.clear_reconcile_receipts.push(key.to_owned());
        let merged = base_changes.merge(bg_cleanup).merge(proc_changes);
        return Decision::Apply {
            changes: Box::new(merged),
            outcome: EventDecision::ok(
                project_id,
                project_name,
                safe_message(&obs.base.agent, "inactive", RowKind::Session, None, &store.tool_info),
                "inactive",
                state_changed,
                false,
                None,
            ),
            lifecycle: Some(LifecycleHint {
                agent: obs.base.agent.clone(),
                task_id: obs.base.task_id.clone(),
                status: "inactive".to_owned(),
                is_presence: existing.is_none() && existing_pres.is_some(),
                is_removal: true,
                delegated: store.delegations.contains_key(key),
            }),
        };
    }

    // Hook session end
    let mut record_ended_ts: Option<String> = None;
    let mut end_boundary = existing.and_then(|e| e.execution.boundary_ts.clone());
    if obs.base.policy.order_mode() == OrderKind::TurnId {
        let ev = evaluate_turn_id_order(
            store,
            OrderObs::Session(obs),
            project_id,
            project_name,
            existing,
            now_ms,
            None,
        );
        if let Some(err) = ev.reject_error {
            return Decision::Reject {
                error: err.to_owned(),
                capacity_missed: false,
            };
        }
        if let Some(outcome) = ev.ignore_outcome {
            if let Some(ts) = ev.record_ended_ts {
                let changes = StateChanges {
                    set_ended_session: Some((obs.base.task_id.clone(), ts)),
                    ..StateChanges::default()
                };
                return Decision::Apply {
                    changes: Box::new(changes),
                    outcome,
                    lifecycle: None,
                };
            }
            return Decision::Ignore { outcome };
        }
        record_ended_ts = ev.record_ended_ts;
        end_boundary = ev.boundary_ts;
    }

    let binding = resolve_hook_process_binding(
        store,
        HookBindingInput::from_session(obs, project_id, cwd, existing, now_ms),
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
                    "Stale session end ignored",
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
                    "Stale session end ignored",
                    "idle",
                    false,
                    false,
                    Some(b.project_id.clone()),
                ),
            };
        }
        _ => {}
    }

    let sig = existing.map(|s| store.derived_signal(s, now_ms));
    let confirmed_owner = existing.is_some_and(|ex| {
        sig.as_ref().is_some_and(|s| s.status == "confirmed")
            && (matches!(ex.execution.owner_via, EventVia::Desktop | EventVia::Metadata)
                || (ex.execution.owner_via == EventVia::Watcher
                    && (ex.has_lifecycle_hook || ex.owner.surface == Some(ClientSurface::Desktop))))
    });
    if existing.is_some_and(|ex| {
        ex.location.project_id != project_id
            || ex.platform != obs.base.platform
            || (ex.execution.owner_via != EventVia::Hook && !confirmed_owner)
    }) || (existing.is_none() && existing_pres.is_some())
        || prev_ack.is_some_and(|a| a.platform != obs.base.platform)
    {
        return Decision::Reject {
            error: STALE_AUTHORITATIVE_TERMINATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    }

    if let Some(ex) = existing {
        let live_known = ex.owner.tty.is_some()
            || ex.owner.host_session_id.is_some()
            || ex.owner.surface.is_some_and(|s| s != ClientSurface::Unknown);
        let proof = !obs.tty.is_empty()
            || obs.host_session_id.is_some()
            || matches!(binding, BindingResolution::Bound { .. })
            || (obs.surface.is_some_and(|s| s != ClientSurface::Unknown)
                && ex.owner.tty.is_none()
                && ex.owner.host_session_id.is_none());
        if (live_known && !proof)
            || has_owner_conflict(
                ex,
                OwnerCheck {
                    platform: Some(obs.base.platform),
                    surface: obs.surface,
                    tty: &obs.tty,
                    host_session_id: obs.host_session_id.as_deref(),
                    process_id: obs.process_id.as_deref(),
                    process_instance: obs.process_instance.as_deref(),
                    check_surface: true,
                    reject_unknown_against_known: true,
                    reject_missing_against_known: false,
                },
            )
        {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    "Stale session end ignored",
                    sig.as_ref().map_or("idle", |s| s.status.as_str()),
                    false,
                    false,
                    Some(ex.location.project_id.clone()),
                ),
            };
        }
    }

    let end_dec = decide_hook_session_end(existing, now_ms, store);
    let bound_pid = match &binding {
        BindingResolution::Bound { process_id, .. } => Some(process_id.as_str()),
        _ => None,
    };
    let hook_exit_owner = if let Some(ex) = existing {
        BackgroundOwnerSpec {
            task_id: &obs.base.task_id,
            agent: &obs.base.agent,
            platform: obs.base.platform,
            surface: ex.owner.surface,
            tty: ex.owner.tty.as_deref(),
            host_session_id: ex.owner.host_session_id.as_deref(),
            process_id: ex.owner.process_id.as_deref(),
            process_instance: ex.owner.process_instance.as_deref(),
            owner_epoch: Some(ex.owner.epoch),
        }
    } else {
        BackgroundOwnerSpec {
            task_id: &obs.base.task_id,
            agent: &obs.base.agent,
            platform: obs.base.platform,
            surface: obs.surface,
            tty: (!obs.tty.is_empty()).then_some(obs.tty.as_str()),
            host_session_id: obs.host_session_id.as_deref(),
            process_id: bound_pid.or(obs.process_id.as_deref()),
            process_instance: obs.process_instance.as_deref(),
            owner_epoch: None,
        }
    };
    let bg_cold = if obs.base.policy.supports_background() {
        cold_background_keys_for_session(
            store,
            &obs.base.task_id,
            &obs.base.agent,
            obs.base.platform,
            Some(&hook_exit_owner),
        )
    } else {
        Vec::new()
    };

    if let HookEndDecision::KeepDormant {
        status: end_status,
        dormant_since_ms,
        preserve_state,
        noop_replay,
        fallback_origin,
    } = end_dec
        && let Some(ex) = existing
    {
        let ex_sig = sig.as_ref().expect("existing has sig");
        if noop_replay {
            let outcome = EventDecision::ok(
                project_id,
                project_name,
                &ex_sig.message,
                &ex_sig.status,
                false,
                false,
                None,
            );
            if end_boundary != ex.execution.boundary_ts {
                let mut updated = ex.clone();
                updated.execution.boundary_ts = end_boundary;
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
        let keep_bg_cap = preserve_state
            && obs.base.policy.supports_background()
            && is_background_incomplete(store, &obs.base.task_id, &obs.base.agent, obs.base.platform);
        let fc = fallback_origin
            .then(|| fallback_origin_changes(store, ex, now_ms, None, None, bound_pid));
        let kept = if fallback_origin {
            let mut fb = preserve_migrated_session_fallback(
                ex,
                now_ms,
                store,
                &obs.base.policy,
                fc.as_ref().and_then(|f| f.restored_pid.clone()),
                &obs.base.nano_ts,
                fc.as_ref().is_some_and(|f| f.fallback_failed),
            );
            fb.execution.boundary_ts = end_boundary;
            fb
        } else {
            let mut next = ex.clone();
            next.generation = store.gen_for(&format!("end:{key}"));
            next.execution.boundary_ts = end_boundary;
            next.execution.turn_op = None;
            if end_status != "confirmed" {
                next.execution.owner_via = EventVia::Hook;
            }
            if !preserve_state {
                let mut t = Turn {
                    next_seq: 1,
                    ..Turn::default()
                };
                if end_status == "confirmed" && ex.execution.current.reply.is_some() {
                    t.reply = ex.execution.current.reply.clone();
                } else {
                    t.idle = Some(IdleFact {
                        ts: obs.base.nano_ts.clone(),
                        seq: 1,
                    });
                }
                next.execution.current = t;
            }
            next.background.activities.clear();
            next.background.still_running = false;
            next.dormant_since_ms = dormant_since_ms;
            next.observed_at_ms = now_ms;
            next.changed_at_ms = now_ms;
            next.representative_at_ms = now_ms;
            next.representative_seq = store.representative_seq + 1;
            next
        };
        let filtered_bg: BTreeSet<crate::model::BgSessionKey>;
        let k_sig = if keep_bg_cap {
            store.derived_signal(&kept, now_ms)
        } else {
            let rm_id = bg_session_id(&obs.base.task_id, &obs.base.agent, obs.base.platform);
            filtered_bg = store
                .incomplete_bg_sessions
                .iter()
                .filter(|v| *v != &rm_id)
                .cloned()
                .collect();
            let ctx = SignalContext {
                bindings: &store.bindings,
                incomplete_bg_sessions: &filtered_bg,
                bg_evidence_capacity_reached: store.bg_evidence_capacity_reached,
                tool_info: &store.tool_info,
            };
            derive_signal(&kept, Some(&ctx), now_ms)
        };
        let fallback_bind_end = if fallback_origin {
            plan_hook_binding_changes(
                store,
                &binding,
                PlanHookBindingInput {
                    agent: &obs.base.agent,
                    task_id: &obs.base.task_id,
                    project_id,
                    project_name,
                    cwd,
                    platform: obs.base.platform,
                    tty: &obs.tty,
                    policy: &obs.base.policy,
                    is_end: true,
                    allow_unlinked: false,
                    now_ms,
                    nano_ts: &obs.base.nano_ts,
                },
            )
        } else {
            StateChanges::default()
        };
        let mut changes = StateChanges::default();
        changes.upsert_sessions.push(kept);
        changes.remove_cold_background = bg_cold;
        if obs.base.policy.supports_background() && !keep_bg_cap {
            changes.remove_incomplete_bg_sessions.push(bg_session_id(
                &obs.base.task_id,
                &obs.base.agent,
                obs.base.platform,
            ));
        }
        if end_status != "confirmed" && !preserve_state {
            changes.clear_reconcile_receipts.push(key.to_owned());
        }
        let merged = changes
            .merge(fallback_bind_end)
            .merge(fc.map(|f| f.changes).unwrap_or_default());
        return Decision::Apply {
            changes: Box::new(merged),
            outcome: EventDecision::ok(
                project_id,
                project_name,
                k_sig.message,
                k_sig.status.clone(),
                true,
                false,
                None,
            ),
            lifecycle: Some(LifecycleHint {
                agent: obs.base.agent.clone(),
                task_id: obs.base.task_id.clone(),
                status: k_sig.status,
                is_presence: false,
                is_removal: false,
                delegated: store.delegations.contains_key(key),
            }),
        };
    }

    let bind_end = plan_hook_binding_changes(
        store,
        &binding,
        PlanHookBindingInput {
            agent: &obs.base.agent,
            task_id: &obs.base.task_id,
            project_id,
            project_name,
            cwd,
            platform: obs.base.platform,
            tty: &obs.tty,
            policy: &obs.base.policy,
            is_end: true,
            allow_unlinked: false,
            now_ms,
            nano_ts: &obs.base.nano_ts,
        },
    );
    let state_changed =
        existing.is_some() || prev_ack.is_some() || !bind_end.remove_bindings.is_empty();
    let mut changes = StateChanges::default();
    if let Some(ts) = record_ended_ts {
        changes.set_ended_session = Some((obs.base.task_id.clone(), ts));
    }
    if existing.is_some() {
        changes.remove_sessions.push(key.to_owned());
    }
    changes.clear_reconcile_receipts.push(key.to_owned());
    changes.remove_cold_background = bg_cold;
    if obs.base.policy.supports_background() {
        changes.remove_incomplete_bg_sessions.push(bg_session_id(
            &obs.base.task_id,
            &obs.base.agent,
            obs.base.platform,
        ));
    }
    let merged = changes.merge(bind_end);
    Decision::Apply {
        changes: Box::new(merged),
        outcome: EventDecision::ok(
            project_id,
            project_name,
            safe_message(&obs.base.agent, "inactive", RowKind::Session, None, &store.tool_info),
            "inactive",
            state_changed,
            false,
            None,
        ),
        lifecycle: Some(LifecycleHint {
            agent: obs.base.agent.clone(),
            task_id: obs.base.task_id.clone(),
            status: "inactive".to_owned(),
            is_presence: false,
            is_removal: true,
            delegated: store.delegations.contains_key(key),
        }),
    }
}
