use crate::limits::{MAX_BACKGROUND_ACTIVITIES, MAX_INCOMPLETE_BG_SESSIONS};
use crate::model::{
    bg_session_id, BackgroundActivityFact, ColdActivityKey, Decision, EventDecision, Session,
    StateChanges, TurnObservation,
};
use crate::signal::derive_signal;
use crate::store::CoreStore;
use crate::types::{BackgroundActivityKind, BackgroundHint, ClientSurface, EventPlatform};
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct BackgroundOwnerSpec<'a> {
    pub task_id: &'a str,
    pub agent: &'a str,
    pub platform: EventPlatform,
    pub surface: Option<ClientSurface>,
    pub tty: Option<&'a str>,
    pub host_session_id: Option<&'a str>,
    pub process_id: Option<&'a str>,
    pub process_instance: Option<&'a str>,
    pub owner_epoch: Option<u64>,
}

#[allow(clippy::too_many_arguments)]
pub fn cold_activity_key(
    task_id: &str,
    agent: &str,
    platform: EventPlatform,
    activity_id: &str,
    process_id: Option<&str>,
    process_instance: Option<&str>,
    host_session_id: Option<&str>,
    tty: Option<&str>,
) -> ColdActivityKey {
    ColdActivityKey {
        task_id: task_id.to_owned(),
        agent: agent.to_owned(),
        platform,
        activity_id: activity_id.to_owned(),
        process_id: process_id.unwrap_or("").to_owned(),
        process_instance: process_instance.unwrap_or("").to_owned(),
        host_session_id: host_session_id.unwrap_or("").to_owned(),
        tty: tty.unwrap_or("").to_owned(),
    }
}

fn has_explicit_owner(
    surface: Option<ClientSurface>,
    tty: Option<&str>,
    host_session_id: Option<&str>,
    process_id: Option<&str>,
    process_instance: Option<&str>,
) -> bool {
    surface.is_some_and(|s| s != ClientSurface::Unknown)
        || tty.is_some_and(|s| !s.is_empty())
        || host_session_id.is_some_and(|s| !s.is_empty())
        || process_id.is_some_and(|s| !s.is_empty())
        || process_instance.is_some_and(|s| !s.is_empty())
}

pub fn activity_matches_owner(
    act: &BackgroundActivityFact,
    owner: &BackgroundOwnerSpec<'_>,
    strict: bool,
) -> bool {
    if act.session_task_id != owner.task_id || act.agent != owner.agent || act.platform != owner.platform {
        return false;
    }
    if let (Some(a), Some(b)) = (act.owner_epoch, owner.owner_epoch)
        && a != b
    {
        return false;
    }
    if let (Some(a), Some(b)) = (act.surface, owner.surface)
        && a != ClientSurface::Unknown
        && b != ClientSurface::Unknown
        && a != b
    {
        return false;
    }
    if (act.surface == Some(ClientSurface::Terminal) || act.tty.is_some())
        && (owner.surface == Some(ClientSurface::Terminal) || owner.tty.is_some())
        && act.tty.as_deref().unwrap_or("") != owner.tty.unwrap_or("")
    {
        return false;
    }
    if act.host_session_id.is_some()
        && owner.host_session_id.is_some()
        && act.host_session_id.as_deref() != owner.host_session_id
    {
        return false;
    }
    if act.process_id.is_some()
        && owner.process_id.is_some()
        && act.process_id.as_deref() != owner.process_id
    {
        return false;
    }
    if act.process_instance.is_some()
        && owner.process_instance.is_some()
        && act.process_instance.as_deref() != owner.process_instance
    {
        return false;
    }
    if strict
        && has_explicit_owner(
            act.surface,
            act.tty.as_deref(),
            act.host_session_id.as_deref(),
            act.process_id.as_deref(),
            act.process_instance.as_deref(),
        )
    {
        if !has_explicit_owner(
            owner.surface,
            owner.tty,
            owner.host_session_id,
            owner.process_id,
            owner.process_instance,
        ) {
            return false;
        }
        if act.surface.is_some_and(|s| s != ClientSurface::Unknown) && owner.surface != act.surface {
            return false;
        }
        if act.tty.is_some() && owner.tty != act.tty.as_deref() {
            return false;
        }
        if act.host_session_id.is_some() && owner.host_session_id != act.host_session_id.as_deref() {
            return false;
        }
        if act.process_id.is_some() && owner.process_id != act.process_id.as_deref() {
            return false;
        }
        if act.process_instance.is_some() && owner.process_instance != act.process_instance.as_deref() {
            return false;
        }
    }
    true
}

