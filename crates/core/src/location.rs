use crate::background::is_background_incomplete;
use crate::hosts::is_unlinked_project_id;
use crate::ingress::resolve_presentation_host;
use crate::limits::MAX_PRESENTATION_BYTES;
use crate::model::{
    session_key, Decision, EventDecision, LifecycleHint, PresentationEntry,
    PresentationObservation, ProjectEntry, Session, SessionObservation, StateChanges,
    TurnObservation, WorkspaceMetadataObservation, WorkspaceObservation,
};
use crate::owner::{
    did_owner_migrate, has_owner_conflict, is_unbound_session_retired, next_execution_owner,
    plan_hook_binding_changes, resolve_hook_process_binding, BindingResolution, HookBindingInput,
    NextOwnerInput, OwnerCheck, PlanHookBindingInput,
};
use crate::signal::capacity_diagnostic_message;
use crate::store::CoreStore;
use crate::types::{
    is_completion_status, ClientSurface, ConversationPresentation, EventVia, PresentationOp,
    TurnOp, WorkspaceOp, CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR, CURRENT_TASK_CAPACITY_ERROR,
    STALE_WATCHER_RECONCILIATION_ERROR,
};

#[derive(Debug, Clone)]
pub struct ResolvedLocation {
    pub project_id: String,
    pub project_name: String,
    pub cwd: String,
    pub sidebar_project_id: Option<String>,
}

/// Extracts an explicit, non-inherited `project_name` supplied directly by an incoming event for
/// `target_pid` (never copying names from `store.projects`), preserving a prior explicit name only
/// while the entity stays on the same `target_pid`.
pub fn next_explicit_project_name(
    obs_project_id: &str,
    obs_project_name: Option<&str>,
    target_pid: &str,
    prev: Option<&str>,
    prev_pid: Option<&str>,
) -> Option<String> {
    if obs_project_id == target_pid
        && let Some(name) = obs_project_name
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != target_pid)
    {
        return Some(name.to_owned());
    }
    if prev_pid == Some(target_pid) {
        return prev.map(str::to_owned);
    }
    None
}

/// Computes the explicit non-unlinked workspace `(project_id, project_name, cwd)` provided
/// directly by a real Hook (`EventVia::Hook`). Never records Watcher/DB workspaces or unlinked
/// Hook project IDs, so DB-access revocation can deterministically restore the genuine Hook
/// workspace (or fall back to the host's unlinked project) without relying on `authoritative`.
pub fn next_hook_workspace(
    via: EventVia,
    project_id: &str,
    project_name: Option<&str>,
    cwd: &str,
    existing: Option<&Session>,
) -> Option<(String, String, String)> {
    let prev = existing.and_then(|e| e.hook_workspace.as_ref());
    if via != EventVia::Hook {
        return prev.cloned();
    }
    if is_unlinked_project_id(project_id)
        || crate::hosts::is_reserved_presence_project_id(project_id)
    {
        return prev.cloned();
    }
    let same_prev = prev.filter(|(pid, _, _)| pid == project_id);
    let resolved_name = project_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| same_prev.map(|(_, n, _)| n.clone()))
        .unwrap_or_else(|| project_id.to_owned());
    let resolved_cwd = if !cwd.is_empty() {
        cwd.to_owned()
    } else {
        same_prev.map(|(_, _, c)| c.clone()).unwrap_or_default()
    };
    Some((project_id.to_owned(), resolved_name, resolved_cwd))
}

