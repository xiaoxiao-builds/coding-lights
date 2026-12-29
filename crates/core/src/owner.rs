use crate::background::{cold_background_keys_for_session, BackgroundOwnerSpec};
use crate::ingress::resolve_presentation_host;
use crate::limits::{
    accepts_process_binding_key, MAX_PROCESS_BINDINGS, MAX_RETIRED_EXECUTION_TAGS,
    MAX_RETIRED_OWNERS_PER_PROCESS,
};
use crate::model::{
    bg_session_id, session_key, ExecutionOwner, HostPolicyFacts, Presence, ProcessBinding,
    ProjectEntry, ReplyOrigin, RequestState, RetiredProcessOwner, Session, SessionObservation,
    StateChanges, TurnObservation, UnboundRetiredKey, WorkspaceObservation,
};
use crate::signal::{is_background_capacity_exceeded, migrated_unread_reply};
use crate::store::CoreStore;
use crate::types::{
    ClientSurface, EventPlatform, EventVia, SessionOp, SessionStartMode, TurnOp,
    CURRENT_TASK_CAPACITY_ERROR,
};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone)]
pub enum BindingResolution {
    Unbound {
        release_process_id: Option<String>,
    },
    Bound {
        provisional: bool,
        process_id: String,
        displayed_process_id: Option<String>,
    },
    Conflict {
        owner_project_id: Option<String>,
    },
    CapacityError {
        error: &'static str,
    },
    SwitchLimit {
        process_id: String,
        binding: ProcessBinding,
    },
}

pub fn execution_tags(
    host_session_id: Option<&str>,
    tty: Option<&str>,
    process_id: Option<&str>,
    process_instance: Option<&str>,
) -> Vec<String> {
    let mut tags = Vec::new();
    if let Some(h) = host_session_id.filter(|s| !s.is_empty()) {
        tags.push(format!("host:{h}"));
    }
    if let Some(t) = tty.filter(|s| !s.is_empty()) {
        tags.push(format!("tty:{t}"));
    }
    if let Some(p) = process_id.filter(|s| !s.is_empty()) {
        tags.push(format!("pid:{p}"));
    }
    if let Some(pi) = process_instance.filter(|s| !s.is_empty()) {
        tags.push(format!("proc:{pi}"));
    }
    tags
}

pub fn is_retired_tag(
    owner: &ExecutionOwner,
    tty: Option<&str>,
    host_session_id: Option<&str>,
    process_id: Option<&str>,
    process_instance: Option<&str>,
) -> bool {
    if owner.retired_tags.is_empty() {
        return false;
    }
    let has = |prefix: &str, val: Option<&str>| {
        val.filter(|s| !s.is_empty())
            .is_some_and(|v| owner.retired_tags.iter().any(|t| t.strip_prefix(prefix) == Some(v)))
    };
    has("host:", host_session_id)
        || has("tty:", tty)
        || has("pid:", process_id)
        || has("proc:", process_instance)
}

