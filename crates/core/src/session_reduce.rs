use crate::background::{
    adopt_cold_background, cold_background_keys_for_session, is_background_incomplete,
    BackgroundOwnerSpec,
};
use crate::hosts::{is_unlinked_project_id, OrderKind};
use crate::ingress::resolve_presentation_host;
use crate::lifecycle::decide_turn_dormancy;
use crate::limits::accepts_process_binding_key;
use crate::location::{resolve_incoming_location, LocationObs};
use crate::model::{
    bg_session_id, session_key, BackgroundState, Decision, DelegationLink, EventDecision,
    ExecutionState, IdleFact, LifecycleHint, Presence, ProjectEntry, RetiredUnboundSession,
    Session, SessionLocation, SessionObservation, StateChanges, Turn,
};
use crate::ordering::{evaluate_sequence_order, evaluate_turn_id_order, OrderObs};
use crate::owner::{
    did_owner_migrate, find_unbound_clear_predecessor, is_unbound_session_retired,
    matches_live_session_target, next_execution_owner, plan_hook_binding_changes,
    provisional_binding_for_watcher, resolve_hook_process_binding, resolve_watcher_process_workspace,
    retired_identity_cannot_reclaim, BindingResolution, HookBindingInput, NextOwnerInput,
    PlanHookBindingInput,
};
use crate::session_end::{is_observable_session_unchanged, reduce_session_end};
use crate::signal::{
    capacity_diagnostic_message, derive_signal, presence_status, safe_message, SignalContext,
};
use crate::store::CoreStore;
use crate::types::{
    ClientSurface, EventPlatform, EventVia, PresenceScope, RowKind, SessionOp, SessionStartMode,
    CURRENT_TASK_CAPACITY_ERROR, STALE_WATCHER_RECONCILIATION_ERROR,
};
use std::collections::{BTreeMap, BTreeSet};