pub enum LocationObs<'a> {
    Session(&'a SessionObservation),
    Turn(&'a TurnObservation),
}

pub fn resolve_incoming_location(
    store: &CoreStore,
    obs: LocationObs<'_>,
    existing: Option<&Session>,
) -> ResolvedLocation {
    let (base, project_name, cwd, sidebar, surface, tty, backfill, expected_gen, turn_op) = match obs {
        LocationObs::Session(s) => (
            &s.base,
            s.project_name.as_deref(),
            s.cwd.as_str(),
            s.sidebar_project_id.as_ref().and_then(|o| o.as_deref()),
            s.surface,
            s.tty.as_str(),
            s.backfill,
            s.expected_generation.as_deref(),
            None,
        ),
        LocationObs::Turn(t) => (
            &t.base,
            t.project_name.as_deref(),
            t.cwd.as_str(),
            t.sidebar_project_id.as_ref().and_then(|o| o.as_deref()),
            t.surface,
            t.tty.as_str(),
            t.backfill,
            t.expected_generation.as_deref(),
            Some(t.op),
        ),
    };

    if let Some(ex) = existing
        && surface != Some(ClientSurface::Unknown)
    {
        let is_desktop_existing =
            ex.owner.surface == Some(ClientSurface::Desktop) && ex.owner.tty.is_none();
        let preserve_auth = surface != Some(ClientSurface::Terminal)
            && tty.is_empty()
            && is_desktop_existing
            && base.policy.supports_authoritative_workspace()
            && ex.location.authoritative
            && (base.via == EventVia::Hook
                || (backfill && (expected_gen.is_none() || expected_gen == Some(ex.generation.as_str()))));
        let preserve_tool = base.via == EventVia::Hook
            && surface == Some(ClientSurface::Desktop)
            && tty.is_empty()
            && is_desktop_existing
            && matches!(turn_op, Some(TurnOp::Progress | TurnOp::Attention));
        if preserve_auth || preserve_tool {
            return ResolvedLocation {
                project_id: ex.location.project_id.clone(),
                project_name: store
                    .projects
                    .get(&ex.location.project_id)
                    .map(|p| p.project_name.clone())
                    .unwrap_or_else(|| ex.location.project_name.clone()),
                cwd: ex.location.cwd.clone(),
                sidebar_project_id: sidebar
                    .map(str::to_owned)
                    .or_else(|| ex.location.sidebar_project_id.clone()),
            };
        }
    }

    if let Some(unlinked) = base.policy.unlinked_project_id()
        && base.project_id == unlinked
        && cwd.trim().is_empty()
        && base.task_id != "unknown"
        && base.via == EventVia::Hook
    {
        let compatible = |s: &Session| {
            s.location.project_id != unlinked
                && s.platform == base.platform
                && match surface {
                    Some(ClientSurface::Desktop) => {
                        s.owner.surface != Some(ClientSurface::Terminal) && s.owner.tty.is_none()
                    }
                    Some(ClientSurface::Terminal) => {
                        s.owner.surface != Some(ClientSurface::Desktop)
                            && (tty.is_empty()
                                || s.owner.tty.is_none()
                                || s.owner.tty.as_deref() == Some(tty))
                    }
                    _ => tty.is_empty() || s.owner.tty.is_none() || s.owner.tty.as_deref() == Some(tty),
                }
        };
        let linked = existing.filter(|s| compatible(s)).or_else(|| {
            store
                .sessions
                .values()
                .filter(|s| s.task_id == base.task_id && s.agent == base.agent && compatible(s))
                .max_by_key(|s| s.observed_at_ms)
        });
        if let Some(l) = linked {
            return ResolvedLocation {
                project_id: l.location.project_id.clone(),
                project_name: store
                    .projects
                    .get(&l.location.project_id)
                    .map(|p| p.project_name.clone())
                    .unwrap_or_else(|| l.location.project_name.clone()),
                cwd: l.location.cwd.clone(),
                sidebar_project_id: sidebar
                    .map(str::to_owned)
                    .or_else(|| l.location.sidebar_project_id.clone()),
            };
        }
    }

    let keep_cwd = existing
        .filter(|ex| ex.location.project_id == base.project_id && !is_unlinked_project_id(&base.project_id))
        .map(|ex| ex.location.cwd.as_str())
        .unwrap_or("");
    let raw_name = project_name.filter(|s| !s.trim().is_empty());
    let resolved_name = raw_name
        .map(str::to_owned)
        .or_else(|| {
            store
                .projects
                .get(&base.project_id)
                .map(|p| p.project_name.clone())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| base.project_id.clone());
    ResolvedLocation {
        project_id: base.project_id.clone(),
        project_name: resolved_name,
        cwd: if !cwd.is_empty() { cwd.to_owned() } else { keep_cwd.to_owned() },
        sidebar_project_id: sidebar.map(str::to_owned),
    }
}

pub fn compute_nav_credentials(
    existing: Option<&Session>,
    surface: Option<ClientSurface>,
    incoming_host_id: Option<&str>,
    migrated: bool,
    strong_nav_event: bool,
) -> (Option<String>, bool) {
    if surface == Some(ClientSurface::Terminal) {
        return (None, false);
    }
    if strong_nav_event {
        let revoked = incoming_host_id.is_none()
            && existing.is_some_and(|e| e.owner.host_session_id.is_some())
            && !migrated;
        return (incoming_host_id.map(str::to_owned), revoked);
    }
    if existing.is_some_and(|e| e.location.nav_host_revoked) {
        return (None, true);
    }
    (
        existing
            .and_then(|e| e.owner.host_session_id.clone())
            .or_else(|| incoming_host_id.map(str::to_owned)),
        existing.is_some_and(|e| e.location.nav_host_revoked),
    )
}

pub fn reduce_presentation(
    store: &CoreStore,
    obs: &PresentationObservation,
    now_ms: i64,
) -> Decision {
    let key = session_key(&obs.base.agent, &obs.base.task_id, &obs.base.project_id);
    let Some(existing) = store.sessions.get(&key) else {
        return Decision::Reject {
            error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    };
    if existing.location.project_id != obs.base.project_id
        || existing.generation != obs.expected_generation
    {
        return Decision::Reject {
            error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    }
    let Some(host) = existing.location.presentation_host.as_deref() else {
        return Decision::Reject {
            error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    };
    if obs.host_session_id.as_deref().is_some_and(|h| h != host) {
        return Decision::Reject {
            error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    }
    let title_only = obs.base.policy.title_only_presentation();
    let raw = if obs.op == PresentationOp::Clear {
        None
    } else {
        obs.conversation.as_ref()
    };
    if let Some(r) = raw
        && (r.id != host
            || (title_only
                && (r.parent_id.is_some() || r.parent_title.is_some() || r.relation.is_some())))
    {
        return Decision::Reject {
            error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    }
    let next_value = raw.map(|r| ConversationPresentation {
        id: r.id.clone(),
        title: r.title.clone(),
        parent_id: if title_only { None } else { r.parent_id.clone() },
        parent_title: if title_only { None } else { r.parent_title.clone() },
        relation: if title_only { None } else { r.relation },
    });
    let old = store.presentations.get(&key).map(|e| &e.value);
    let changed = old != next_value.as_ref();
    if let Some(ref nv) = next_value {
        let mut bytes = serde_json::to_string(nv).map_or(0, |s| s.len());
        for (other, entry) in &store.presentations {
            if other != &key {
                bytes += serde_json::to_string(&entry.value).map_or(0, |s| s.len());
            }
        }
        if bytes > MAX_PRESENTATION_BYTES {
            return Decision::Reject {
                error: CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR.to_owned(),
                capacity_missed: false,
            };
        }
    }
    let sig = store.derived_signal(existing, now_ms);
    let project_name = store
        .projects
        .get(&existing.location.project_id)
        .map(|p| p.project_name.clone())
        .unwrap_or_else(|| existing.location.project_name.clone());
    let changes = StateChanges {
        set_presentation: Some((
            key,
            next_value.map(|value| PresentationEntry {
                session_generation: existing.session_generation.clone(),
                host: host.to_owned(),
                value,
            }),
        )),
        ..Default::default()
    };
    Decision::Apply {
        changes: Box::new(changes),
        outcome: EventDecision::ok(
            &obs.base.project_id,
            project_name,
            sig.message,
            sig.status,
            changed,
            false,
            Some(existing.location.project_id.clone()),
        ),
        lifecycle: None,
    }
}

/// Applies trusted local-metadata workspace assignment and/or host navigation metadata
/// (e.g. `sidebar_project_id`) for any host declaring the corresponding capability flags.
/// Preserves `hook_workspace` and `has_lifecycle_hook` so privacy revocation cleanly rolls back.
pub fn reduce_metadata_workspace(
    store: &CoreStore,
    obs: &WorkspaceMetadataObservation,
    now_ms: i64,
) -> Decision {
    let key = session_key(&obs.base.agent, &obs.base.task_id, &obs.base.project_id);
    let Some(existing) = store.sessions.get(&key) else {
        return Decision::Reject {
            error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    };
    if existing.location.project_id != obs.base.project_id
        || existing.generation != obs.expected_generation
        || existing.platform != obs.base.platform
        || existing.owner.surface != Some(ClientSurface::Desktop)
        || existing.owner.tty.is_some()
    {
        return Decision::Reject {
            error: STALE_WATCHER_RECONCILIATION_ERROR.to_owned(),
            capacity_missed: false,
        };
    }

    let (next_pid, next_name, next_cwd, next_auth) = match obs.target_workspace.as_ref() {
        Some((pid, name, cwd)) => (pid.as_str(), name.as_str(), cwd.as_str(), true),
        None => (
            existing.location.project_id.as_str(),
            existing.location.project_name.as_str(),
            existing.location.cwd.as_str(),
            existing.location.authoritative,
        ),
    };
    let project_changed = existing.location.project_id != next_pid;
    let next_sidebar = match obs.sidebar_project_id.as_ref() {
        Some(explicit) => explicit.clone(),
        None if project_changed => None,
        None => existing.location.sidebar_project_id.clone(),
    };
    let cwd_changed = existing.location.cwd != next_cwd;
    let name_changed = existing.location.project_name != next_name;
    let auth_changed = existing.location.authoritative != next_auth;
    let sidebar_changed = existing.location.sidebar_project_id != next_sidebar;
    let structural_change = project_changed || cwd_changed || name_changed;

    let sig = store.derived_signal(existing, now_ms);
    if !structural_change && !auth_changed && !sidebar_changed {
        let project_name = store
            .projects
            .get(&existing.location.project_id)
            .map(|p| p.project_name.clone())
            .unwrap_or_else(|| existing.location.project_name.clone());
        return Decision::Ignore {
            outcome: EventDecision::ok(
                &existing.location.project_id,
                project_name,
                sig.message,
                sig.status,
                false,
                false,
                Some(existing.location.project_id.clone()),
            ),
        };
    }

    let mut updated = existing.clone();
    updated.location.project_id = next_pid.to_owned();
    updated.location.project_name = next_name.to_owned();
    updated.location.cwd = next_cwd.to_owned();
    updated.location.authoritative = next_auth;
    updated.location.sidebar_project_id = next_sidebar;

    if structural_change {
        updated.generation = store.gen_for(&format!("wsmeta:{key}"));
        updated.changed_at_ms = now_ms;
        updated.representative_at_ms = now_ms;
        updated.representative_seq = store.representative_seq + 1;
    }
    if project_changed {
        updated.session_generation = store.gen_for(&format!("wsmetasg:{key}"));
        updated.explicit_project_name = if is_unlinked_project_id(next_pid) {
            None
        } else {
            Some(next_name.to_owned())
        };
    } else if name_changed && !is_unlinked_project_id(next_pid) {
        updated.explicit_project_name = Some(next_name.to_owned());
    }

    let mut changes = StateChanges::default();
    changes.upsert_sessions.push(updated);
    if obs.target_workspace.is_some() {
        changes.upsert_projects.push(ProjectEntry {
            project_id: next_pid.to_owned(),
            project_name: next_name.to_owned(),
            repo_path: (!next_cwd.is_empty()).then(|| next_cwd.to_owned()),
        });
    }
    if project_changed {
        changes.update_reconcile_project = Some((key, next_pid.to_owned()));
    }

    Decision::Apply {
        changes: Box::new(changes),
        outcome: EventDecision::ok(
            next_pid,
            next_name,
            sig.message,
            sig.status,
            structural_change,
            false,
            Some(next_pid.to_owned()),
        ),
        lifecycle: None,
    }
}

pub fn reduce_hook_workspace(
    store: &CoreStore,
    obs: &WorkspaceObservation,
    now_ms: i64,
) -> Decision {
    let target_pid = if obs.op == WorkspaceOp::Unlink {
        obs.base
            .policy
            .unlinked_project_id()
            .unwrap_or(&obs.base.project_id)
    } else {
        obs.target_project_id
            .as_deref()
            .unwrap_or(&obs.base.project_id)
    };
    let target_cwd = if obs.op == WorkspaceOp::Unlink {
        ""
    } else {
        obs.cwd.as_str()
    };
    let target_name = obs
        .project_name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| {
            store
                .projects
                .get(target_pid)
                .map(|p| p.project_name.clone())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| target_pid.to_owned());
    let key = session_key(&obs.base.agent, &obs.base.task_id, target_pid);
    let Some(existing) = store.sessions.get(&key) else {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                target_pid,
                target_name,
                "Workspace event requires existing session",
                "idle",
                false,
                false,
                Some(target_pid.to_owned()),
            ),
        };
    };
    let sig = store.derived_signal(existing, now_ms);
    let existing_name = store
        .projects
        .get(&existing.location.project_id)
        .map(|p| p.project_name.clone())
        .unwrap_or_else(|| existing.location.project_name.clone());
    let ignore_live = |msg: &str| Decision::Ignore {
        outcome: EventDecision::ok(
            &existing.location.project_id,
            &existing_name,
            msg,
            &sig.status,
            false,
            false,
            Some(existing.location.project_id.clone()),
        ),
    };

    if is_unbound_session_retired(
        store,
        obs.base.platform,
        &obs.base.agent,
        &obs.base.task_id,
        &obs.base.nano_ts,
        false,
    ) {
        return ignore_live("Stale session workspace event ignored");
    }
    let binding = resolve_hook_process_binding(
        store,
        HookBindingInput::from_workspace(obs, target_pid, target_cwd, Some(existing), now_ms),
    );
    match &binding {
        BindingResolution::CapacityError { .. } => {
            return Decision::Reject {
                error: CURRENT_TASK_CAPACITY_ERROR.to_owned(),
                capacity_missed: false,
            };
        }
        BindingResolution::SwitchLimit { binding: b, .. } => {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    target_pid,
                    target_name,
                    "Stale session workspace event ignored",
                    "idle",
                    false,
                    false,
                    Some(b.project_id.clone()),
                ),
            };
        }
        BindingResolution::Conflict { owner_project_id } => {
            return Decision::Ignore {
                outcome: EventDecision::ok(
                    target_pid,
                    target_name,
                    "Stale session workspace event ignored",
                    "idle",
                    false,
                    false,
                    owner_project_id.clone(),
                ),
            };
        }
        _ => {}
    }

    if has_owner_conflict(
        existing,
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
    ) {
        return ignore_live(&sig.message);
    }
    if existing.location.authoritative
        && existing.owner.surface == Some(ClientSurface::Desktop)
        && existing.owner.tty.is_none()
        && obs.base.policy.supports_authoritative_workspace()
    {
        return ignore_live(&sig.message);
    }
    let surface_changed = existing.owner.tty.is_some() == obs.tty.is_empty()
        || (obs.surface.is_some() && existing.owner.surface.is_some() && obs.surface != existing.owner.surface);
    if surface_changed
        && (is_completion_status(&sig.status) || obs.base.policy.desktop_read_receipt_via_watcher())
    {
        return ignore_live(&sig.message);
    }
    if obs.base.policy.supports_background()
        && is_background_incomplete(store, &obs.base.task_id, &obs.base.agent, obs.base.platform)
    {
        return Decision::Ignore {
            outcome: EventDecision::ok(
                target_pid,
                target_name,
                capacity_diagnostic_message(&obs.base.agent, "autonomous_capacity", &store.tool_info),
                "error",
                false,
                false,
                Some(existing.location.project_id.clone()),
            ),
        };
    }

    let next_surface = if obs.surface == Some(ClientSurface::Unknown)
        && existing.owner.surface.is_some_and(|s| s != ClientSurface::Unknown)
    {
        existing.owner.surface
    } else {
        obs.surface.or(existing.owner.surface)
    };
    let (bound_pid, bound_disp) = match &binding {
        BindingResolution::Bound {
            process_id,
            displayed_process_id,
            ..
        } => (Some(process_id.as_str()), displayed_process_id.as_deref()),
        _ => (None, None),
    };
    let migrated = did_owner_migrate(
        Some(existing),
        next_surface,
        &obs.tty,
        obs.host_session_id.as_deref(),
        bound_pid.or(obs.process_id.as_deref()),
        obs.process_instance.as_deref(),
    );
    let next_owner = next_execution_owner(
        Some(existing),
        migrated,
        NextOwnerInput {
            surface: next_surface,
            tty: &obs.tty,
            host_session_id: obs.host_session_id.as_deref(),
            process_id: bound_pid,
            displayed_process_id: bound_disp,
            process_instance: obs.process_instance.as_deref(),
            nano_ts: &obs.base.nano_ts,
            replaces_surface: false,
            replace_displayed_process_id: bound_pid.is_some(),
        },
    );
    let next_pres_host = resolve_presentation_host(
        &obs.base.policy,
        &obs.base.agent,
        obs.base.platform,
        &obs.base.task_id,
        next_owner.tty.as_deref(),
        next_owner.surface,
        if existing.location.nav_host_revoked {
            None
        } else {
            next_owner.host_session_id.as_deref().or(obs.host_session_id.as_deref())
        },
        EventVia::Hook,
        (existing.location.project_id == target_pid)
            .then_some(existing.location.presentation_host.as_deref())
            .flatten(),
    );
    let project_changed = existing.location.project_id != target_pid;
    let changed = project_changed
        || migrated
        || existing.location.cwd != target_cwd
        || existing.owner.surface != next_owner.surface
        || existing.owner.tty != next_owner.tty
        || existing.owner.host_session_id != next_owner.host_session_id
        || existing.owner.displayed_process_id != next_owner.displayed_process_id
        || existing.execution.owner_via != EventVia::Hook;

    let mut updated = existing.clone();
    if changed {
        updated.generation = store.gen_for(&format!("wshook:{key}"));
        updated.changed_at_ms = now_ms;
        updated.representative_at_ms = now_ms;
        updated.representative_seq = store.representative_seq + 1;
    }
    if project_changed || existing.location.presentation_host != next_pres_host {
        updated.session_generation = store.gen_for(&format!("wshooksg:{key}"));
    }
    updated.location.project_id = target_pid.to_owned();
    updated.location.project_name = target_name.clone();
    updated.location.cwd = target_cwd.to_owned();
    updated.location.presentation_host = next_pres_host;
    if project_changed {
        updated.location.sidebar_project_id = None;
    }
    updated.owner = next_owner;
    updated.execution.owner_via = EventVia::Hook;
    if updated.execution.turn_op.is_none() {
        updated.execution.turn_op = Some(TurnOp::Progress);
    }
    updated.has_lifecycle_hook = true;
    updated.hook_workspace = if obs.op == WorkspaceOp::Unlink
        || is_unlinked_project_id(target_pid)
        || crate::hosts::is_reserved_presence_project_id(target_pid)
    {
        None
    } else {
        // Record ONLY explicit Hook-supplied workspace fields (never copy DB-populated
        // `store.projects` names back into `hook_workspace`).
        next_hook_workspace(
            EventVia::Hook,
            target_pid,
            obs.project_name.as_deref(),
            target_cwd,
            Some(existing),
        )
    };
    updated.explicit_project_name = if obs.op == WorkspaceOp::Unlink
        || is_unlinked_project_id(target_pid)
        || crate::hosts::is_reserved_presence_project_id(target_pid)
    {
        None
    } else {
        next_explicit_project_name(
            target_pid,
            obs.project_name.as_deref(),
            target_pid,
            existing.explicit_project_name.as_deref(),
            Some(existing.location.project_id.as_str()),
        )
    };
    updated.observed_at_ms = now_ms;

    let bind_changes = plan_hook_binding_changes(
        store,
        &binding,
        PlanHookBindingInput {
            agent: &obs.base.agent,
            task_id: &obs.base.task_id,
            project_id: target_pid,
            project_name: &target_name,
            cwd: target_cwd,
            platform: obs.base.platform,
            tty: &obs.tty,
            policy: &obs.base.policy,
            is_end: false,
            allow_unlinked: true,
            now_ms,
            nano_ts: &obs.base.nano_ts,
        },
    );
    let mut changes = StateChanges::default();
    changes.upsert_sessions.push(updated);
    changes.upsert_projects.push(ProjectEntry {
        project_id: target_pid.to_owned(),
        project_name: target_name.clone(),
        repo_path: (!target_cwd.is_empty()).then(|| target_cwd.to_owned()),
    });
    if project_changed {
        changes.update_reconcile_project = Some((key.clone(), target_pid.to_owned()));
    }
    let merged = changes.merge(bind_changes);
    Decision::Apply {
        changes: Box::new(merged),
        outcome: EventDecision::ok(
            target_pid,
            target_name,
            sig.message,
            sig.status.clone(),
            changed,
            false,
            None,
        ),
        lifecycle: Some(LifecycleHint {
            agent: obs.base.agent.clone(),
            task_id: obs.base.task_id.clone(),
            status: sig.status,
            is_presence: false,
            is_removal: false,
            delegated: store.delegations.contains_key(&key),
        }),
    }
}