pub fn unbound_retired_key(
    platform: EventPlatform,
    agent: &str,
    task_id: &str,
) -> UnboundRetiredKey {
    UnboundRetiredKey {
        platform,
        agent: agent.to_owned(),
        task_id: task_id.to_owned(),
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct OwnerCheck<'a> {
    pub platform: Option<EventPlatform>,
    pub surface: Option<ClientSurface>,
    pub tty: &'a str,
    pub host_session_id: Option<&'a str>,
    pub process_id: Option<&'a str>,
    pub process_instance: Option<&'a str>,
    pub check_surface: bool,
    pub reject_unknown_against_known: bool,
    pub reject_missing_against_known: bool,
}

pub fn has_direct_conflict(session: &Session, x: OwnerCheck<'_>) -> bool {
    let o = &session.owner;
    if x.platform.is_some_and(|p| session.platform != p)
        || x.host_session_id
            .is_some_and(|h| o.host_session_id.as_deref().is_some_and(|oh| oh != h))
        || (!x.tty.is_empty() && o.tty.as_deref().is_some_and(|ot| ot != x.tty))
        || x.process_id
            .is_some_and(|p| o.process_id.as_deref().is_some_and(|op| op != p))
        || x.process_instance
            .is_some_and(|pi| o.process_instance.as_deref().is_some_and(|opi| opi != pi))
    {
        return true;
    }
    if !x.check_surface {
        return false;
    }
    if (!x.tty.is_empty() && o.surface == Some(ClientSurface::Desktop))
        || (x.host_session_id.is_some() && o.surface == Some(ClientSurface::Terminal))
    {
        return true;
    }
    if let (Some(a), Some(b)) = (x.surface, o.surface)
        && a != ClientSurface::Unknown
        && b != ClientSurface::Unknown
        && a != b
    {
        return true;
    }
    if x.reject_unknown_against_known
        && x.surface == Some(ClientSurface::Unknown)
        && o.surface.is_some_and(|s| s != ClientSurface::Unknown)
    {
        return true;
    }
    x.reject_missing_against_known
        && x.surface.is_none()
        && x.tty.is_empty()
        && x.host_session_id.is_none()
        && (o.tty.is_some()
            || o.host_session_id.is_some()
            || o.surface.is_some_and(|s| s != ClientSurface::Unknown))
}

pub fn has_owner_conflict(session: &Session, x: OwnerCheck<'_>) -> bool {
    has_direct_conflict(session, x)
        || is_retired_tag(
            &session.owner,
            (!x.tty.is_empty()).then_some(x.tty),
            x.host_session_id,
            x.process_id,
            x.process_instance,
        )
}

pub fn did_owner_migrate(
    prev: Option<&Session>,
    surface: Option<ClientSurface>,
    tty: &str,
    host_session_id: Option<&str>,
    process_id: Option<&str>,
    process_instance: Option<&str>,
) -> bool {
    let Some(prev) = prev else {
        return false;
    };
    let o = &prev.owner;
    has_direct_conflict(
        prev,
        OwnerCheck {
            platform: None,
            surface,
            tty,
            host_session_id,
            process_id,
            process_instance,
            check_surface: true,
            reject_unknown_against_known: false,
            reject_missing_against_known: false,
        },
    ) || (o.tty.is_some() && surface == Some(ClientSurface::Desktop))
        || (o.host_session_id.is_some() && surface == Some(ClientSurface::Terminal))
        || (o.surface == Some(ClientSurface::Desktop)
            && o.host_session_id.is_none()
            && surface == Some(ClientSurface::Desktop)
            && host_session_id.is_some())
        || (o.surface.is_none_or(|s| s == ClientSurface::Unknown)
            && surface.is_some_and(|s| s != ClientSurface::Unknown))
}

#[allow(clippy::too_many_arguments)]
pub fn retired_identity_cannot_reclaim(
    prev: Option<&Session>,
    is_explicit_resume_open: bool,
    tty: &str,
    host_session_id: Option<&str>,
    process_id: Option<&str>,
    process_instance: Option<&str>,
    nano_ts: &str,
) -> bool {
    let Some(prev) = prev else {
        return false;
    };
    let o = &prev.owner;
    let tty_opt = (!tty.is_empty()).then_some(tty);
    let explicit = is_retired_tag(o, tty_opt, host_session_id, process_id, process_instance);
    let foreign_ov = o.retired_overflow
        && (host_session_id.is_some_and(|h| o.host_session_id.as_deref() != Some(h))
            || tty_opt.is_some_and(|t| o.tty.as_deref() != Some(t))
            || process_id.is_some_and(|p| o.process_id.as_deref() != Some(p))
            || process_instance.is_some_and(|pi| o.process_instance.as_deref() != Some(pi)));
    if !explicit && !foreign_ov {
        return false;
    }
    if (explicit
        && host_session_id.is_some_and(|h| o.retired_tags.iter().any(|t| t == &format!("host:{h}"))))
        || (foreign_ov && host_session_id.is_some() && !is_explicit_resume_open)
    {
        return true;
    }
    let latest = match (o.migrated_at_ts.as_deref(), prev.execution.current.latest_ts.as_deref()) {
        (Some(a), Some(b)) => Some(if b > a { b } else { a }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    !is_explicit_resume_open || nano_ts.is_empty() || latest.is_none_or(|l| nano_ts <= l)
}

pub struct NextOwnerInput<'a> {
    pub surface: Option<ClientSurface>,
    pub tty: &'a str,
    pub host_session_id: Option<&'a str>,
    pub process_id: Option<&'a str>,
    pub displayed_process_id: Option<&'a str>,
    pub process_instance: Option<&'a str>,
    pub nano_ts: &'a str,
    pub replaces_surface: bool,
    pub replace_displayed_process_id: bool,
}

pub fn next_execution_owner(
    prev_session: Option<&Session>,
    migrated: bool,
    next: NextOwnerInput<'_>,
) -> ExecutionOwner {
    let prev = prev_session.map(|s| &s.owner);
    let unread = prev_session
        .and_then(|s| s.execution.current.reply.as_ref())
        .filter(|r| r.viewed_at_ms.is_none());
    let tty_opt = (!next.tty.is_empty()).then(|| next.tty.to_owned());
    let mut retired_tags = prev.map(|p| p.retired_tags.clone()).unwrap_or_default();
    let mut retired_overflow = prev.is_some_and(|p| p.retired_overflow);

    if migrated
        && let Some(prev) = prev
    {
        let incoming: BTreeSet<String> = execution_tags(
            next.host_session_id,
            tty_opt.as_deref(),
            next.process_id,
            next.process_instance,
        )
        .into_iter()
        .collect();
        let mut merged: Vec<String> = retired_tags
            .into_iter()
            .filter(|t| !incoming.contains(t))
            .collect();
        for t in execution_tags(
            prev.host_session_id.as_deref(),
            prev.tty.as_deref(),
            prev.process_id.as_deref(),
            prev.process_instance.as_deref(),
        ) {
            if !incoming.contains(&t) && !merged.contains(&t) {
                merged.push(t);
            }
        }
        if merged.len() > MAX_RETIRED_EXECUTION_TAGS {
            retired_overflow = true;
            let start = merged.len() - MAX_RETIRED_EXECUTION_TAGS;
            merged = merged.split_off(start);
        }
        retired_tags = merged;
        let desk = next.surface == Some(ClientSurface::Desktop);
        let from_orig = unread.is_some_and(|u| prev.epoch == u.origin.owner_epoch);
        let origin_process_id = unread.and_then(|u| {
            if from_orig {
                prev.process_id.clone().or_else(|| u.origin.process_id.clone())
            } else {
                prev.origin_process_id.clone().or_else(|| u.origin.process_id.clone())
            }
        });
        let origin_process_instance = unread.and_then(|u| {
            if from_orig {
                prev.process_instance
                    .clone()
                    .or_else(|| u.origin.process_instance.clone())
            } else {
                prev.origin_process_instance
                    .clone()
                    .or_else(|| u.origin.process_instance.clone())
            }
        });
        let migrated_at_ts = match (prev.migrated_at_ts.as_deref(), (!next.nano_ts.is_empty()).then_some(next.nano_ts)) {
            (Some(a), Some(b)) => Some(if b > a { b } else { a }.to_owned()),
            (None, Some(b)) => Some(b.to_owned()),
            (Some(a), None) => Some(a.to_owned()),
            (None, None) => None,
        };
        return ExecutionOwner {
            epoch: prev.epoch + 1,
            surface: next.surface,
            tty: if desk { None } else { tty_opt },
            host_session_id: if next.surface == Some(ClientSurface::Terminal) {
                None
            } else {
                next.host_session_id.map(str::to_owned)
            },
            process_id: if desk { None } else { next.process_id.map(str::to_owned) },
            displayed_process_id: if desk {
                None
            } else {
                next.displayed_process_id.map(str::to_owned)
            },
            process_instance: if desk {
                None
            } else {
                next.process_instance.map(str::to_owned)
            },
            origin_process_id,
            origin_process_instance,
            migrated_at_ts,
            retired_tags,
            retired_overflow,
        };
    }

    let surface = if next.replaces_surface
        || next.surface.is_some_and(|s| s != ClientSurface::Unknown)
    {
        next.surface
    } else {
        prev.and_then(|p| p.surface).or(next.surface)
    };
    let desk = surface == Some(ClientSurface::Desktop);
    ExecutionOwner {
        epoch: prev.map_or(1, |p| p.epoch),
        surface,
        tty: if desk {
            None
        } else if next.replaces_surface {
            tty_opt
        } else {
            tty_opt.or_else(|| prev.and_then(|p| p.tty.clone()))
        },
        host_session_id: if surface == Some(ClientSurface::Terminal) {
            None
        } else {
            next.host_session_id
                .map(str::to_owned)
                .or_else(|| prev.and_then(|p| p.host_session_id.clone()))
        },
        process_id: if desk {
            None
        } else {
            next.process_id
                .map(str::to_owned)
                .or_else(|| prev.and_then(|p| p.process_id.clone()))
        },
        displayed_process_id: if desk {
            None
        } else if next.replace_displayed_process_id {
            next.displayed_process_id.map(str::to_owned)
        } else {
            next.displayed_process_id
                .map(str::to_owned)
                .or_else(|| prev.and_then(|p| p.displayed_process_id.clone()))
        },
        process_instance: if desk {
            None
        } else {
            next.process_instance
                .map(str::to_owned)
                .or_else(|| prev.and_then(|p| p.process_instance.clone()))
        },
        origin_process_id: if unread.is_some() {
            prev.and_then(|p| p.origin_process_id.clone())
        } else {
            None
        },
        origin_process_instance: if unread.is_some() {
            prev.and_then(|p| p.origin_process_instance.clone())
        } else {
            None
        },
        migrated_at_ts: prev.and_then(|p| p.migrated_at_ts.clone()),
        retired_tags,
        retired_overflow,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn matches_live_session_target(
    session: Option<&Session>,
    store: &CoreStore,
    project_id: Option<&str>,
    platform: EventPlatform,
    surface: Option<ClientSurface>,
    tty: &str,
    host_session_id: Option<&str>,
    process_id: Option<&str>,
    process_instance: Option<&str>,
    check_surface: bool,
    allow_dormant: bool,
    reject_unknown_against_known: bool,
    now_ms: i64,
) -> bool {
    let Some(s) = session else {
        return false;
    };
    if s.platform != platform {
        return false;
    }
    if let Some(pid) = project_id
        && s.location.project_id != pid
        && !crate::hosts::is_unlinked_project_id(&s.location.project_id)
    {
        return false;
    }
    if has_owner_conflict(
        s,
        OwnerCheck {
            platform: Some(platform),
            surface,
            tty,
            host_session_id,
            process_id,
            process_instance,
            check_surface,
            reject_unknown_against_known,
            reject_missing_against_known: false,
        },
    ) {
        return false;
    }
    allow_dormant
        || s.dormant_since_ms.is_none()
        || store.derived_signal(s, now_ms).status != "idle"
}

fn owned_by_other(store: &CoreStore, pid: &str, task_id: &str, existing: Option<&Session>) -> bool {
    existing.is_some_and(|s| s.owner.process_id.as_deref().is_some_and(|p| p != pid))
        || store
            .bindings
            .iter()
            .any(|(k, b)| k != pid && b.session_task_id == task_id)
}

fn rejects_owner(store: &CoreStore, pid: &str, task_id: &str) -> bool {
    let r = store.retired_owners.get(pid).map(Vec::as_slice).unwrap_or(&[]);
    r.iter().any(|row| row.session_task_id == task_id)
        || (r.len() >= MAX_RETIRED_OWNERS_PER_PROCESS
            && store
                .bindings
                .get(pid)
                .is_none_or(|b| b.session_task_id != task_id))
}

fn switch_limit(store: &CoreStore, pid: &str, task_id: &str) -> bool {
    let r = store.retired_owners.get(pid).map(Vec::as_slice).unwrap_or(&[]);
    r.len() >= MAX_RETIRED_OWNERS_PER_PROCESS && !r.iter().any(|row| row.session_task_id == task_id)
}

fn retired_rejects_unlinked(
    store: &CoreStore,
    task_id: &str,
    platform: EventPlatform,
    tty: &str,
    surface: Option<ClientSurface>,
) -> bool {
    let rows: Vec<&RetiredProcessOwner> = store
        .retired_owners
        .values()
        .flat_map(|v| v.iter())
        .filter(|row| row.session_task_id == task_id)
        .collect();
    !rows.is_empty()
        && (tty.is_empty()
            || surface != Some(ClientSurface::Terminal)
            || rows.iter().any(|row| row.platform == platform && row.tty == tty))
}

fn matches_restored_desktop_owner(
    existing: Option<&Session>,
    surface: Option<ClientSurface>,
    host_session_id: Option<&str>,
) -> bool {
    existing.is_some_and(|s| {
        s.owner.surface == Some(ClientSurface::Desktop)
            && s.owner.tty.is_none()
            && surface == Some(ClientSurface::Desktop)
            && (s.owner.host_session_id.is_none() || host_session_id == s.owner.host_session_id.as_deref())
    })
}

pub fn is_provisional_unlinked(
    store: &CoreStore,
    b: &ProcessBinding,
    unlinked_id: Option<&str>,
    platform: EventPlatform,
    tty: &str,
    now_ms: i64,
) -> bool {
    let Some(unlinked) = unlinked_id else {
        return false;
    };
    if b.project_id != unlinked
        || !store
            .retired_owners
            .get(&b.process_id)
            .is_none_or(Vec::is_empty)
        || !b.cwd.is_empty()
        || b.platform != platform
        || b.tty != tty
    {
        return false;
    }
    let Some(s) = store.sessions.get(&b.session_key) else {
        return false;
    };
    if s.location.project_id != unlinked
        || s.execution.owner_via != EventVia::Hook
        || s.platform != platform
        || s.owner.surface != Some(ClientSurface::Terminal)
        || s.owner.process_id.as_deref() != Some(b.process_id.as_str())
        || s.owner.tty.as_deref() != Some(tty)
        || !s.location.cwd.is_empty()
    {
        return false;
    }
    let sig = store.derived_signal(s, now_ms);
    sig.status == "idle"
        && sig.color == crate::types::SignalColor::Green
        && !is_background_capacity_exceeded(
            s,
            &store.incomplete_bg_sessions,
            store.bg_evidence_capacity_reached,
        )
        && s.background.activities.is_empty()
}

pub fn provisional_binding_for_watcher(
    store: &CoreStore,
    obs: &SessionObservation,
    now_ms: i64,
) -> Option<ProcessBinding> {
    let unlinked = obs.base.policy.unlinked_project_id()?;
    if !obs.base.policy.supports_process_binding()
        || obs.base.platform != EventPlatform::Macos
        || !obs.base.policy.is_process_presence_task
        || obs.base.project_id != unlinked
        || !obs.cwd.trim().is_empty()
        || obs.tty.is_empty()
    {
        return None;
    }
    let cands: Vec<&Session> = store
        .sessions
        .values()
        .filter(|s| {
            s.agent == obs.base.agent
                && s.execution.owner_via == EventVia::Hook
                && s.platform == obs.base.platform
                && s.owner.tty.as_deref() == Some(obs.tty.as_str())
                && s.owner.surface == Some(ClientSurface::Terminal)
                && s.location.project_id != unlinked
                && !s.location.cwd.is_empty()
                && s.owner.process_id.is_none()
        })
        .collect();
    if cands.len() != 1 {
        return None;
    }
    let s = cands[0];
    if owned_by_other(store, &obs.base.task_id, &s.task_id, None)
        || rejects_owner(store, &obs.base.task_id, &s.task_id)
    {
        return None;
    }
    Some(ProcessBinding {
        process_id: obs.base.task_id.clone(),
        agent: obs.base.agent.clone(),
        session_key: s.key.clone(),
        session_task_id: s.task_id.clone(),
        project_id: s.location.project_id.clone(),
        project_name: s.location.project_name.clone(),
        cwd: s.location.cwd.clone(),
        tty: obs.tty.clone(),
        platform: obs.base.platform,
        observed_at_ms: now_ms,
        switch_capacity_reached: false,
    })
}

pub fn resolve_watcher_process_workspace(
    store: &CoreStore,
    obs: &SessionObservation,
    now_ms: i64,
) -> Option<(String, String, String)> {
    if !obs.base.policy.supports_process_binding()
        || obs.base.platform != EventPlatform::Macos
        || !obs.base.policy.is_process_presence_task
    {
        return None;
    }
    let exact = store.bindings.get(&obs.base.task_id);
    let prov = if exact.is_none() {
        provisional_binding_for_watcher(store, obs, now_ms)
    } else {
        None
    };
    let b = exact.or(prov.as_ref())?;
    let allow = exact.is_some()
        || (obs.base.policy.unlinked_project_id() == Some(obs.base.project_id.as_str())
            && obs.cwd.trim().is_empty());
    if !obs.tty.is_empty() && b.tty == obs.tty && b.platform == obs.base.platform && allow {
        Some((b.project_id.clone(), b.project_name.clone(), b.cwd.clone()))
    } else {
        None
    }
}

pub fn background_process_conflict(
    store: &CoreStore,
    obs: &TurnObservation,
    project_id: &str,
    existing: Option<&Session>,
) -> Option<Option<String>> {
    if !obs.base.policy.supports_process_binding()
        || obs.base.platform != EventPlatform::Macos
        || obs.base.via != EventVia::Hook
    {
        return None;
    }
    if let Some(pid) = obs.process_id.as_deref() {
        let b = store.bindings.get(pid);
        if owned_by_other(store, pid, &obs.base.task_id, existing)
            || rejects_owner(store, pid, &obs.base.task_id)
        {
            return Some(
                existing
                    .map(|s| s.location.project_id.clone())
                    .or_else(|| b.map(|x| x.project_id.clone())),
            );
        }
        if let Some(b) = b
            && (b.session_task_id != obs.base.task_id
                || b.project_id != project_id
                || b.switch_capacity_reached
                || b.platform != obs.base.platform
                || b.tty != obs.tty)
        {
            return Some(Some(b.project_id.clone()));
        }
        return None;
    }
    let owners: Vec<&ProcessBinding> = store
        .bindings
        .values()
        .filter(|b| b.session_task_id == obs.base.task_id)
        .collect();
    if owners.len() > 1 {
        return Some(None);
    }
    if owners.len() == 1 {
        let o = owners[0];
        if o.switch_capacity_reached
            || o.platform != obs.base.platform
            || o.project_id != project_id
            || obs.surface == Some(ClientSurface::Desktop)
            || ((obs.surface == Some(ClientSurface::Terminal) || !obs.tty.is_empty()) && o.tty != obs.tty)
        {
            return Some(Some(o.project_id.clone()));
        }
        return None;
    }
    if let Some(ex) = existing
        && ex.owner.process_id.is_some()
        && ex.owner.surface == Some(ClientSurface::Terminal)
        && let Some(et) = ex.owner.tty.as_deref()
        && (ex.platform != obs.base.platform
            || ex.location.project_id != project_id
            || obs.surface == Some(ClientSurface::Desktop)
            || ((obs.surface == Some(ClientSurface::Terminal) || !obs.tty.is_empty()) && et != obs.tty))
    {
        return Some(Some(ex.location.project_id.clone()));
    }
    if !matches_restored_desktop_owner(existing, obs.surface, obs.host_session_id.as_deref())
        && retired_rejects_unlinked(store, &obs.base.task_id, obs.base.platform, &obs.tty, obs.surface)
    {
        return Some(None);
    }
    None
}

pub struct HookBindingInput<'a> {
    pub kind_is_workspace: bool,
    pub is_end: bool,
    pub is_open: bool,
    pub mode: Option<SessionStartMode>,
    pub turn_op: Option<TurnOp>,
    pub policy: &'a HostPolicyFacts,
    pub agent: &'a str,
    pub task_id: &'a str,
    pub platform: EventPlatform,
    pub via: EventVia,
    pub surface: Option<ClientSurface>,
    pub tty: &'a str,
    pub host_session_id: Option<&'a str>,
    pub process_id: Option<&'a str>,
    pub project_id: &'a str,
    pub cwd: &'a str,
    pub existing: Option<&'a Session>,
    pub now_ms: i64,
}

impl<'a> HookBindingInput<'a> {
    pub fn from_session(
        obs: &'a SessionObservation,
        project_id: &'a str,
        cwd: &'a str,
        existing: Option<&'a Session>,
        now_ms: i64,
    ) -> Self {
        Self {
            kind_is_workspace: false,
            is_end: obs.op == SessionOp::End,
            is_open: obs.op == SessionOp::Open,
            mode: obs.mode,
            turn_op: None,
            policy: &obs.base.policy,
            agent: &obs.base.agent,
            task_id: &obs.base.task_id,
            platform: obs.base.platform,
            via: obs.base.via,
            surface: obs.surface,
            tty: &obs.tty,
            host_session_id: obs.host_session_id.as_deref(),
            process_id: obs.process_id.as_deref(),
            project_id,
            cwd,
            existing,
            now_ms,
        }
    }

    pub fn from_workspace(
        obs: &'a WorkspaceObservation,
        project_id: &'a str,
        cwd: &'a str,
        existing: Option<&'a Session>,
        now_ms: i64,
    ) -> Self {
        Self {
            kind_is_workspace: true,
            is_end: false,
            is_open: false,
            mode: None,
            turn_op: None,
            policy: &obs.base.policy,
            agent: &obs.base.agent,
            task_id: &obs.base.task_id,
            platform: obs.base.platform,
            via: obs.base.via,
            surface: obs.surface,
            tty: &obs.tty,
            host_session_id: obs.host_session_id.as_deref(),
            process_id: obs.process_id.as_deref(),
            project_id,
            cwd,
            existing,
            now_ms,
        }
    }

    pub fn from_turn(
        obs: &'a TurnObservation,
        project_id: &'a str,
        cwd: &'a str,
        existing: Option<&'a Session>,
        now_ms: i64,
    ) -> Self {
        Self {
            kind_is_workspace: false,
            is_end: false,
            is_open: false,
            mode: None,
            turn_op: Some(obs.op),
            policy: &obs.base.policy,
            agent: &obs.base.agent,
            task_id: &obs.base.task_id,
            platform: obs.base.platform,
            via: obs.base.via,
            surface: obs.surface,
            tty: &obs.tty,
            host_session_id: obs.host_session_id.as_deref(),
            process_id: obs.process_id.as_deref(),
            project_id,
            cwd,
            existing,
            now_ms,
        }
    }
}

pub fn resolve_hook_process_binding(store: &CoreStore, x: HookBindingInput<'_>) -> BindingResolution {
    if !x.policy.supports_process_binding()
        || x.platform != EventPlatform::Macos
        || x.via != EventVia::Hook
        || x.turn_op == Some(TurnOp::Background)
    {
        return BindingResolution::Unbound {
            release_process_id: None,
        };
    }

    let mut resolved_id = x.process_id.map(str::to_owned);
    let mut displayed_id = x.process_id.map(str::to_owned);
    let mut provisional = false;
    let mut release_process_id: Option<String> = None;

    if resolved_id.is_none()
        && x.surface == Some(ClientSurface::Terminal)
        && !x.tty.is_empty()
        && x.policy.unlinked_project_id() != Some(x.project_id)
        && !x.cwd.trim().is_empty()
        && !x.is_end
    {
        let cands: Vec<&Presence> = store
            .presence
            .values()
            .filter(|p| {
                p.is_process_presence
                    && p.agent == x.agent
                    && p.platform == x.platform
                    && p.tty.as_deref() == Some(x.tty)
                    && store.is_lease_healthy(p.watcher_lease.as_deref(), x.now_ms)
            })
            .collect();
        if cands.len() == 1 {
            if let Some(bound) = store.bindings.get(&cands[0].task_id)
                && bound.session_task_id != x.task_id
                && !x.is_open
                && !is_provisional_unlinked(
                    store,
                    bound,
                    x.policy.unlinked_project_id(),
                    x.platform,
                    x.tty,
                    x.now_ms,
                )
            {
                return BindingResolution::Conflict {
                    owner_project_id: Some(bound.project_id.clone()),
                };
            }
            resolved_id = Some(cands[0].task_id.clone());
            displayed_id = resolved_id.clone();
            provisional = true;
        }
    }

    if resolved_id.is_none() {
        let owners: Vec<&ProcessBinding> = store
            .bindings
            .values()
            .filter(|b| b.session_task_id == x.task_id)
            .collect();
        let sessionless_reply = x.turn_op == Some(TurnOp::Reply)
            && x.surface.is_none()
            && x.tty.is_empty()
            && x.host_session_id.is_none();
        let desk_begin_mig = x.turn_op == Some(TurnOp::Begin)
            && x.surface == Some(ClientSurface::Desktop)
            && x.host_session_id.is_some();
        let match_owner = |o_platform: EventPlatform, o_tty: &str, o_project_id: &str, blocked: bool| {
            let exact = o_platform == x.platform
                && ((x.surface == Some(ClientSurface::Terminal)
                    && !x.tty.is_empty()
                    && o_tty == x.tty
                    && (o_project_id == x.project_id || x.kind_is_workspace))
                    || (sessionless_reply && o_project_id == x.project_id));
            let mig = !blocked
                && o_platform == x.platform
                && ((x.is_open
                    && x.mode == Some(SessionStartMode::Resume)
                    && (x.surface == Some(ClientSurface::Desktop)
                        || (x.surface == Some(ClientSurface::Terminal)
                            && !x.tty.is_empty()
                            && x.tty != o_tty)))
                    || desk_begin_mig);
            (exact, mig)
        };
        if owners.len() > 1 {
            return BindingResolution::Conflict {
                owner_project_id: None,
            };
        }
        if owners.len() == 1 {
            let o = owners[0];
            let (exact, mig) = match_owner(o.platform, &o.tty, &o.project_id, o.switch_capacity_reached);
            if exact {
                resolved_id = Some(o.process_id.clone());
                displayed_id = if x.kind_is_workspace {
                    Some(o.process_id.clone())
                } else {
                    None
                };
            } else if mig {
                release_process_id = Some(o.process_id.clone());
            } else {
                return BindingResolution::Conflict {
                    owner_project_id: o.switch_capacity_reached.then(|| o.project_id.clone()),
                };
            }
        } else if let Some(ex) = x.existing
            && ex.owner.process_id.is_some()
            && ex.owner.surface == Some(ClientSurface::Terminal)
            && let Some(et) = ex.owner.tty.as_deref()
        {
            let (exact, mig) = match_owner(ex.platform, et, &ex.location.project_id, false);
            if !exact && !mig {
                return BindingResolution::Conflict {
                    owner_project_id: None,
                };
            }
        }
    }

    if resolved_id.is_none()
        && x.is_end
        && let Some(ex) = x.existing
        && let Some(ep) = ex.owner.process_id.as_deref()
        && ex.platform == x.platform
        && ex.owner.tty.as_deref().unwrap_or("") == x.tty
    {
        resolved_id = Some(ep.to_owned());
        displayed_id = resolved_id.clone();
    }

    let Some(resolved_id) = resolved_id else {
        if release_process_id.is_none()
            && !matches_restored_desktop_owner(x.existing, x.surface, x.host_session_id)
            && retired_rejects_unlinked(store, x.task_id, x.platform, x.tty, x.surface)
        {
            return BindingResolution::Conflict {
                owner_project_id: None,
            };
        }
        return BindingResolution::Unbound { release_process_id };
    };

    if !accepts_process_binding_key(&store.bindings, &store.retired_owners, &resolved_id) {
        return BindingResolution::CapacityError {
            error: CURRENT_TASK_CAPACITY_ERROR,
        };
    }
    let b = store.bindings.get(&resolved_id);
    let live_owner = store
        .sessions
        .values()
        .find(|s| s.task_id != x.task_id && s.owner.process_id.as_deref() == Some(resolved_id.as_str()));
    if let Some(b) = b
        && b.session_task_id != x.task_id
        && x.is_open
        && x.mode != Some(SessionStartMode::Compact)
        && switch_limit(store, &resolved_id, x.task_id)
    {
        return BindingResolution::SwitchLimit {
            process_id: resolved_id,
            binding: b.clone(),
        };
    }
    if b.is_some_and(|b| b.switch_capacity_reached)
        || owned_by_other(store, &resolved_id, x.task_id, x.existing)
        || rejects_owner(store, &resolved_id, x.task_id)
        || b.is_some_and(|b| b.platform != x.platform || (!x.tty.is_empty() && b.tty != x.tty))
    {
        return BindingResolution::Conflict {
            owner_project_id: b
                .map(|b| b.project_id.clone())
                .or_else(|| x.existing.map(|e| e.location.project_id.clone())),
        };
    }
    let live_conflict = b.is_none()
        && live_owner.is_some()
        && (x.is_end || !(x.is_open && x.mode != Some(SessionStartMode::Compact)));
    let bound_conflict = b.is_some_and(|b| {
        b.session_task_id != x.task_id
            && (x.is_end
                || !((x.is_open && x.mode != Some(SessionStartMode::Compact))
                    || (x.policy.unlinked_project_id() != Some(x.project_id)
                        && !x.cwd.trim().is_empty()
                        && is_provisional_unlinked(
                            store,
                            b,
                            x.policy.unlinked_project_id(),
                            x.platform,
                            x.tty,
                            x.now_ms,
                        ))))
    });
    if live_conflict || bound_conflict {
        return BindingResolution::Conflict {
            owner_project_id: b
                .map(|b| b.project_id.clone())
                .or_else(|| live_owner.map(|s| s.location.project_id.clone())),
        };
    }
    BindingResolution::Bound {
        provisional,
        process_id: resolved_id,
        displayed_process_id: displayed_id,
    }
}

pub fn origin_identity_of(s: &Session) -> Option<ReplyOrigin> {
    let o = migrated_unread_reply(s)
        .or(s.execution.current.reply.as_ref())?
        .origin
        .clone();
    let same = s.owner.epoch == o.owner_epoch;
    Some(ReplyOrigin {
        process_id: o
            .process_id
            .or_else(|| s.owner.origin_process_id.clone())
            .or_else(|| same.then(|| s.owner.process_id.clone()).flatten()),
        process_instance: o
            .process_instance
            .or_else(|| s.owner.origin_process_instance.clone())
            .or_else(|| same.then(|| s.owner.process_instance.clone()).flatten()),
        ..o
    })
}

pub fn is_on_origin_surface(s: &Session) -> bool {
    let Some(o) = origin_identity_of(s) else {
        return true;
    };
    s.owner.surface == o.surface
        && s.owner.tty == o.tty
        && s.owner.host_session_id == o.host_session_id
        && s.owner.process_id == o.process_id
        && s.owner.process_instance == o.process_instance
}

pub fn has_process_identity_conflict(
    store: &CoreStore,
    pid: &str,
    task_id: &str,
    platform: EventPlatform,
    expected_tty: &str,
    is_sess_live: Option<&dyn Fn(&Session) -> bool>,
    is_pres_live: Option<&dyn Fn(&Presence) -> bool>,
) -> bool {
    if let Some(b) = store.bindings.get(pid)
        && (b.session_task_id != task_id || b.platform != platform || b.tty != expected_tty)
    {
        return true;
    }
    for s in store.sessions.values() {
        if s.task_id != task_id
            && s.owner.process_id.as_deref() == Some(pid)
            && is_sess_live.is_none_or(|f| f(s))
        {
            return true;
        }
    }
    for p in store.presence.values() {
        if p.is_process_presence
            && p.task_id == pid
            && p.platform == platform
            && p.tty.as_deref().is_some_and(|t| t != expected_tty)
            && !store.bindings.contains_key(pid)
            && is_pres_live.is_none_or(|f| f(p))
        {
            return true;
        }
    }
    false
}

pub struct FallbackOriginResult {
    pub changes: StateChanges,
    pub restored_pid: Option<String>,
    pub fallback_failed: bool,
}

pub fn fallback_origin_changes(
    store: &CoreStore,
    s: &Session,
    now_ms: i64,
    reserved_keys: Option<&mut BTreeSet<String>>,
    claimed_pids: Option<&mut BTreeMap<String, String>>,
    exclude_pid: Option<&str>,
) -> FallbackOriginResult {
    let origin = migrated_unread_reply(s).and_then(|_| origin_identity_of(s));
    let Some(o) = origin.filter(|o| o.surface == Some(ClientSurface::Terminal) && o.tty.is_some()) else {
        return FallbackOriginResult {
            changes: StateChanges::default(),
            restored_pid: None,
            fallback_failed: false,
        };
    };
    let tty = o.tty.expect("checked");
    let pid = o.process_id;
    let unret = (s.agent.clone(), s.task_id.clone(), s.platform, tty.clone(), pid.clone());
    let Some(pid) = pid else {
        let mut changes = StateChanges::default();
        changes.unretire_process_owners.push(unret);
        return FallbackOriginResult {
            changes,
            restored_pid: None,
            fallback_failed: false,
        };
    };
    let claimed_ok = claimed_pids
        .as_deref()
        .is_none_or(|m| m.get(&pid).is_none_or(|t| t == &s.task_id));
    let owned = exclude_pid != Some(pid.as_str())
        && !has_process_identity_conflict(store, &pid, &s.task_id, s.platform, &tty, None, None)
        && claimed_ok;
    let mut owned_keys;
    let keys = match reserved_keys {
        Some(rk) => rk,
        None => {
            owned_keys = store
                .bindings
                .keys()
                .chain(store.retired_owners.keys())
                .cloned()
                .collect::<BTreeSet<_>>();
            &mut owned_keys
        }
    };
    let has_slot = keys.contains(&pid) || keys.len() < MAX_PROCESS_BINDINGS;
    let can_restore = owned && has_slot;
    if can_restore {
        keys.insert(pid.clone());
        if let Some(m) = claimed_pids {
            m.insert(pid.clone(), s.task_id.clone());
        }
    }
    let mut changes = StateChanges::default();
    if can_restore {
        changes.upsert_bindings.push(ProcessBinding {
            process_id: pid.clone(),
            agent: s.agent.clone(),
            session_key: s.key.clone(),
            session_task_id: s.task_id.clone(),
            project_id: s.location.project_id.clone(),
            project_name: s.location.project_name.clone(),
            cwd: s.location.cwd.clone(),
            tty,
            platform: s.platform,
            observed_at_ms: now_ms,
            switch_capacity_reached: false,
        });
        changes.unretire_process_owners.push(unret);
    }
    FallbackOriginResult {
        changes,
        restored_pid: can_restore.then_some(pid),
        fallback_failed: !can_restore,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn preserve_migrated_session_fallback(
    s: &Session,
    now_ms: i64,
    store: &CoreStore,
    policy: &HostPolicyFacts,
    restored_pid: Option<String>,
    fallback_ts: &str,
    fallback_failed: bool,
) -> Session {
    let origin = migrated_unread_reply(s).and_then(|_| origin_identity_of(s));
    let next_surface = origin.as_ref().map_or(s.owner.surface, |o| o.surface);
    let next_tty = origin
        .as_ref()
        .filter(|o| o.surface == Some(ClientSurface::Terminal))
        .and_then(|o| o.tty.clone());
    let next_host = origin
        .as_ref()
        .filter(|o| o.surface == Some(ClientSurface::Desktop))
        .and_then(|o| o.host_session_id.clone());
    let next_pid = if origin.as_ref().is_some_and(|o| o.surface == Some(ClientSurface::Terminal)) {
        restored_pid
    } else {
        None
    };
    let next_inst = origin
        .as_ref()
        .filter(|o| o.surface == Some(ClientSurface::Terminal))
        .and_then(|o| o.process_instance.clone());
    let origin_tags: BTreeSet<String> = execution_tags(
        next_host.as_deref(),
        next_tty.as_deref(),
        next_pid.as_deref(),
        next_inst.as_deref(),
    )
    .into_iter()
    .collect();
    let mut merged_retired: Vec<String> = Vec::new();
    for t in s.owner.retired_tags.iter().cloned().chain(execution_tags(
        s.owner.host_session_id.as_deref(),
        s.owner.tty.as_deref(),
        s.owner.process_id.as_deref(),
        s.owner.process_instance.as_deref(),
    )) {
        if !origin_tags.contains(&t) && !merged_retired.contains(&t) {
            merged_retired.push(t);
        }
    }
    if merged_retired.len() > MAX_RETIRED_EXECUTION_TAGS {
        let start = merged_retired.len() - MAX_RETIRED_EXECUTION_TAGS;
        merged_retired = merged_retired.split_off(start);
    }

    let origin_epoch = origin.as_ref().map(|o| o.owner_epoch);
    let from_mig = |owner_epoch: Option<u64>, opened_ts: Option<&str>| match owner_epoch {
        Some(ep) => ep == s.owner.epoch && Some(ep) != origin_epoch,
        None => s
            .owner
            .migrated_at_ts
            .as_deref()
            .is_some_and(|m| opened_ts.is_some_and(|t| t >= m)),
    };
    let requests = RequestState {
        exact: s
            .execution
            .current
            .requests
            .exact
            .iter()
            .filter(|(_, f)| f.resolved_ts.is_some() || !from_mig(f.owner_epoch, f.opened_ts.as_deref()))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        uncertain: s
            .execution
            .current
            .requests
            .uncertain
            .iter()
            .filter(|(_, f)| !from_mig(f.owner_epoch, f.opened_ts.as_deref()))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        overflow: s.execution.current.requests.overflow,
        hook_overflow: s.execution.current.requests.hook_overflow,
    };
    let next_pres_host = resolve_presentation_host(
        policy,
        &s.agent,
        s.platform,
        &s.task_id,
        next_tty.as_deref(),
        next_surface,
        next_host.as_deref(),
        s.execution.owner_via,
        None,
    );
    let next_mig_ts = match (
        s.owner.migrated_at_ts.as_deref(),
        (!fallback_ts.is_empty()).then_some(fallback_ts),
    ) {
        (Some(a), Some(b)) => Some(if b > a { b } else { a }.to_owned()),
        (None, Some(b)) => Some(b.to_owned()),
        (Some(a), None) => Some(a.to_owned()),
        (None, None) => None,
    };

    let mut out = s.clone();
    out.generation = store.gen_for(&format!("fallback:{}", s.key));
    if next_pres_host != s.location.presentation_host {
        out.session_generation = store.gen_for(&format!("fallbacksg:{}", s.key));
    }
    out.location.presentation_host = next_pres_host;
    out.location.nav_host_revoked = false;
    out.owner.surface = next_surface;
    out.owner.tty = next_tty;
    out.owner.host_session_id = next_host;
    out.owner.process_id = next_pid.clone();
    out.owner.displayed_process_id = next_pid.clone();
    out.owner.process_instance = next_inst.clone();
    out.owner.origin_process_id = next_pid.or_else(|| origin.and_then(|o| o.process_id));
    out.owner.origin_process_instance = next_inst;
    out.owner.migrated_at_ts = next_mig_ts;
    out.owner.retired_tags = merged_retired;
    out.execution.current.failed = None;
    out.execution.current.requests = requests;
    if fallback_failed {
        out.execution.current.overflow = true;
    }
    out.execution.turn_op = None;
    out.background.activities.clear();
    out.background.still_running = false;
    out.dormant_since_ms = None;
    out.observed_at_ms = now_ms;
    out.changed_at_ms = now_ms;
    out.representative_at_ms = now_ms;
    out
}

pub fn is_unbound_session_retired(
    store: &CoreStore,
    platform: EventPlatform,
    agent: &str,
    task_id: &str,
    nano_ts: &str,
    is_explicit_resume: bool,
) -> bool {
    let Some(e) = store.retired_unbound.get(&unbound_retired_key(platform, agent, task_id)) else {
        return false;
    };
    if let Some(resumed) = e.resumed_at_ts.as_deref() {
        nano_ts.is_empty() || nano_ts < resumed
    } else {
        !(is_explicit_resume
            && !nano_ts.is_empty()
            && e.retired_at_ts.as_deref().is_some_and(|ret| nano_ts > ret))
    }
}

pub fn find_unbound_clear_predecessor<'a>(
    store: &'a CoreStore,
    obs: &SessionObservation,
    surface: Option<ClientSurface>,
    tty: &str,
    host_id: Option<&str>,
) -> Option<&'a Session> {
    let term = surface == Some(ClientSurface::Terminal) && !tty.is_empty();
    let desk = surface == Some(ClientSurface::Desktop) && host_id.is_some();
    if !term && !desk {
        return None;
    }
    let cands: Vec<&Session> = store
        .sessions
        .values()
        .filter(|s| {
            s.task_id != obs.base.task_id
                && s.agent == obs.base.agent
                && s.execution.owner_via == EventVia::Hook
                && s.platform == obs.base.platform
                && if term {
                    s.owner.surface == Some(ClientSurface::Terminal) && s.owner.tty.as_deref() == Some(tty)
                } else {
                    s.owner.surface == Some(ClientSurface::Desktop) && s.owner.host_session_id.as_deref() == host_id
                }
        })
        .collect();
    if cands.len() != 1
        || cands[0].owner.process_id.is_some()
        || (term
            && store.bindings.values().any(|b| {
                b.agent == obs.base.agent
                    && b.platform == obs.base.platform
                    && b.tty == tty
                    && b.session_task_id != obs.base.task_id
            }))
    {
        return None;
    }
    let c = cands[0];
    let latest = match (c.execution.current.latest_ts.as_deref(), c.owner.migrated_at_ts.as_deref()) {
        (Some(a), Some(b)) => Some(if b > a { b } else { a }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    if (!obs.base.nano_ts.is_empty() && latest.is_some_and(|l| obs.base.nano_ts.as_str() < l))
        || migrated_unread_reply(c).is_some()
    {
        None
    } else {
        Some(c)
    }
}

pub struct PlanHookBindingInput<'a> {
    pub agent: &'a str,
    pub task_id: &'a str,
    pub project_id: &'a str,
    pub project_name: &'a str,
    pub cwd: &'a str,
    pub platform: EventPlatform,
    pub tty: &'a str,
    pub policy: &'a HostPolicyFacts,
    pub is_end: bool,
    pub allow_unlinked: bool,
    pub now_ms: i64,
    pub nano_ts: &'a str,
}

pub fn plan_hook_binding_changes(
    store: &CoreStore,
    binding: &BindingResolution,
    x: PlanHookBindingInput<'_>,
) -> StateChanges {
    match binding {
        BindingResolution::Unbound { release_process_id } => {
            let Some(rel_pid) = release_process_id.as_deref() else {
                return StateChanges::default();
            };
            let mut changes = StateChanges::default();
            changes.remove_bindings.push(rel_pid.to_owned());
            if let Some(p) = store.bindings.get(rel_pid) {
                changes.retire_process_owners.push((
                    rel_pid.to_owned(),
                    RetiredProcessOwner {
                        agent: p.agent.clone(),
                        session_task_id: x.task_id.to_owned(),
                        tty: p.tty.clone(),
                        platform: p.platform,
                        observed_at_ms: x.now_ms,
                    },
                ));
            }
            changes
        }
        BindingResolution::Bound { process_id, .. } => {
            let prior = store.bindings.get(process_id);
            if x.is_end {
                let Some(prior) = prior else {
                    return StateChanges::default();
                };
                if prior.session_task_id != x.task_id
                    || prior.project_id != x.project_id
                    || prior.platform != x.platform
                    || (!x.tty.is_empty() && prior.tty != x.tty)
                {
                    return StateChanges::default();
                }
                let mut changes = StateChanges::default();
                changes.remove_bindings.push(process_id.clone());
                changes.retire_process_owners.push((
                    process_id.clone(),
                    RetiredProcessOwner {
                        agent: prior.agent.clone(),
                        session_task_id: x.task_id.to_owned(),
                        tty: prior.tty.clone(),
                        platform: prior.platform,
                        observed_at_ms: x.now_ms,
                    },
                ));
                return changes;
            }
            if (x.policy.unlinked_project_id() == Some(x.project_id) || x.cwd.is_empty())
                && !x.allow_unlinked
            {
                return StateChanges::default();
            }
            let next_b = ProcessBinding {
                process_id: process_id.clone(),
                agent: x.agent.to_owned(),
                session_key: session_key(x.agent, x.task_id, x.project_id),
                session_task_id: x.task_id.to_owned(),
                project_id: x.project_id.to_owned(),
                project_name: x.project_name.to_owned(),
                cwd: x.cwd.to_owned(),
                tty: x.tty.to_owned(),
                platform: x.platform,
                observed_at_ms: x.now_ms,
                switch_capacity_reached: false,
            };
            let mut changes = StateChanges::default();
            changes.upsert_bindings.push(next_b.clone());
            let has_prior_live = prior.is_some_and(|p| p.session_task_id != x.task_id)
                || store.sessions.values().any(|c| {
                    c.task_id != x.task_id
                        && c.agent == x.agent
                        && c.owner.process_id.as_deref() == Some(process_id.as_str())
                });
            if has_prior_live {
                let mut reserved: BTreeSet<String> = store
                    .bindings
                    .keys()
                    .chain(store.retired_owners.keys())
                    .cloned()
                    .collect();
                reserved.insert(process_id.clone());
                let mut claimed: BTreeMap<String, String> = BTreeMap::new();
                if let Some(p) = prior
                    && p.session_task_id != x.task_id
                {
                    changes.retire_process_owners.push((
                        process_id.clone(),
                        RetiredProcessOwner {
                            agent: p.agent.clone(),
                            session_task_id: p.session_task_id.clone(),
                            tty: p.tty.clone(),
                            platform: p.platform,
                            observed_at_ms: x.now_ms,
                        },
                    ));
                }
                for c in store.sessions.values() {
                    if c.task_id == x.task_id
                        || c.agent != x.agent
                        || c.owner.surface != Some(ClientSurface::Terminal)
                        || c.execution.owner_via != EventVia::Hook
                    {
                        continue;
                    }
                    let matches_prior = prior.is_some_and(|p| {
                        c.task_id == p.session_task_id
                            && c.location.project_id == p.project_id
                            && c.platform == p.platform
                            && c.owner.tty.as_deref() == Some(p.tty.as_str())
                    }) || (c.owner.process_id.as_deref() == Some(process_id.as_str())
                        && c.platform == x.platform);
                    if !matches_prior {
                        continue;
                    }
                    changes
                        .remove_incomplete_bg_sessions
                        .push(bg_session_id(&c.task_id, &c.agent, c.platform));
                    let owner_spec = BackgroundOwnerSpec {
                        task_id: &c.task_id,
                        agent: &c.agent,
                        platform: c.platform,
                        surface: c.owner.surface,
                        tty: c.owner.tty.as_deref(),
                        host_session_id: c.owner.host_session_id.as_deref(),
                        process_id: c.owner.process_id.as_deref(),
                        process_instance: c.owner.process_instance.as_deref(),
                        owner_epoch: Some(c.owner.epoch),
                    };
                    changes
                        .remove_cold_background
                        .extend(cold_background_keys_for_session(
                            store,
                            &c.task_id,
                            &c.agent,
                            c.platform,
                            Some(&owner_spec),
                        ));
                    if migrated_unread_reply(c).is_some() {
                        let fc = fallback_origin_changes(
                            store,
                            c,
                            x.now_ms,
                            Some(&mut reserved),
                            Some(&mut claimed),
                            Some(process_id.as_str()),
                        );
                        changes.unretire_process_owners.extend(fc.changes.unretire_process_owners);
                        changes.upsert_bindings.extend(fc.changes.upsert_bindings);
                        changes.upsert_sessions.push(preserve_migrated_session_fallback(
                            c,
                            x.now_ms,
                            store,
                            x.policy,
                            fc.restored_pid,
                            x.nano_ts,
                            fc.fallback_failed,
                        ));
                    } else {
                        changes.remove_sessions.push(c.key.clone());
                        changes.clear_reconcile_receipts.push(c.key.clone());
                    }
                }
            }
            if let Some(pres) = store.presence.get(&session_key(x.agent, process_id, x.project_id))
                && pres.is_process_presence
                && pres.platform == x.platform
                && pres.tty.as_deref() == Some(x.tty)
            {
                let pres_chg = pres.project_id != next_b.project_id
                    || pres.project_name != next_b.project_name
                    || pres.cwd != next_b.cwd
                    || pres.tty.as_deref() != Some(next_b.tty.as_str());
                let mut next_pres = pres.clone();
                next_pres.project_id = next_b.project_id.clone();
                next_pres.project_name = next_b.project_name.clone();
                next_pres.cwd = next_b.cwd.clone();
                next_pres.tty = Some(next_b.tty.clone());
                next_pres.observed_at_ms = x.now_ms;
                if pres_chg {
                    next_pres.changed_at_ms = x.now_ms;
                    next_pres.generation = store.gen_for(&format!("bindpres:{}", pres.key));
                }
                changes.upsert_presences.push(next_pres);
            }
            changes.upsert_projects.push(ProjectEntry {
                project_id: x.project_id.to_owned(),
                project_name: x.project_name.to_owned(),
                repo_path: (!x.cwd.is_empty()).then(|| x.cwd.to_owned()),
            });
            changes
        }
        _ => StateChanges::default(),
    }
}