pub fn cold_background_keys_for_session(
    store: &CoreStore,
    task_id: &str,
    agent: &str,
    platform: EventPlatform,
    owner: Option<&BackgroundOwnerSpec<'_>>,
) -> Vec<ColdActivityKey> {
    let explicit_spec = owner.filter(|o| {
        has_explicit_owner(o.surface, o.tty, o.host_session_id, o.process_id, o.process_instance)
    });
    let mut keys = Vec::new();
    for (k, act) in &store.cold_background {
        if act.session_task_id != task_id || act.agent != agent || act.platform != platform {
            continue;
        }
        if has_explicit_owner(
            act.surface,
            act.tty.as_deref(),
            act.host_session_id.as_deref(),
            act.process_id.as_deref(),
            act.process_instance.as_deref(),
        ) && !explicit_spec.is_some_and(|s| activity_matches_owner(act, s, true))
        {
            continue;
        }
        keys.push(k.clone());
    }
    keys
}

pub fn is_background_incomplete(
    store: &CoreStore,
    task_id: &str,
    agent: &str,
    platform: EventPlatform,
) -> bool {
    store.bg_evidence_capacity_reached
        || store
            .incomplete_bg_sessions
            .contains(&bg_session_id(task_id, agent, platform))
}

pub fn adopt_cold_background(
    store: &CoreStore,
    owner: &BackgroundOwnerSpec<'_>,
) -> (BTreeMap<String, BackgroundActivityFact>, Vec<ColdActivityKey>) {
    let mut adopted = BTreeMap::new();
    let mut remove_keys = Vec::new();
    let Some(epoch) = owner.owner_epoch else {
        return (adopted, remove_keys);
    };
    for (k, act) in &store.cold_background {
        if !activity_matches_owner(act, owner, true) {
            continue;
        }
        let mut fact = act.clone();
        fact.owner_epoch = Some(epoch);
        adopted.insert(act.activity_id.clone(), fact);
        remove_keys.push(k.clone());
    }
    (adopted, remove_keys)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplyBackgroundEval {
    Active,
    Clear,
    Untrusted,
}

pub fn evaluate_reply_background(
    activities: &BTreeMap<String, BackgroundActivityFact>,
    hint: Option<&BackgroundHint>,
) -> Option<ReplyBackgroundEval> {
    let hint = hint?;
    if hint.still_running == Some(true) {
        return Some(ReplyBackgroundEval::Active);
    }
    let idle_teammates = hint.idle_teammates?;
    if activities.values().any(|a| a.active) {
        return Some(ReplyBackgroundEval::Untrusted);
    }
    if idle_teammates == 0 {
        return Some(ReplyBackgroundEval::Clear);
    }
    let idle_count = activities
        .values()
        .filter(|a| a.kind == BackgroundActivityKind::Teammate && !a.active)
        .count();
    Some(if idle_count == idle_teammates as usize {
        ReplyBackgroundEval::Clear
    } else {
        ReplyBackgroundEval::Untrusted
    })
}

pub fn reduce_background_turn(
    store: &CoreStore,
    obs: &TurnObservation,
    project_id: &str,
    project_name: &str,
    existing: Option<&Session>,
    now_ms: i64,
) -> Decision {
    let owner_pid = existing.map_or(project_id, |s| s.location.project_id.as_str());
    let noop = || Decision::Ignore {
        outcome: EventDecision::ok(
            owner_pid,
            project_name,
            "Parallel activity updated",
            "idle",
            false,
            false,
            Some(owner_pid.to_owned()),
        ),
    };
    let Some(hint) = obs.background.as_ref() else {
        return noop();
    };
    let (Some(activity_id), Some(activity_kind), Some(active), Some(ended)) = (
        hint.activity_id.as_deref(),
        hint.activity_kind,
        hint.active,
        hint.ended,
    ) else {
        return noop();
    };
    let tty_opt = (!obs.tty.is_empty()).then_some(obs.tty.as_str());
    let incoming_owner = BackgroundOwnerSpec {
        task_id: &obs.base.task_id,
        agent: &obs.base.agent,
        platform: obs.base.platform,
        surface: obs.surface,
        tty: tty_opt,
        host_session_id: obs.host_session_id.as_deref(),
        process_id: obs.process_id.as_deref(),
        process_instance: obs.process_instance.as_deref(),
        owner_epoch: existing.map(|s| s.owner.epoch),
    };
    let session_bg_id = bg_session_id(&obs.base.task_id, &obs.base.agent, obs.base.platform);
    let incoming_ts = (!obs.base.nano_ts.is_empty()).then_some(obs.base.nano_ts.as_str());
    let cold_key = cold_activity_key(
        &obs.base.task_id,
        &obs.base.agent,
        obs.base.platform,
        activity_id,
        obs.process_id.as_deref(),
        obs.process_instance.as_deref(),
        obs.host_session_id.as_deref(),
        tty_opt,
    );
    let already_incomplete = is_background_incomplete(store, &obs.base.task_id, &obs.base.agent, obs.base.platform);

    if let Some(ex) = existing {
        let mut acts = ex.background.activities.clone();
        let mut remove_cold = Vec::new();
        let cur = acts.get(activity_id).cloned();
        let cold_cur = store.cold_background.get(&cold_key);
        if ended {
            if let Some(ref c) = cur {
                if !activity_matches_owner(c, &incoming_owner, true)
                    || c.updated_at_ts
                        .as_deref()
                        .is_some_and(|old| incoming_ts.is_none_or(|t| t < old))
                {
                    return noop();
                }
                acts.remove(activity_id);
            } else if let Some(cc) = cold_cur
                && activity_matches_owner(cc, &incoming_owner, true)
                && cc
                    .updated_at_ts
                    .as_deref()
                    .is_none_or(|old| incoming_ts.is_some_and(|t| t >= old))
            {
                remove_cold.push(cold_key);
            }
        } else if cur.is_some() || store.total_background_activities() < MAX_BACKGROUND_ACTIVITIES {
            if let Some(ref c) = cur
                && (!activity_matches_owner(c, &incoming_owner, true)
                    || c.updated_at_ts
                        .as_deref()
                        .is_some_and(|old| incoming_ts.is_some_and(|t| t < old)))
            {
                return noop();
            }
            let next_ts = match (cur.as_ref().and_then(|c| c.updated_at_ts.as_deref()), incoming_ts) {
                (Some(old), Some(new)) => Some(if new > old { new } else { old }.to_owned()),
                (None, Some(new)) => Some(new.to_owned()),
                (Some(old), None) => Some(old.to_owned()),
                (None, None) => None,
            };
            acts.insert(
                activity_id.to_owned(),
                BackgroundActivityFact {
                    session_task_id: obs.base.task_id.clone(),
                    agent: obs.base.agent.clone(),
                    platform: obs.base.platform,
                    activity_id: activity_id.to_owned(),
                    kind: activity_kind,
                    active,
                    surface: obs.surface,
                    tty: tty_opt.map(str::to_owned),
                    host_session_id: obs.host_session_id.clone(),
                    process_id: obs.process_id.clone(),
                    process_instance: obs.process_instance.clone(),
                    owner_epoch: Some(ex.owner.epoch),
                    updated_at_ts: next_ts,
                },
            );
        } else {
            let mut changes = StateChanges::default();
            if !store.incomplete_bg_sessions.contains(&session_bg_id) {
                if store.incomplete_bg_sessions.len() < MAX_INCOMPLETE_BG_SESSIONS {
                    changes.add_incomplete_bg_session = Some(session_bg_id);
                } else {
                    changes.set_bg_capacity_reached = true;
                }
            }
            if !already_incomplete {
                let mut bumped = ex.clone();
                bumped.generation = store.gen_for(&format!("bgcap:{}", ex.key));
                bumped.observed_at_ms = now_ms;
                bumped.changed_at_ms = now_ms;
                bumped.representative_at_ms = now_ms;
                changes.upsert_sessions.push(bumped);
            }
            return Decision::Apply {
                changes: Box::new(changes),
                outcome: EventDecision::ok(
                    owner_pid,
                    project_name,
                    "Parallel activity updated",
                    "idle",
                    !already_incomplete,
                    false,
                    Some(owner_pid.to_owned()),
                ),
                lifecycle: None,
            };
        }

        let mut next_session = ex.clone();
        next_session.background.activities = acts;
        if already_incomplete {
            let mut changes = StateChanges::default();
            changes.upsert_sessions.push(next_session);
            changes.remove_cold_background = remove_cold;
            return Decision::Apply {
                changes: Box::new(changes),
                outcome: EventDecision::ok(
                    owner_pid,
                    project_name,
                    "Parallel activity updated",
                    "idle",
                    false,
                    false,
                    Some(owner_pid.to_owned()),
                ),
                lifecycle: None,
            };
        }
        let ctx = store.signal_context();
        let sig_before = derive_signal(ex, Some(&ctx), now_ms);
        let sig_after = derive_signal(&next_session, Some(&ctx), now_ms);
        let vis_changed = sig_before.status != sig_after.status || sig_before.color != sig_after.color;
        if vis_changed {
            next_session.generation = store.gen_for(&format!("bg:{}", ex.key));
            next_session.changed_at_ms = now_ms;
            next_session.representative_at_ms = now_ms;
            next_session.representative_seq = store.representative_seq + 1;
        }
        let mut changes = StateChanges::default();
        changes.upsert_sessions.push(next_session);
        changes.remove_cold_background = remove_cold;
        return Decision::Apply {
            changes: Box::new(changes),
            outcome: EventDecision::ok(
                owner_pid,
                project_name,
                "Parallel activity updated",
                "idle",
                vis_changed,
                false,
                Some(owner_pid.to_owned()),
            ),
            lifecycle: None,
        };
    }

    let existing_cold = store.cold_background.get(&cold_key);
    if ended {
        let Some(ec) = existing_cold else {
            return noop();
        };
        if !activity_matches_owner(ec, &incoming_owner, true)
            || ec
                .updated_at_ts
                .as_deref()
                .is_some_and(|old| incoming_ts.is_none_or(|t| t < old))
        {
            return noop();
        }
        let mut changes = StateChanges::default();
        changes.remove_cold_background.push(cold_key);
        return Decision::Apply {
            changes: Box::new(changes),
            outcome: EventDecision::ok(owner_pid, project_name, "Parallel activity updated", "idle", false, false, Some(owner_pid.to_owned())),
            lifecycle: None,
        };
    }
    if existing_cold.is_some() || store.total_background_activities() < MAX_BACKGROUND_ACTIVITIES {
        if let Some(ec) = existing_cold
            && (!activity_matches_owner(ec, &incoming_owner, true)
                || ec
                    .updated_at_ts
                    .as_deref()
                    .is_some_and(|old| incoming_ts.is_some_and(|t| t < old)))
        {
            return noop();
        }
        let next_ts = match (existing_cold.and_then(|c| c.updated_at_ts.as_deref()), incoming_ts) {
            (Some(old), Some(new)) => Some(if new > old { new } else { old }.to_owned()),
            (None, Some(new)) => Some(new.to_owned()),
            (Some(old), None) => Some(old.to_owned()),
            (None, None) => None,
        };
        let mut changes = StateChanges::default();
        changes.upsert_cold_background.push((
            cold_key,
            BackgroundActivityFact {
                session_task_id: obs.base.task_id.clone(),
                agent: obs.base.agent.clone(),
                platform: obs.base.platform,
                activity_id: activity_id.to_owned(),
                kind: activity_kind,
                active,
                surface: obs.surface,
                tty: tty_opt.map(str::to_owned),
                host_session_id: obs.host_session_id.clone(),
                process_id: obs.process_id.clone(),
                process_instance: obs.process_instance.clone(),
                owner_epoch: None,
                updated_at_ts: next_ts,
            },
        ));
        return Decision::Apply {
            changes: Box::new(changes),
            outcome: EventDecision::ok(owner_pid, project_name, "Parallel activity updated", "idle", false, false, Some(owner_pid.to_owned())),
            lifecycle: None,
        };
    }
    let mut changes = StateChanges::default();
    if !store.incomplete_bg_sessions.contains(&session_bg_id) {
        if store.incomplete_bg_sessions.len() < MAX_INCOMPLETE_BG_SESSIONS {
            changes.add_incomplete_bg_session = Some(session_bg_id);
        } else {
            changes.set_bg_capacity_reached = true;
        }
    }
    Decision::Apply {
        changes: Box::new(changes),
        outcome: EventDecision::ok(owner_pid, project_name, "Parallel activity updated", "idle", false, false, Some(owner_pid.to_owned())),
        lifecycle: None,
    }
}