pub fn reduce_session(store: &CoreStore, obs: &SessionObservation, now_ms: i64) -> Decision {
    let watcher_ws = (obs.base.via == EventVia::Watcher && obs.op == SessionOp::Presence)
        .then(|| resolve_watcher_process_workspace(store, obs, now_ms))
        .flatten();
    let existing_before = store.sessions.get(&session_key(
        &obs.base.agent,
        &obs.base.task_id,
        watcher_ws
            .as_ref()
            .map_or(obs.base.project_id.as_str(), |(pid, _, _)| pid.as_str()),
    ));
    let loc = match watcher_ws {
        Some((pid, pname, cwd)) => crate::location::ResolvedLocation {
            project_id: pid,
            project_name: pname,
            cwd,
            sidebar_project_id: None,
        },
        None => resolve_incoming_location(store, LocationObs::Session(obs), existing_before),
    };
    let project_id = loc.project_id.as_str();
    let project_name = loc.project_name.as_str();
    let cwd = loc.cwd.as_str();
    let key = session_key(&obs.base.agent, &obs.base.task_id, project_id);
    let existing = store.sessions.get(&key);
    let existing_pres = store.presence.get(&key);
    let effective_op = if obs.op == SessionOp::Open
        && obs.base.via == EventVia::Hook
        && obs.base.policy.hook_unlinked_opens_as_presence()
        && obs.base.policy.unlinked_project_id() == Some(project_id)
    {
        SessionOp::Presence
    } else {
        obs.op
    };

    if obs.require_existing
        && matches!(effective_op, SessionOp::Presence | SessionOp::Open)
        && !matches_live_session_target(
            existing,
            store,
            Some(project_id),
            obs.base.platform,
            obs.surface,
            &obs.tty,
            obs.host_session_id.as_deref(),
            obs.process_id.as_deref(),
            obs.process_instance.as_deref(),
            true,
            false,
            false,
            now_ms,
        )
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

    if effective_op == SessionOp::End {
        return reduce_session_end(
            store,
            obs,
            project_id,
            project_name,
            cwd,
            &key,
            existing,
            existing_pres,
            now_ms,
        );
    }

    if effective_op == SessionOp::Presence {
        if !obs.base.policy.is_extension()
            && let Some(ex) = existing
        {
            let sig = store.derived_signal(ex, now_ms);
            let touch = ex.location.project_id == project_id && ex.platform == obs.base.platform;
            let pname = store
                .projects
                .get(&ex.location.project_id)
                .map(|p| p.project_name.as_str())
                .unwrap_or(project_name);
            let outcome = EventDecision::ok(
                &ex.location.project_id,
                pname,
                sig.message,
                sig.status,
                false,
                false,
                Some(ex.location.project_id.clone()),
            );
            if touch {
                let mut touched = ex.clone();
                touched.observed_at_ms = now_ms;
                let mut changes = StateChanges::default();
                changes.upsert_sessions.push(touched);
                return Decision::Apply {
                    changes: Box::new(changes),
                    outcome,
                    lifecycle: None,
                };
            }
            return Decision::Ignore { outcome };
        }

        let mut sequence_fence = existing_pres.and_then(|p| p.sequence_fence.clone());
        if obs.base.via == EventVia::Hook && obs.base.policy.order_mode() == OrderKind::ExecutionSeq {
            let ev = evaluate_sequence_order(
                store,
                OrderObs::Session(obs),
                project_id,
                project_name,
                existing,
                now_ms,
            );
            if let Some(outcome) = ev.ignore_outcome {
                return Decision::Ignore { outcome };
            }
            sequence_fence = ev.sequence_fence;
        }

        if obs.base.policy.is_extension()
            && let Some(ex) = existing
            && (ex.location.project_id != project_id
                || ex.platform != obs.base.platform
                || obs.delegation.is_some() != store.delegations.contains_key(&key))
        {
            return Decision::Reject {
                error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
                capacity_missed: false,
            };
        }

        if (obs.base.via == EventVia::Watcher
            && obs.base.policy.supports_process_binding()
            && obs.base.policy.is_process_presence_task
            && !accepts_process_binding_key(&store.bindings, &store.retired_owners, &obs.base.task_id))
            || (existing.is_none() && existing_pres.is_none() && store.live_count() >= store.capacity)
        {
            return Decision::Reject {
                error: CURRENT_TASK_CAPACITY_ERROR.to_owned(),
                capacity_missed: true,
            };
        }

        let row_kind = if obs.scope == Some(PresenceScope::Project) && !cwd.is_empty() {
            RowKind::ProjectPresence
        } else {
            RowKind::HostPresence
        };
        let status = presence_status(obs.base.via);
        let next_group = obs.group_label.clone().or_else(|| {
            existing_pres
                .filter(|ep| ep.owner_via == obs.base.via)
                .and_then(|ep| ep.group_label.clone())
        });
        let same_pres = existing_pres.is_some_and(|ep| {
            ep.project_id == project_id
                && ep.cwd == cwd
                && ep.row_kind == row_kind
                && presence_status(ep.owner_via) == status
                && ep.surface == obs.surface
                && ep.tty.as_deref().unwrap_or("") == obs.tty
                && ep.platform == obs.base.platform
                && ep.group_label == next_group
        });
        let next_pres = Presence {
            key: key.clone(),
            agent: obs.base.agent.clone(),
            task_id: obs.base.task_id.clone(),
            platform: obs.base.platform,
            row_kind,
            owner_via: obs.base.via,
            project_id: project_id.to_owned(),
            project_name: project_name.to_owned(),
            explicit_project_name: crate::location::next_explicit_project_name(
                &obs.base.project_id,
                obs.project_name.as_deref(),
                project_id,
                existing_pres.and_then(|p| p.explicit_project_name.as_deref()),
                existing_pres.map(|p| p.project_id.as_str()),
            ),
            cwd: cwd.to_owned(),
            surface: obs.surface,
            tty: (!obs.tty.is_empty()).then(|| obs.tty.clone()),
            group_label: next_group,
            generation: if same_pres {
                existing_pres.expect("checked").generation.clone()
            } else {
                store.gen_for(&format!("pres:{key}"))
            },
            observed_at_ms: now_ms,
            changed_at_ms: if same_pres {
                existing_pres.expect("checked").changed_at_ms
            } else {
                now_ms
            },
            watcher_lease: obs.base.policy.watcher_lease.map(str::to_owned),
            sequence_fence,
            is_process_presence: obs.base.platform == EventPlatform::Macos
                && obs.base.policy.is_process_presence_task
                && obs.base.via == EventVia::Watcher,
            hides_unbound_idle_non_terminal: obs.base.policy.hides_unbound_idle_non_terminal(),
            exact_desktop_app_presence: obs.base.policy.exact_desktop_app_presence,
            windows_process_presence: obs.base.policy.windows_process_presence,
            is_extension: obs.base.policy.is_extension(),
        };

        let mut extra = StateChanges::default();
        if obs.base.platform == EventPlatform::Macos
            && obs.base.via == EventVia::Watcher
            && obs.base.policy.supports_process_binding()
            && obs.base.policy.is_process_presence_task
        {
            if let Some(bound) = store.bindings.get(&obs.base.task_id) {
                if bound.switch_capacity_reached
                    && (bound.platform != obs.base.platform || bound.tty != obs.tty)
                {
                    return Decision::Ignore {
                        outcome: EventDecision::ok(
                            project_id,
                            project_name,
                            capacity_diagnostic_message(
                                &obs.base.agent,
                                "session_switch_capacity",
                                &store.tool_info,
                            ),
                            "error",
                            false,
                            false,
                            Some(bound.project_id.clone()),
                        ),
                    };
                }
                if !obs.tty.is_empty() && bound.tty == obs.tty && bound.platform == obs.base.platform {
                    let mut bumped = bound.clone();
                    bumped.observed_at_ms = now_ms;
                    extra.upsert_bindings.push(bumped);
                } else if !bound.switch_capacity_reached {
                    extra.remove_bindings.push(obs.base.task_id.clone());
                }
            } else if let Some(prov) = provisional_binding_for_watcher(store, obs, now_ms)
                && accepts_process_binding_key(&store.bindings, &store.retired_owners, &obs.base.task_id)
            {
                if let Some(linked) = store.sessions.get(&prov.session_key) {
                    let mut updated_link = linked.clone();
                    updated_link.generation = store.gen_for(&format!("prov:{}", linked.key));
                    updated_link.owner.process_id = Some(obs.base.task_id.clone());
                    updated_link.owner.displayed_process_id = Some(obs.base.task_id.clone());
                    updated_link.changed_at_ms = now_ms;
                    updated_link.representative_at_ms = now_ms;
                    updated_link.representative_seq = store.representative_seq + 1;
                    extra.upsert_sessions.push(updated_link);
                }
                extra.upsert_bindings.push(prov);
            }
        }

        let existing_deleg = store.delegations.get(&key);
        let mut base_changes = StateChanges::default();
        base_changes.upsert_presences.push(next_pres);
        base_changes.upsert_projects.push(ProjectEntry {
            project_id: project_id.to_owned(),
            project_name: project_name.to_owned(),
            repo_path: (!cwd.is_empty()).then(|| cwd.to_owned()),
        });
        if let Some((ref parent_agent, origin)) = obs.delegation
            && existing_deleg.is_none()
        {
            base_changes.upsert_delegations.push(DelegationLink {
                child_key: key.clone(),
                child_agent: store.tool_info.canonical_id(&obs.base.agent).to_owned(),
                parent_agent: parent_agent.clone(),
                origin,
                parent_key: None,
                parent_generation: None,
                released: false,
                ambiguous: false,
            });
        }
        return Decision::Apply {
            changes: Box::new(base_changes.merge(extra)),
            outcome: EventDecision::ok(
                project_id,
                project_name,
                safe_message(&obs.base.agent, status, row_kind, None, &store.tool_info),
                status,
                !same_pres,
                false,
                None,
            ),
            lifecycle: Some(LifecycleHint {
                agent: obs.base.agent.clone(),
                task_id: obs.base.task_id.clone(),
                status: status.to_owned(),
                is_presence: true,
                is_removal: false,
                delegated: obs.delegation.is_some() || existing_deleg.is_some(),
            }),
        };
    }

    if effective_op == SessionOp::Refresh {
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
                        "Stale session refresh ignored",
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
                        "Stale session refresh ignored",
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
        let (bound, disp_pid) = match &binding {
            BindingResolution::Bound {
                process_id,
                displayed_process_id,
                ..
            } => (store.bindings.get(process_id), displayed_process_id.clone()),
            _ => (None, None),
        };
        let outcome = EventDecision::ok(
            project_id,
            project_name,
            sig.as_ref().map_or("Session compacted", |s| s.message.as_str()),
            sig.as_ref().map_or("idle", |s| s.status.as_str()),
            false,
            false,
            None,
        );
        if let (Some(b), Some(ex)) = (bound, existing)
            && b.session_task_id == obs.base.task_id
            && b.project_id == project_id
            && b.platform == obs.base.platform
            && b.tty == obs.tty
            && ex.platform == obs.base.platform
            && ex.owner.tty.as_deref() == Some(obs.tty.as_str())
        {
            let mut nb = b.clone();
            nb.observed_at_ms = now_ms;
            let mut ns = ex.clone();
            ns.observed_at_ms = now_ms;
            if matches!(binding, BindingResolution::Bound { .. }) {
                ns.owner.displayed_process_id = disp_pid;
            }
            let mut changes = StateChanges::default();
            changes.upsert_bindings.push(nb);
            changes.upsert_sessions.push(ns);
            return Decision::Apply {
                changes: Box::new(changes),
                outcome,
                lifecycle: None,
            };
        }
        return Decision::Ignore { outcome };
    }

    // effective_op == SessionOp::Open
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
    if let Some(ex) = existing
        && (ex.platform != obs.base.platform
            || (!obs.base.nano_ts.is_empty()
                && ex
                    .owner
                    .migrated_at_ts
                    .as_deref()
                    .is_some_and(|m| obs.base.nano_ts.as_str() < m)))
    {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                "Stale session open ignored",
                store.derived_signal(ex, now_ms).status,
                false,
                false,
                Some(ex.location.project_id.clone()),
            ),
        };
    }
    if retired_identity_cannot_reclaim(
        existing,
        obs.mode == Some(SessionStartMode::Resume),
        &obs.tty,
        obs.host_session_id.as_deref(),
        obs.process_id.as_deref(),
        obs.process_instance.as_deref(),
        &obs.base.nano_ts,
    ) || is_unbound_session_retired(
        store,
        obs.base.platform,
        &obs.base.agent,
        &obs.base.task_id,
        &obs.base.nano_ts,
        obs.mode == Some(SessionStartMode::Resume),
    ) {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                project_id,
                project_name,
                "Stale session open ignored",
                existing.map_or("idle".to_owned(), |s| store.derived_signal(s, now_ms).status),
                false,
                false,
                Some(existing.map_or(project_id, |s| s.location.project_id.as_str()).to_owned()),
            ),
        };
    }

    let mut ord_boundary = existing.and_then(|e| e.execution.boundary_ts.clone());
    let mut ord_fence = existing.and_then(|e| e.execution.sequence_fence.clone());
    let mut changed_at_ms: Option<i64> = None;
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
            return Decision::Ignore { outcome };
        }
        ord_boundary = ev.boundary_ts;
        changed_at_ms = ev.changed_at_ms;
    } else if obs.base.policy.order_mode() == OrderKind::ExecutionSeq {
        let ev = evaluate_sequence_order(
            store,
            OrderObs::Session(obs),
            project_id,
            project_name,
            existing,
            now_ms,
        );
        if let Some(outcome) = ev.ignore_outcome {
            return Decision::Ignore { outcome };
        }
        ord_fence = ev.sequence_fence;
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
                    "Stale session open ignored",
                    "idle",
                    false,
                    false,
                    owner_project_id.clone(),
                ),
            };
        }
        BindingResolution::SwitchLimit { binding: b, .. } => {
            let msg = capacity_diagnostic_message(
                &obs.base.agent,
                "session_switch_capacity",
                &store.tool_info,
            );
            let target = store.sessions.get(&b.session_key);
            let already = b.switch_capacity_reached;
            let mut next_b = b.clone();
            next_b.observed_at_ms = now_ms;
            next_b.switch_capacity_reached = true;
            let mut changes = StateChanges::default();
            changes.upsert_bindings.push(next_b);
            if let Some(t) = target
                && !already
            {
                let mut bumped = t.clone();
                bumped.generation = store.gen_for(&format!("swcap:{}", t.key));
                bumped.observed_at_ms = now_ms;
                bumped.changed_at_ms = now_ms;
                bumped.representative_at_ms = now_ms;
                bumped.representative_seq = store.representative_seq + 1;
                changes.upsert_sessions.push(bumped);
            }
            return Decision::Apply {
                changes: Box::new(changes),
                outcome: EventDecision::ok(
                    project_id,
                    project_name,
                    msg,
                    "error",
                    !already,
                    false,
                    Some(b.project_id.clone()),
                ),
                lifecycle: None,
            };
        }
        _ => {}
    }

    let preserve_cand = existing.is_some_and(|ex| ex.platform == obs.base.platform);
    let next_surface = if obs.surface == Some(ClientSurface::Unknown)
        && existing.is_some_and(|e| e.owner.surface.is_some_and(|s| s != ClientSurface::Unknown))
    {
        existing.and_then(|e| e.owner.surface)
    } else {
        obs.surface.or_else(|| existing.and_then(|e| e.owner.surface))
    };
    let next_tty = if next_surface == Some(ClientSurface::Desktop) {
        String::new()
    } else if !obs.tty.is_empty() {
        obs.tty.clone()
    } else if preserve_cand {
        existing.and_then(|e| e.owner.tty.clone()).unwrap_or_default()
    } else {
        String::new()
    };
    let prev_latest = existing.and_then(|e| {
        match (e.owner.migrated_at_ts.as_deref(), e.execution.current.latest_ts.as_deref()) {
            (Some(a), Some(b)) => Some(if b > a { b } else { a }),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    });
    let stale_revoked = preserve_cand
        && existing.is_some_and(|e| {
            e.location.nav_host_revoked
                && obs.host_session_id.is_some()
                && obs.host_session_id == e.owner.host_session_id
                && (obs.base.nano_ts.is_empty()
                    || prev_latest.is_none_or(|l| obs.base.nano_ts.as_str() <= l))
        });
    let next_host_id = if next_surface == Some(ClientSurface::Terminal) || stale_revoked {
        None
    } else {
        obs.host_session_id.clone().or_else(|| {
            (preserve_cand && !existing.is_some_and(|e| e.location.nav_host_revoked))
                .then(|| existing.and_then(|e| e.owner.host_session_id.clone()))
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
    let migrated = preserve_cand
        && did_owner_migrate(
            existing,
            next_surface,
            &next_tty,
            next_host_id.as_deref(),
            bound_pid.or(obs.process_id.as_deref()),
            obs.process_instance.as_deref(),
        );
    let cleared_incomplete =
        migrated && obs.base.policy.supports_background() && !store.bg_evidence_capacity_reached;
    let bg_incomplete = obs.base.policy.supports_background()
        && !cleared_incomplete
        && is_background_incomplete(store, &obs.base.task_id, &obs.base.agent, obs.base.platform);
    if bg_incomplete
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
    if existing.is_none() && existing_pres.is_none() && store.live_count() >= store.capacity {
        return Decision::Reject {
            error: CURRENT_TASK_CAPACITY_ERROR.to_owned(),
            capacity_missed: true,
        };
    }
    let clear_pred = (obs.base.via == EventVia::Hook
        && obs.mode == Some(SessionStartMode::Clear)
        && matches!(binding, BindingResolution::Unbound { .. })
        && !preserve_cand)
        .then(|| {
            find_unbound_clear_predecessor(store, obs, next_surface, &next_tty, next_host_id.as_deref())
        })
        .flatten();
    let preserve = preserve_cand && !bg_incomplete;
    let ex_preserved = preserve.then_some(existing).flatten();
    let keep_proj = ex_preserved.is_some_and(|e| !is_unlinked_project_id(&e.location.project_id));
    let target_pid = if keep_proj {
        ex_preserved.expect("checked").location.project_id.as_str()
    } else {
        project_id
    };
    let target_name = if keep_proj {
        store
            .projects
            .get(target_pid)
            .map(|p| p.project_name.as_str())
            .unwrap_or(project_name)
    } else {
        project_name
    };
    let target_cwd = if keep_proj {
        ex_preserved.expect("checked").location.cwd.as_str()
    } else {
        cwd
    };
    let existing_fence = bound_pid.and_then(|pid| store.bindings.get(pid));
    let already_fenced = preserve
        && existing_fence.is_some_and(|f| {
            f.session_task_id == obs.base.task_id
                && f.project_id == target_pid
                && f.platform == obs.base.platform
                && f.tty == next_tty
        });
    let next_owner = next_execution_owner(
        ex_preserved,
        migrated,
        NextOwnerInput {
            surface: next_surface,
            tty: &next_tty,
            host_session_id: if stale_revoked {
                None
            } else {
                obs.host_session_id.as_deref()
            },
            process_id: bound_pid.or_else(|| {
                (preserve && !migrated)
                    .then(|| ex_preserved.and_then(|e| e.owner.process_id.as_deref()))
                    .flatten()
            }),
            displayed_process_id: if already_fenced {
                ex_preserved.and_then(|e| e.owner.displayed_process_id.as_deref())
            } else {
                bound_disp.or_else(|| {
                    (preserve && !migrated)
                        .then(|| ex_preserved.and_then(|e| e.owner.displayed_process_id.as_deref()))
                        .flatten()
                })
            },
            process_instance: obs.process_instance.as_deref().or_else(|| {
                (preserve && !migrated)
                    .then(|| ex_preserved.and_then(|e| e.owner.process_instance.as_deref()))
                    .flatten()
            }),
            nano_ts: &obs.base.nano_ts,
            replaces_surface: false,
            replace_displayed_process_id: already_fenced || bound_pid.is_some(),
        },
    );

    let (cold_adopted, cold_remove_keys) = if !preserve && obs.base.policy.supports_background() {
        let spec = BackgroundOwnerSpec {
            task_id: &obs.base.task_id,
            agent: &obs.base.agent,
            platform: obs.base.platform,
            surface: next_owner.surface,
            tty: next_owner.tty.as_deref(),
            host_session_id: next_owner.host_session_id.as_deref(),
            process_id: next_owner.process_id.as_deref(),
            process_instance: next_owner.process_instance.as_deref(),
            owner_epoch: Some(next_owner.epoch),
        };
        adopt_cold_background(store, &spec)
    } else {
        (BTreeMap::new(), Vec::new())
    };
    let bg_state = if preserve && !migrated {
        ex_preserved.expect("checked").background.clone()
    } else {
        BackgroundState {
            activities: cold_adopted,
            still_running: false,
        }
    };
    let open_via = if let Some(ex) = ex_preserved {
        if obs.base.via == EventVia::Hook && ex.execution.owner_via == EventVia::Watcher {
            EventVia::Hook
        } else {
            ex.execution.owner_via
        }
    } else {
        obs.base.via
    };
    let nav_revoked = if migrated {
        false
    } else if stale_revoked {
        true
    } else if obs.host_session_id.is_some() {
        false
    } else {
        existing.is_some_and(|e| e.location.nav_host_revoked)
    };
    let pres_host = resolve_presentation_host(
        &obs.base.policy,
        &obs.base.agent,
        obs.base.platform,
        &obs.base.task_id,
        next_owner.tty.as_deref(),
        next_owner.surface,
        if nav_revoked {
            None
        } else {
            next_owner.host_session_id.as_deref()
        },
        open_via,
        ex_preserved
            .filter(|e| e.location.project_id == target_pid)
            .and_then(|e| e.location.presentation_host.as_deref()),
    );
    let base_turn = if let Some(ex) = ex_preserved {
        ex.execution.current.clone()
    } else {
        Turn {
            idle: Some(IdleFact {
                ts: obs.base.nano_ts.clone(),
                seq: 1,
            }),
            next_seq: 1,
            ..Turn::default()
        }
    };
    let cand_key = session_key(&obs.base.agent, &obs.base.task_id, target_pid);
    let cand = Session {
        key: cand_key.clone(),
        agent: obs.base.agent.clone(),
        task_id: obs.base.task_id.clone(),
        platform: obs.base.platform,
        generation: existing
            .map(|e| e.generation.clone())
            .unwrap_or_else(|| store.gen_for(&format!("open:{key}"))),
        session_generation: ex_preserved
            .filter(|e| e.location.project_id == target_pid && e.location.presentation_host == pres_host)
            .map(|e| e.session_generation.clone())
            .unwrap_or_else(|| store.gen_for(&format!("opensg:{key}"))),
        location: SessionLocation {
            project_id: target_pid.to_owned(),
            project_name: target_name.to_owned(),
            cwd: target_cwd.to_owned(),
            authoritative: ex_preserved.is_some_and(|e| e.location.authoritative),
            sidebar_project_id: if let Some(ex) = ex_preserved {
                loc.sidebar_project_id
                    .clone()
                    .or_else(|| ex.location.sidebar_project_id.clone())
            } else {
                loc.sidebar_project_id.clone()
            },
            presentation_host: pres_host,
            nav_host_revoked: nav_revoked,
        },
        owner: next_owner.clone(),
        execution: ExecutionState {
            current: base_turn,
            pending: ex_preserved.map(|e| e.execution.pending.clone()).unwrap_or_default(),
            retired_turns: ex_preserved
                .map(|e| e.execution.retired_turns.clone())
                .unwrap_or_default(),
            overflowed_turns: ex_preserved
                .map(|e| e.execution.overflowed_turns.clone())
                .unwrap_or_default(),
            pending_overflow: ex_preserved.is_some_and(|e| e.execution.pending_overflow),
            boundary_ts: ord_boundary.or_else(|| ex_preserved.and_then(|e| e.execution.boundary_ts.clone())),
            sequence_fence: ord_fence.or_else(|| ex_preserved.and_then(|e| e.execution.sequence_fence.clone())),
            turn_op: ex_preserved.and_then(|e| e.execution.turn_op),
            owner_via: open_via,
        },
        background: bg_state,
        has_lifecycle_hook: obs.base.via == EventVia::Hook
            || ex_preserved.is_some_and(|e| e.has_lifecycle_hook),
        hook_workspace: if keep_proj
            && target_pid != obs.base.project_id
            && ex_preserved.is_some_and(|e| e.hook_workspace.is_some())
        {
            ex_preserved.expect("checked").hook_workspace.clone()
        } else {
            crate::location::next_hook_workspace(
                obs.base.via,
                &obs.base.project_id,
                obs.project_name.as_deref(),
                &obs.cwd,
                ex_preserved,
            )
        },
        explicit_project_name: if keep_proj && target_pid != obs.base.project_id {
            ex_preserved.and_then(|e| e.explicit_project_name.clone())
        } else {
            crate::location::next_explicit_project_name(
                &obs.base.project_id,
                obs.project_name.as_deref(),
                target_pid,
                ex_preserved.and_then(|e| e.explicit_project_name.as_deref()),
                ex_preserved.map(|e| e.location.project_id.as_str()),
            )
        },
        group_label: None,
        observed_at_ms: now_ms,
        changed_at_ms: ex_preserved.map_or(changed_at_ms.unwrap_or(now_ms), |e| e.changed_at_ms),
        representative_at_ms: ex_preserved
            .map_or(changed_at_ms.unwrap_or(now_ms), |e| e.representative_at_ms),
        representative_seq: ex_preserved.map_or(store.representative_seq + 1, |e| e.representative_seq),
        dormant_since_ms: None,
        watcher_lease: obs.base.policy.watcher_lease.map(str::to_owned),
        supports_background: obs.base.policy.supports_background(),
        hides_unbound_idle_non_terminal: obs.base.policy.hides_unbound_idle_non_terminal(),
        is_extension: obs.base.policy.is_extension(),
    };

    let filtered_bg: BTreeSet<crate::model::BgSessionKey>;
    let next_sig = if cleared_incomplete {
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
        derive_signal(&cand, Some(&ctx), now_ms)
    } else {
        store.derived_signal(&cand, now_ms)
    };

    let mut with_dorm = cand;
    with_dorm.dormant_since_ms = decide_turn_dormancy(
        open_via,
        next_owner.surface,
        next_owner.tty.as_deref(),
        &next_sig.status,
        false,
        false,
        ex_preserved.and_then(|e| e.dormant_since_ms),
        now_ms,
    );
    let unchanged = ex_preserved.is_some_and(|ex| {
        is_observable_session_unchanged(ex, &store.derived_signal(ex, now_ms), &with_dorm, &next_sig)
    });
    if !unchanged {
        with_dorm.generation = store.gen_for(&format!("open:{}", with_dorm.key));
    }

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
            tty: &next_tty,
            policy: &obs.base.policy,
            is_end: false,
            allow_unlinked: true,
            now_ms,
            nano_ts: &obs.base.nano_ts,
        },
    );

    let clear_pred_cold = if let Some(cp) = clear_pred
        && obs.base.policy.supports_background()
    {
        let owner_spec = BackgroundOwnerSpec {
            task_id: &cp.task_id,
            agent: &cp.agent,
            platform: cp.platform,
            surface: cp.owner.surface,
            tty: cp.owner.tty.as_deref(),
            host_session_id: cp.owner.host_session_id.as_deref(),
            process_id: cp.owner.process_id.as_deref(),
            process_instance: cp.owner.process_instance.as_deref(),
            owner_epoch: Some(cp.owner.epoch),
        };
        cold_background_keys_for_session(store, &cp.task_id, &cp.agent, cp.platform, Some(&owner_spec))
    } else {
        Vec::new()
    };

    let with_dorm_key = with_dorm.key.clone();
    let mut changes = StateChanges::default();
    changes.upsert_sessions.push(with_dorm);
    if existing_pres.is_some() && !obs.base.policy.is_extension() {
        changes.remove_presences.push(key);
    }
    changes.upsert_projects.push(ProjectEntry {
        project_id: target_pid.to_owned(),
        project_name: target_name.to_owned(),
        repo_path: (!target_cwd.is_empty()).then(|| target_cwd.to_owned()),
    });
    changes.clear_retired_interactions_for.push((
        obs.base.platform,
        obs.base.agent.clone(),
        obs.base.task_id.clone(),
    ));
    changes.remove_cold_background.extend(cold_remove_keys);
    changes.remove_cold_background.extend(clear_pred_cold);
    if cleared_incomplete {
        changes.remove_incomplete_bg_sessions.push(bg_session_id(
            &obs.base.task_id,
            &obs.base.agent,
            obs.base.platform,
        ));
    }
    if !preserve {
        changes.clear_reconcile_receipts.push(with_dorm_key.clone());
    }
    if let Some(cp) = clear_pred {
        if obs.base.policy.supports_background() {
            changes
                .remove_incomplete_bg_sessions
                .push(bg_session_id(&cp.task_id, &cp.agent, cp.platform));
        }
        changes.remove_sessions.push(cp.key.clone());
        changes.clear_reconcile_receipts.push(cp.key.clone());
        changes.retire_unbound.push(RetiredUnboundSession {
            agent: cp.agent.clone(),
            task_id: cp.task_id.clone(),
            platform: cp.platform,
            tty: cp.owner.tty.clone(),
            host_session_id: cp.owner.host_session_id.clone(),
            retired_at_ts: (!obs.base.nano_ts.is_empty()).then(|| obs.base.nano_ts.clone()),
            resumed_at_ts: None,
            observed_at_ms: now_ms,
        });
    }
    if obs.mode == Some(SessionStartMode::Resume) && !obs.base.nano_ts.is_empty() {
        changes.resume_unbound.push((
            obs.base.platform,
            obs.base.agent.clone(),
            obs.base.task_id.clone(),
            obs.base.nano_ts.clone(),
        ));
    }
    if let Some((ref parent_agent, origin)) = obs.delegation
        && !store.delegations.contains_key(&with_dorm_key)
    {
        changes.upsert_delegations.push(DelegationLink {
            child_key: with_dorm_key.clone(),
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
            next_sig.message,
            next_sig.status.clone(),
            !unchanged,
            false,
            Some(target_pid.to_owned()),
        ),
        lifecycle: Some(LifecycleHint {
            agent: obs.base.agent.clone(),
            task_id: obs.base.task_id.clone(),
            status: next_sig.status,
            is_presence: false,
            is_removal: false,
            delegated: obs.delegation.is_some() || store.delegations.contains_key(&with_dorm_key),
        }),
    }
}
