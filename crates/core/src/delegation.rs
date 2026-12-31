use crate::hosts::is_unlinked_project_id;
use crate::model::{DelegationLink, Presence, Session, SessionKey};
use crate::signal::{derive_signal, presence_status_of, SignalContext};
use crate::store::CoreStore;
use crate::types::{
    is_completion_status, is_idle_status, is_running_status, ClientSurface, DelegatedModel,
    EventPlatform, EventVia,
};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Visibility {
    Visible,
    Hidden,
    RequiresOpenTool,
}

pub fn can_delegate_status(status: &str) -> bool {
    is_running_status(status)
        || matches!(status.to_ascii_lowercase().as_str(), "idle" | "recent" | "presence")
}

pub fn is_headless_session(s: &Session, link: Option<&DelegationLink>, status: &str) -> bool {
    s.owner.surface == Some(ClientSurface::Unknown) && link.is_some() && can_delegate_status(status)
}

pub fn is_headless_presence(p: &Presence, link: Option<&DelegationLink>) -> bool {
    p.owner_via == EventVia::Watcher
        && (p.surface == Some(ClientSurface::Unknown) || (link.is_some() && p.tty.is_none()))
}

pub fn session_visibility(
    s: &Session,
    link: Option<&DelegationLink>,
    now_ms: i64,
    ctx: Option<&SignalContext<'_>>,
) -> Visibility {
    let status = derive_signal(s, ctx, now_ms).status;
    if is_headless_session(s, link, &status) {
        return Visibility::Hidden;
    }
    if link.is_some() {
        if status == "failed" {
            return Visibility::Visible;
        }
        let interactive = matches!(s.owner.surface, Some(ClientSurface::Desktop | ClientSurface::Terminal))
            || s.owner.tty.is_some();
        if !interactive && (can_delegate_status(&status) || is_completion_status(&status)) {
            return Visibility::Hidden;
        }
        if s.owner.surface == Some(ClientSurface::Unknown) {
            return Visibility::RequiresOpenTool;
        }
    }
    if s.hides_unbound_idle_non_terminal
        && is_idle_status(&status)
        && s.owner.tty.is_none()
        && s.dormant_since_ms.is_none()
        && s.owner.surface != Some(ClientSurface::Desktop)
    {
        return Visibility::Hidden;
    }
    Visibility::Visible
}

pub fn presence_visibility(p: &Presence, link: Option<&DelegationLink>) -> Visibility {
    if is_headless_presence(p, link) {
        return Visibility::Hidden;
    }
    let status = presence_status_of(p);
    if link.is_some() {
        let interactive = matches!(p.surface, Some(ClientSurface::Desktop | ClientSurface::Terminal))
            || p.tty.is_some();
        if !interactive && can_delegate_status(status) {
            return Visibility::Hidden;
        }
        if p.surface == Some(ClientSurface::Unknown) {
            return Visibility::RequiresOpenTool;
        }
    }
    if p.hides_unbound_idle_non_terminal
        && p.tty.is_none()
        && p.surface != Some(ClientSurface::Desktop)
        && !p.exact_desktop_app_presence
        && !p.windows_process_presence
    {
        return Visibility::Hidden;
    }
    Visibility::Visible
}

pub fn open_desktop_tools(
    sessions: &[&Session],
    presences: &[&Presence],
    store: &CoreStore,
    now_ms: i64,
) -> BTreeSet<String> {
    let ctx = store.signal_context();
    let mut open = BTreeSet::new();
    for &s in sessions {
        let link = store.delegations.get(&s.key);
        let status = derive_signal(s, Some(&ctx), now_ms).status;
        let is_exec = link.is_some() || is_headless_session(s, link, &status);
        if !is_exec
            && session_visibility(s, link, now_ms, Some(&ctx)) == Visibility::Visible
            && s.owner.surface != Some(ClientSurface::Unknown)
        {
            open.insert(s.agent.clone());
        }
    }
    for &p in presences {
        let link = store.delegations.get(&p.key);
        if link.is_none()
            && !is_headless_presence(p, link)
            && presence_visibility(p, link) == Visibility::Visible
            && p.surface != Some(ClientSurface::Unknown)
        {
            open.insert(p.agent.clone());
        }
    }
    open
}

pub fn is_session_visible_on_desktop(
    s: &Session,
    store: &CoreStore,
    open_tools: &BTreeSet<String>,
    now_ms: i64,
) -> bool {
    let link = store.delegations.get(&s.key);
    if link.is_some_and(|l| l.parent_key.is_some() && !l.ambiguous) {
        return false;
    }
    let ctx = store.signal_context();
    match session_visibility(s, link, now_ms, Some(&ctx)) {
        Visibility::Visible => true,
        Visibility::Hidden => false,
        Visibility::RequiresOpenTool => open_tools.contains(&s.agent),
    }
}

pub fn is_presence_visible_on_desktop(
    p: &Presence,
    store: &CoreStore,
    open_tools: &BTreeSet<String>,
) -> bool {
    let link = store.delegations.get(&p.key);
    if link.is_some_and(|l| l.parent_key.is_some() && !l.ambiguous) {
        return false;
    }
    match presence_visibility(p, link) {
        Visibility::Visible => true,
        Visibility::Hidden => false,
        Visibility::RequiresOpenTool => open_tools.contains(&p.agent),
    }
}

pub fn unique_delegation_parent<'a>(
    store: &'a CoreStore,
    parent_agent: &str,
    project_id: &str,
    now_ms: i64,
) -> Option<&'a Session> {
    let ctx = store.signal_context();
    let mut parent: Option<&Session> = None;
    for s in store.sessions.values() {
        let cid = store.tool_info.canonical_id(&s.agent);
        if s.location.project_id != project_id
            || is_unlinked_project_id(&s.location.project_id)
            || store.delegations.contains_key(&s.key)
            || cid != parent_agent
        {
            continue;
        }
        let sig = derive_signal(s, Some(&ctx), now_ms);
        if !is_running_status(&sig.status) || sig.reply_settling {
            continue;
        }
        if parent.is_some() {
            return None;
        }
        parent = Some(s);
    }
    parent
}

pub fn reconcile_delegation_links(
    store: &CoreStore,
    changed_key: &str,
    previous_row: Option<(&str, EventPlatform)>,
    new_turn: bool,
    now_ms: i64,
) -> (Vec<DelegationLink>, Vec<SessionKey>) {
    let ctx = store.signal_context();
    let next_session = store.sessions.get(changed_key);
    let next_presence = store.presence.get(changed_key);
    let next_sig = next_session.map(|s| derive_signal(s, Some(&ctx), now_ms));
    let next_running = next_sig
        .as_ref()
        .is_some_and(|sig| is_running_status(&sig.status) && !sig.reply_settling);
    let next_project_id = next_session
        .map(|s| s.location.project_id.as_str())
        .or_else(|| next_presence.map(|p| p.project_id.as_str()));

    let mut release_models = Vec::new();
    if next_session.is_none()
        || new_turn
        || previous_row.map(|(p, _)| p) != next_project_id
        || !next_running
    {
        release_models.push(changed_key.to_owned());
    }

    let mut upserts = Vec::new();
    for edge in store.delegations.values() {
        if edge.released {
            continue;
        }
        let ws = store.sessions.get(&edge.child_key);
        let wp = store.presence.get(&edge.child_key);
        if ws.is_none() && wp.is_none() {
            continue;
        }
        let w_status = match ws {
            Some(s) => derive_signal(s, Some(&ctx), now_ms).status,
            None => presence_status_of(wp.expect("checked")).to_owned(),
        };
        let w_project = ws
            .map(|s| s.location.project_id.as_str())
            .unwrap_or_else(|| wp.expect("checked").project_id.as_str());
        let w_platform = ws.map(|s| s.platform).unwrap_or_else(|| wp.expect("checked").platform);

        let parent_broke = edge.parent_key.as_deref() == Some(changed_key)
            && (next_session.is_none()
                || new_turn
                || previous_row.map(|(p, _)| p) != next_project_id
                || !next_running);
        let child_broke = edge.child_key == changed_key
            && edge.parent_key.is_some()
            && (!can_delegate_status(&w_status)
                || previous_row.map(|(p, _)| p) != Some(w_project)
                || previous_row.map(|(_, pl)| pl) != Some(w_platform));
        if parent_broke || child_broke {
            let mut next = edge.clone();
            next.released = true;
            next.parent_key = None;
            next.parent_generation = None;
            next.ambiguous = false;
            upserts.push(next);
            continue;
        }
        if !can_delegate_status(&w_status)
            || (edge.child_key != changed_key
                && Some(w_project) != next_project_id
                && Some(w_project) != previous_row.map(|(p, _)| p))
        {
            continue;
        }
        let Some(parent) = unique_delegation_parent(store, &edge.parent_agent, w_project, now_ms) else {
            if !edge.ambiguous {
                let mut next = edge.clone();
                next.ambiguous = true;
                upserts.push(next);
            }
            continue;
        };
        if edge.parent_key.as_deref().is_some_and(|pk| pk != parent.key) {
            let mut next = edge.clone();
            next.released = true;
            next.parent_key = None;
            next.parent_generation = None;
            next.ambiguous = false;
            upserts.push(next);
        } else if edge.ambiguous
            || edge.parent_key.as_deref() != Some(parent.key.as_str())
            || edge.parent_generation.as_deref() != Some(parent.generation.as_str())
        {
            let mut next = edge.clone();
            next.ambiguous = false;
            next.parent_key = Some(parent.key.clone());
            next.parent_generation = Some(parent.generation.clone());
            upserts.push(next);
        }
    }
    (upserts, release_models)
}

pub fn delegation_badges_for_session(
    store: &CoreStore,
    parent: &Session,
    status: &str,
) -> (Option<Vec<String>>, Option<Vec<DelegatedModel>>) {
    if !is_running_status(status) {
        return (None, None);
    }
    let mut agents = BTreeSet::new();
    for edge in store.delegations.values() {
        if !edge.ambiguous
            && edge.parent_key.as_deref() == Some(parent.key.as_str())
            && edge.parent_generation.as_deref() == Some(parent.generation.as_str())
        {
            agents.insert(edge.child_agent.clone());
        }
    }
    let models = store
        .active_delegated_models
        .get(&parent.key)
        .cloned()
        .unwrap_or_default();
    for m in &models {
        agents.insert(m.agent.clone());
    }
    if agents.is_empty() {
        (None, None)
    } else {
        let agents_vec: Vec<String> = agents.into_iter().collect();
        let named_models: Vec<DelegatedModel> =
            models.into_iter().filter(|m| !m.model.is_empty()).collect();
        let models_opt = (!named_models.is_empty()).then_some(named_models);
        (Some(agents_vec), models_opt)
    }
}
