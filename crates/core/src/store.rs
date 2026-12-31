use crate::hosts::{sha256_hex, ToolRegistry};
use crate::limits::{
    collect_capacity_sub_reasons, session_has_unresolved_overflow, MAX_BACKGROUND_ACTIVITIES,
    MAX_RETIRED_OWNERS_PER_PROCESS, MAX_RETIRED_TURN_INTERACTIONS, MAX_RETIRED_UNBOUND_SESSIONS,
    MAX_SESSIONS,
};
use crate::model::{
    bg_session_id, session_key, session_key_agent, BackgroundActivityFact, BgSessionKey,
    ColdActivityKey, DelegationLink, ExactRequestFact, ExactRequestKey, IdleFact, Presence,
    ProcessBinding, ProjectEntry, RetiredInteractionsKey, RetiredProcessOwner,
    RetiredUnboundSession, SequenceFence, Session, SessionKey, StateChanges, ToolInfoMap,
    UnboundRetiredKey,
};
use crate::receipts::ReceiptBook;
use crate::signal::{
    derive_signal, derive_turn_facts_signal, has_active_background_work, is_switch_capacity_reached,
    SignalContext,
};
use crate::types::{
    ConversationPresentation, DelegatedModel, EventPlatform, CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS,
};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub(crate) fn lru_insert<K: Ord + Clone, V>(
    map: &mut BTreeMap<K, V>,
    order: &mut VecDeque<K>,
    key: K,
    value: V,
    capacity: usize,
) {
    order.retain(|x| x != &key);
    map.insert(key.clone(), value);
    order.push_back(key);
    while map.len() > capacity {
        if let Some(oldest) = order.pop_front() {
            map.remove(&oldest);
        } else {
            break;
        }
    }
}

#[derive(Debug, Clone)]
pub struct CoreStore {
    pub capacity: usize,
    pub sessions: BTreeMap<SessionKey, Session>,
    pub presence: BTreeMap<SessionKey, Presence>,
    pub bindings: BTreeMap<String, ProcessBinding>,
    pub retired_owners: BTreeMap<String, Vec<RetiredProcessOwner>>,
    pub retired_unbound: BTreeMap<UnboundRetiredKey, RetiredUnboundSession>,
    pub retired_unbound_order: VecDeque<UnboundRetiredKey>,
    pub retired_interactions:
        BTreeMap<RetiredInteractionsKey, (BTreeMap<ExactRequestKey, ExactRequestFact>, i64)>,
    pub retired_interactions_order: VecDeque<RetiredInteractionsKey>,
    pub ended_sessions: BTreeMap<String, String>,
    pub ended_sessions_order: VecDeque<String>,
    pub suppressed_stops: BTreeMap<SessionKey, SequenceFence>,
    pub suppressed_stops_order: VecDeque<SessionKey>,
    pub cold_background: BTreeMap<ColdActivityKey, BackgroundActivityFact>,
    pub incomplete_bg_sessions: BTreeSet<BgSessionKey>,
    pub bg_evidence_capacity_reached: bool,
    pub delegations: BTreeMap<SessionKey, DelegationLink>,
    pub active_delegated_models: BTreeMap<SessionKey, Vec<DelegatedModel>>,
    pub presentations: BTreeMap<SessionKey, ConversationPresentation>,
    pub projects: BTreeMap<String, ProjectEntry>,
    pub watcher_leases: BTreeMap<String, i64>,
    pub receipts: ReceiptBook,
    pub missed_tasks_incomplete: bool,
    pub can_defer_settle: bool,
    pub representative_seq: u64,
    pub dismissed_agents: BTreeSet<String>,
    pub tool_info: ToolInfoMap,
    pub commit_seed: String,
    gen_counter: u64,
}

impl Default for CoreStore {
    fn default() -> Self {
        Self::new(MAX_SESSIONS)
    }
}

impl CoreStore {
    pub fn new(capacity: usize) -> Self {
        let mut store = Self {
            capacity,
            sessions: BTreeMap::new(),
            presence: BTreeMap::new(),
            bindings: BTreeMap::new(),
            retired_owners: BTreeMap::new(),
            retired_unbound: BTreeMap::new(),
            retired_unbound_order: VecDeque::new(),
            retired_interactions: BTreeMap::new(),
            retired_interactions_order: VecDeque::new(),
            ended_sessions: BTreeMap::new(),
            ended_sessions_order: VecDeque::new(),
            suppressed_stops: BTreeMap::new(),
            suppressed_stops_order: VecDeque::new(),
            cold_background: BTreeMap::new(),
            incomplete_bg_sessions: BTreeSet::new(),
            bg_evidence_capacity_reached: false,
            delegations: BTreeMap::new(),
            active_delegated_models: BTreeMap::new(),
            presentations: BTreeMap::new(),
            projects: BTreeMap::new(),
            watcher_leases: BTreeMap::new(),
            receipts: ReceiptBook::default(),
            missed_tasks_incomplete: false,
            can_defer_settle: true,
            representative_seq: 0,
            dismissed_agents: BTreeSet::new(),
            tool_info: ToolInfoMap::default(),
            commit_seed: "seed-0".to_owned(),
            gen_counter: 0,
        };
        store.sync_tool_info(&ToolRegistry::new());
        store
    }

    pub fn sync_tool_info(&mut self, registry: &ToolRegistry) {
        let mut map = BTreeMap::new();
        for desc in registry.list() {
            let info = (desc.id.clone(), desc.display_name.clone(), desc.short_label.clone());
            map.insert(desc.id.clone(), info.clone());
            for alias in desc.aliases {
                map.insert(alias, info.clone());
            }
        }
        self.tool_info = ToolInfoMap(map);
    }

    pub fn signal_context(&self) -> SignalContext<'_> {
        SignalContext {
            bindings: &self.bindings,
            incomplete_bg_sessions: &self.incomplete_bg_sessions,
            bg_evidence_capacity_reached: self.bg_evidence_capacity_reached,
            tool_info: &self.tool_info,
        }
    }

    pub fn live_count(&self) -> usize {
        self.sessions.len()
            + self
                .presence
                .keys()
                .filter(|k| !self.sessions.contains_key(*k))
                .count()
    }

    pub fn total_pending_turns(&self) -> usize {
        self.sessions.values().map(|s| s.execution.pending.len()).sum()
    }

    pub fn total_background_activities(&self) -> usize {
        self.cold_background.len()
            + self
                .sessions
                .values()
                .map(|s| s.background.activities.len())
                .sum::<usize>()
    }

    pub fn is_dismissed(&self, agent: &str) -> bool {
        let canonical = self.tool_info.canonical_id(agent);
        self.dismissed_agents.contains(canonical)
    }

    pub fn has_active_delegated_model(&self, parent_key: &str) -> bool {
        self.active_delegated_models
            .get(parent_key)
            .is_some_and(|v| !v.is_empty())
    }

    pub fn is_lease_healthy(&self, lease: Option<&str>, now_ms: i64) -> bool {
        let Some(lease) = lease else {
            return false;
        };
        self.watcher_leases
            .get(lease)
            .is_some_and(|&at| now_ms - at >= 0 && now_ms - at <= CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS)
    }

    pub fn gen_for(&self, salt: &str) -> String {
        let digest = sha256_hex(format!("{}:{}:{}", self.commit_seed, self.gen_counter, salt).as_bytes());
        digest[..32].to_owned()
    }

    pub fn advance_commit_seed(&mut self, seed: impl Into<String>) {
        self.gen_counter = self.gen_counter.saturating_add(1);
        self.commit_seed = seed.into();
    }

    pub fn capacity_sub_reasons(&self, now_ms: i64) -> Vec<crate::health::CapacitySubReason> {
        collect_capacity_sub_reasons(
            self.missed_tasks_incomplete,
            self.receipts.is_replay_capacity_reached(now_ms),
            self.bg_evidence_capacity_reached,
            &self.incomplete_bg_sessions,
            &self.bindings,
            &self.sessions,
            now_ms,
        )
    }

    pub fn observe_watcher_lease(&mut self, lease: impl Into<String>, now_ms: i64) {
        self.watcher_leases.insert(lease.into(), now_ms);
    }

    /// Purge all cached presentation metadata (titles & parent lineage) for a host whose
    /// conversation-metadata consent was revoked while the host itself stays active.
    pub fn clear_host_presentations(&mut self, canonical_agent: &str) -> bool {
        let matches_agent = |a: &str| self.tool_info.canonical_id(a) == canonical_agent || a == canonical_agent;
        let before = self.presentations.len();
        let sessions = &self.sessions;
        self.presentations.retain(|k, _| {
            sessions
                .get(k)
                .is_some_and(|s| !matches_agent(&s.agent))
        });
        self.presentations.len() != before
    }

    /// Immediately retire watcher/DB-recovered sessions and strip DB-only enrichments for a
    /// retained host whose underlying local-database read consent was revoked,
    /// while preserving genuine Hook-owned execution state:
    /// - Pure DB-originated sessions (`!is_extension && !has_lifecycle_hook`) are retired
    ///   unconditionally, even if desktop jump/read receipt later overwrote `owner_via` to `Desktop`.
    /// - Hybrid Hook sessions (`has_lifecycle_hook == true`) keep their Hook session while:
    ///   - removing only `from_watcher == true` attention requests (preserving real Hook approvals),
    ///   - stripping DB-backfilled replies (`reply.backfill`) and DB `sidebar_project_id`,
    ///   - reconciling workspace back to `hook_workspace` (or host `unlinked_project_id`) and
    ///     ensuring `self.projects` contains the target `ProjectEntry` before pruning.
    pub fn retire_host_watcher_recovered_sessions(
        &mut self,
        canonical_agent: &str,
        now_ms: i64,
    ) -> bool {
        let matches_agent = |a: &str| self.tool_info.canonical_id(a) == canonical_agent || a == canonical_agent;
        let mut changed = false;

        // 1. Retire every non-extension session that was NEVER established by a real Hook
        //    (immune to `owner_via` being rewritten by `EventVia::Desktop` read receipts).
        let pure_db_keys: Vec<SessionKey> = self
            .sessions
            .iter()
            .filter(|(_, s)| matches_agent(&s.agent) && !s.is_extension && !s.has_lifecycle_hook)
            .map(|(k, _)| k.clone())
            .collect();
        for k in &pure_db_keys {
            self.sessions.remove(k);
            self.presentations.remove(k);
            self.delegations.remove(k);
            self.suppressed_stops.remove(k);
            self.active_delegated_models.remove(k);
            self.receipts.clear_reconcile(k);
            changed = true;
        }
        if !pure_db_keys.is_empty() {
            self.suppressed_stops_order
                .retain(|k| self.suppressed_stops.contains_key(k));
        }

        // 2. Strip DB-only enrichments on surviving hybrid Hook sessions.
        let unlinked_pid = crate::hosts::builtin_host_by_id(canonical_agent)
            .map(|spec| spec.unlinked_project_id.to_owned())
            .unwrap_or_else(|| format!("{canonical_agent}-unlinked"));
        let mut rekeyed_sessions: Vec<(SessionKey, Session)> = Vec::new();
        let mut clear_pres_keys: Vec<SessionKey> = Vec::new();
        let mut reconcile_project_updates: Vec<(SessionKey, String)> = Vec::new();
        let mut rotate_gen_keys: Vec<(SessionKey, bool)> = Vec::new();

        let clear_watcher_only_overflow = |reqs: &mut crate::model::RequestState| -> bool {
            if reqs.overflow && !reqs.hook_overflow {
                let open = crate::interactions::count_open_requests(reqs);
                let resolved = reqs.exact.values().filter(|f| f.resolved_ts.is_some()).count();
                if open <= crate::limits::MAX_OPEN_REQUESTS
                    && resolved <= crate::limits::MAX_EXACT_REQUESTS
                {
                    reqs.overflow = false;
                    return true;
                }
            }
            false
        };

        for (k, s) in &mut self.sessions {
            if !matches_agent(&s.agent) || s.is_extension {
                continue;
            }
            let mut session_mutated = false;
            let mut project_changed = false;
            let mut rekeyed = false;

            // Remove ONLY watcher-originated requests (`from_watcher == true`) and
            // ALWAYS evaluate `clear_watcher_only_overflow` unconditionally (never short-circuit
            // after `retain` removes entries!).
            let exact_before = s.execution.current.requests.exact.len();
            let uncertain_before = s.execution.current.requests.uncertain.len();
            s.execution.current.requests.exact.retain(|_, f| !f.from_watcher);
            s.execution.current.requests.uncertain.retain(|_, f| !f.from_watcher);
            let cur_overflow_cleared =
                clear_watcher_only_overflow(&mut s.execution.current.requests);
            if s.execution.current.requests.exact.len() != exact_before
                || s.execution.current.requests.uncertain.len() != uncertain_before
                || cur_overflow_cleared
            {
                session_mutated = true;
            }
            for pending in s.execution.pending.values_mut() {
                let pb_ex = pending.turn.requests.exact.len();
                let pb_un = pending.turn.requests.uncertain.len();
                pending.turn.requests.exact.retain(|_, f| !f.from_watcher);
                pending.turn.requests.uncertain.retain(|_, f| !f.from_watcher);
                let pb_overflow_cleared = clear_watcher_only_overflow(&mut pending.turn.requests);
                if pending.turn.requests.exact.len() != pb_ex
                    || pending.turn.requests.uncertain.len() != pb_un
                    || pb_overflow_cleared
                {
                    session_mutated = true;
                }
                if pending.turn.latest_ts != pending.turn.hook_latest_ts {
                    pending.turn.latest_ts = pending.turn.hook_latest_ts.clone();
                    session_mutated = true;
                }
            }
            if s.execution.current.latest_ts != s.execution.current.hook_latest_ts {
                s.execution.current.latest_ts = s.execution.current.hook_latest_ts.clone();
                session_mutated = true;
            }

            if s.execution
                .current
                .reply
                .as_ref()
                .is_some_and(|r| r.backfill)
            {
                s.execution.current.reply = None;
                if s.execution.current.began_at.is_none()
                    && s.execution.current.resumed_at.is_none()
                    && s.execution.current.failed.is_none()
                    && s.execution.current.idle.is_none()
                    && s.execution.current.requests.exact.is_empty()
                    && s.execution.current.requests.uncertain.is_empty()
                {
                    s.execution.current.idle = Some(IdleFact {
                        ts: crate::time_util::format_iso_ms(now_ms),
                        seq: s.execution.current.next_seq,
                    });
                }
                session_mutated = true;
            }
            if s.location.sidebar_project_id.take().is_some() {
                session_mutated = true;
            }

            // Reconcile workspace strictly against explicit Hook evidence
            // (`hook_workspace`, or host `unlinked_project_id`), comparing project_id,
            // project_name, cwd, AND authoritative so DB metadata on a shared project_id is
            // scrubbed cleanly when no surviving authorized source provides it.
            let (target_pid, target_name, target_cwd, needs_ws_restore) =
                match s.hook_workspace.as_ref() {
                    Some((pid, name, cwd)) => (
                        pid.clone(),
                        name.clone(),
                        cwd.clone(),
                        s.location.project_id != *pid
                            || s.location.project_name != *name
                            || s.location.cwd != *cwd
                            || s.location.authoritative,
                    ),
                    None => (
                        unlinked_pid.clone(),
                        "未关联项目".to_owned(),
                        String::new(),
                        s.location.project_id != unlinked_pid
                            || s.location.project_name != "未关联项目"
                            || !s.location.cwd.is_empty()
                            || s.location.authoritative,
                    ),
                };
            if needs_ws_restore {
                project_changed = s.location.project_id != target_pid;
                s.location.project_id = target_pid.clone();
                s.location.project_name = target_name;
                s.location.cwd = target_cwd;
                s.location.authoritative = false;
                s.explicit_project_name = s
                    .hook_workspace
                    .as_ref()
                    .filter(|(p, n, _)| p == &target_pid && !n.is_empty() && n != p)
                    .map(|(_, n, _)| n.clone());
                if project_changed {
                    let new_key = session_key(&s.agent, &s.task_id, &s.location.project_id);
                    if new_key != *k {
                        let mut moved = s.clone();
                        moved.key = new_key;
                        rekeyed_sessions.push((k.clone(), moved));
                        rekeyed = true;
                    } else {
                        clear_pres_keys.push(k.clone());
                        reconcile_project_updates.push((k.clone(), target_pid.clone()));
                    }
                }
                session_mutated = true;
            }

            if session_mutated {
                changed = true;
                if !rekeyed {
                    rotate_gen_keys.push((k.clone(), project_changed));
                }
            }
        }
        for (k, project_changed) in rotate_gen_keys {
            let new_gen = self.gen_for(&format!("revoke-db:{k}"));
            let new_sgen = project_changed.then(|| self.gen_for(&format!("revoke-dbsg:{k}")));
            if let Some(s) = self.sessions.get_mut(&k) {
                s.generation = new_gen;
                if let Some(sg) = new_sgen {
                    s.session_generation = sg;
                }
            }
        }
        for (k, pid) in reconcile_project_updates {
            self.receipts.update_reconcile_project(&k, &pid);
        }
        for k in clear_pres_keys {
            self.presentations.remove(&k);
        }
        for (old_k, mut moved) in rekeyed_sessions {
            moved.generation = self.gen_for(&format!("revoke-db:{}", moved.key));
            moved.session_generation = self.gen_for(&format!("revoke-dbsg:{}", moved.key));
            self.sessions.remove(&old_k);
            self.presentations.remove(&old_k);
            self.delegations.remove(&old_k);
            self.suppressed_stops.remove(&old_k);
            self.active_delegated_models.remove(&old_k);
            self.receipts.clear_reconcile(&old_k);
            self.sessions.insert(moved.key.clone(), moved);
        }
        self.suppressed_stops_order
            .retain(|k| self.suppressed_stops.contains_key(k));

        let surviving_host_projects: BTreeSet<String> = self
            .sessions
            .values()
            .filter(|s| matches_agent(&s.agent))
            .map(|s| s.location.project_id.clone())
            .chain(
                self.presence
                    .values()
                    .filter(|p| matches_agent(&p.agent))
                    .map(|p| p.project_id.clone()),
            )
            .collect();
        let live_session_keys: BTreeSet<SessionKey> = self.sessions.keys().cloned().collect();
        let live_hook_identities: BTreeSet<(crate::types::EventPlatform, String, String, String)> =
            self.sessions
                .values()
                .filter(|s| matches_agent(&s.agent) && (s.has_lifecycle_hook || s.is_extension))
                .map(|s| {
                    (
                        s.platform,
                        s.agent.clone(),
                        s.location.project_id.clone(),
                        s.task_id.clone(),
                    )
                })
                .collect();
        self.receipts.scrub_revoked_db_projects(
            matches_agent,
            &surviving_host_projects,
            &live_session_keys,
            &live_hook_identities,
        );
        // Recompute ALL project entries strictly from independent
        // field-level authorized evidence (even if the revoked DB session already exited before
        // revocation!), and sync EVERY surviving session/presence display name on those projects.
        if self.recompute_all_projects_from_authorized_sources() {
            changed = true;
        }
        changed
    }

    /// Recomputes every `ProjectEntry` strictly from field-level independent authorized sources:
    /// - Project name: Hook `hook_workspace` name (for Hook sessions), `explicit_project_name`
    ///   (for extensions, surviving authorized non-Hook sessions, and presences — NEVER inherited
    ///   `store.projects` display names!).
    /// - Repo path (`cwd`): Hook `hook_workspace` cwd (for Hook sessions), `location.cwd` (for
    ///   non-Hook sessions), and `presence.cwd` (for presences).
    ///
    /// Also prunes orphaned projects and syncs display names on all surviving sessions/presences
    /// whose own display name was inherited from `store.projects`.
    fn recompute_all_projects_from_authorized_sources(&mut self) -> bool {
        fn authorized_session_ws<'a>(s: &'a Session, pid: &str) -> (&'a str, &'a str) {
            if !s.is_extension && s.has_lifecycle_hook {
                match s.hook_workspace.as_ref() {
                    Some((hpid, hname, hcwd)) if hpid == pid => (hname.as_str(), hcwd.as_str()),
                    _ => ("", ""),
                }
            } else {
                (
                    s.explicit_project_name.as_deref().unwrap_or(""),
                    s.location.cwd.as_str(),
                )
            }
        }
        let mut changed = false;
        let all_pids: BTreeSet<String> = self
            .projects
            .keys()
            .cloned()
            .chain(self.sessions.values().map(|s| s.location.project_id.clone()))
            .chain(self.presence.values().map(|p| p.project_id.clone()))
            .collect();
        for pid in all_pids {
            let has_survivor = self.sessions.values().any(|s| s.location.project_id == pid)
                || self.presence.values().any(|p| p.project_id == pid);
            if !has_survivor {
                if self.projects.remove(&pid).is_some() {
                    changed = true;
                }
                continue;
            }
            let recomputed = if crate::hosts::is_unlinked_project_id(&pid) {
                ProjectEntry {
                    project_id: pid.clone(),
                    project_name: "未关联项目".to_owned(),
                    repo_path: None,
                }
            } else if crate::hosts::is_reserved_presence_project_id(&pid) {
                let best_name = self
                    .presence
                    .values()
                    .filter(|p| p.project_id == pid)
                    .map(|p| p.project_name.as_str())
                    .find(|n| !n.is_empty())
                    .unwrap_or(&pid)
                    .to_owned();
                ProjectEntry {
                    project_id: pid.clone(),
                    project_name: best_name,
                    repo_path: None,
                }
            } else {
                let best_name = self
                    .sessions
                    .values()
                    .filter(|s| s.location.project_id == pid)
                    .map(|s| authorized_session_ws(s, &pid).0)
                    .chain(
                        self.presence
                            .values()
                            .filter(|p| p.project_id == pid)
                            .filter_map(|p| p.explicit_project_name.as_deref()),
                    )
                    .find(|name| !name.is_empty() && *name != pid)
                    .unwrap_or(&pid)
                    .to_owned();
                let best_repo_path = self
                    .sessions
                    .values()
                    .filter(|s| s.location.project_id == pid)
                    .map(|s| authorized_session_ws(s, &pid).1)
                    .chain(
                        self.presence
                            .values()
                            .filter(|p| p.project_id == pid)
                            .map(|p| p.cwd.as_str()),
                    )
                    .find(|cwd| !cwd.is_empty())
                    .map(str::to_owned);
                ProjectEntry {
                    project_id: pid.clone(),
                    project_name: best_name,
                    repo_path: best_repo_path,
                }
            };
            for s in self.sessions.values_mut() {
                if s.location.project_id == pid && s.location.project_name != recomputed.project_name
                {
                    s.location.project_name = recomputed.project_name.clone();
                    changed = true;
                }
            }
            for p in self.presence.values_mut() {
                if p.project_id == pid && p.project_name != recomputed.project_name {
                    p.project_name = recomputed.project_name.clone();
                    changed = true;
                }
            }
            if self.projects.get(&pid) != Some(&recomputed) {
                self.projects.insert(pid, recomputed);
                changed = true;
            }
        }
        changed
    }

    /// Purge all runtime state owned by a revoked host without affecting any other host.
    pub fn revoke_host_state(&mut self, canonical_agent: &str) {
        if let Some(spec) = crate::hosts::builtin_host_by_id(canonical_agent) {
            self.watcher_leases.remove(spec.lane.macos_watcher_lease());
        }
        let matches_agent = |a: &str| self.tool_info.canonical_id(a) == canonical_agent || a == canonical_agent;
        let removed_sessions: Vec<SessionKey> = self
            .sessions
            .iter()
            .filter(|(_, s)| matches_agent(&s.agent))
            .map(|(k, _)| k.clone())
            .collect();
        for k in &removed_sessions {
            self.sessions.remove(k);
            self.presentations.remove(k);
            self.delegations.remove(k);
            self.suppressed_stops.remove(k);
            self.active_delegated_models.remove(k);
            self.receipts.clear_reconcile(k);
        }
        let removed_pres: Vec<SessionKey> = self
            .presence
            .iter()
            .filter(|(_, p)| matches_agent(&p.agent))
            .map(|(k, _)| k.clone())
            .collect();
        for k in &removed_pres {
            self.presence.remove(k);
            self.delegations.remove(k);
        }
        self.bindings.retain(|_, b| !matches_agent(&b.agent));
        self.retired_owners.retain(|_, list| {
            list.retain(|r| !matches_agent(&r.agent));
            !list.is_empty()
        });
        self.retired_unbound.retain(|_, u| !matches_agent(&u.agent));
        self.retired_unbound_order
            .retain(|k| self.retired_unbound.contains_key(k));
        // Purge ALL suppressed_stops (including orphaned entries detached from live sessions)
        // and retired_interactions owned by the revoked host so re-authorizing starts clean.
        self.suppressed_stops
            .retain(|k, _| !session_key_agent(k).is_some_and(|a| matches_agent(&a)));
        self.suppressed_stops_order
            .retain(|k| self.suppressed_stops.contains_key(k));
        self.retired_interactions
            .retain(|k, _| !matches_agent(&k.agent));
        self.retired_interactions_order
            .retain(|k| self.retired_interactions.contains_key(k));
        self.cold_background.retain(|_, act| !matches_agent(&act.agent));
        self.incomplete_bg_sessions
            .retain(|k| !matches_agent(&k.agent));
        // Re-evaluate global background-evidence overflow latch after purging revoked host.
        if self.bg_evidence_capacity_reached
            && self.incomplete_bg_sessions.is_empty()
            && self.total_background_activities() < MAX_BACKGROUND_ACTIVITIES
        {
            self.bg_evidence_capacity_reached = false;
        }
        self.delegations
            .retain(|_, link| !matches_agent(&link.child_agent) && !matches_agent(&link.parent_agent));
        self.receipts.revoke_host(matches_agent);
        self.recompute_all_projects_from_authorized_sources();
    }

    pub fn apply_changes(&mut self, changes: StateChanges, now_ms: i64) -> Vec<SessionKey> {
        let mut released_delegated_owners = Vec::new();
        let mut affected: BTreeMap<SessionKey, Option<(String, EventPlatform)>> = BTreeMap::new();
        let mut touched_projects: BTreeSet<String> = BTreeSet::new();

        let track = |k: &SessionKey,
                     sessions: &BTreeMap<SessionKey, Session>,
                     presence: &BTreeMap<SessionKey, Presence>,
                     affected: &mut BTreeMap<SessionKey, Option<(String, EventPlatform)>>,
                     touched: &mut BTreeSet<String>| {
            if let Some(ps) = sessions.get(k) {
                touched.insert(ps.location.project_id.clone());
                affected.entry(k.clone()).or_insert_with(|| Some((ps.location.project_id.clone(), ps.platform)));
            } else if let Some(pp) = presence.get(k) {
                touched.insert(pp.project_id.clone());
                affected.entry(k.clone()).or_insert_with(|| Some((pp.project_id.clone(), pp.platform)));
            } else {
                affected.entry(k.clone()).or_insert(None);
            }
        };

        for lease in changes.remove_expired_leases {
            self.watcher_leases.remove(&lease);
        }
        for k in changes.remove_sessions {
            track(&k, &self.sessions, &self.presence, &mut affected, &mut touched_projects);
            self.sessions.remove(&k);
            self.presentations.remove(&k);
            self.delegations.remove(&k);
        }
        for k in changes.remove_presences {
            track(&k, &self.sessions, &self.presence, &mut affected, &mut touched_projects);
            self.presence.remove(&k);
            if !self.sessions.contains_key(&k) {
                self.delegations.remove(&k);
            }
        }
        for s in changes.upsert_sessions {
            track(&s.key, &self.sessions, &self.presence, &mut affected, &mut touched_projects);
            if let Some(prev) = self.sessions.get(&s.key)
                && (prev.session_generation != s.session_generation
                    || prev.location.presentation_host != s.location.presentation_host)
            {
                self.presentations.remove(&s.key);
            }
            if s.representative_seq > self.representative_seq {
                self.representative_seq = s.representative_seq;
            }
            touched_projects.insert(s.location.project_id.clone());
            self.sessions.insert(s.key.clone(), s);
        }
        for p in changes.upsert_presences {
            track(&p.key, &self.sessions, &self.presence, &mut affected, &mut touched_projects);
            touched_projects.insert(p.project_id.clone());
            self.presence.insert(p.key.clone(), p);
        }
        for proj in changes.upsert_projects {
            let prev_path = self.projects.get(&proj.project_id).and_then(|p| p.repo_path.clone());
            self.projects.insert(
                proj.project_id.clone(),
                ProjectEntry {
                    project_id: proj.project_id,
                    project_name: proj.project_name,
                    repo_path: proj.repo_path.filter(|s| !s.is_empty()).or(prev_path),
                },
            );
        }
        for pid in changes.remove_bindings {
            self.bindings.remove(&pid);
        }
        for b in changes.upsert_bindings {
            self.bindings.insert(b.process_id.clone(), b);
        }
        for pid in changes.remove_retired_owners {
            self.retired_owners.remove(&pid);
        }
        for (pid, list) in changes.set_retired_owners {
            self.retired_owners.insert(pid, list);
        }
        for (pid, owner) in changes.retire_process_owners {
            let entry = self.retired_owners.entry(pid).or_default();
            if entry.len() < MAX_RETIRED_OWNERS_PER_PROCESS
                && !entry.iter().any(|r| r.session_task_id == owner.session_task_id)
            {
                for r in entry.iter_mut() {
                    r.observed_at_ms = now_ms;
                }
                entry.push(owner);
            }
        }
        for (agent, task_id, platform, tty, opt_pid) in changes.unretire_process_owners {
            let pids: Vec<String> = match opt_pid {
                Some(p) => vec![p],
                None => self.retired_owners.keys().cloned().collect(),
            };
            for pid in pids {
                if let Some(list) = self.retired_owners.get_mut(&pid) {
                    list.retain(|r| {
                        !(r.agent == agent
                            && r.session_task_id == task_id
                            && r.platform == platform
                            && r.tty == tty)
                    });
                    if list.is_empty() {
                        self.retired_owners.remove(&pid);
                    }
                }
            }
        }
        for k in changes.prune_retired_unbound {
            self.retired_unbound.remove(&k);
            self.retired_unbound_order.retain(|x| x != &k);
        }
        for u in changes.retire_unbound {
            let k = crate::owner::unbound_retired_key(u.platform, &u.agent, &u.task_id);
            lru_insert(
                &mut self.retired_unbound,
                &mut self.retired_unbound_order,
                k,
                u,
                MAX_RETIRED_UNBOUND_SESSIONS,
            );
        }
        for (platform, agent, task_id, resumed_ts) in changes.resume_unbound {
            let k = crate::owner::unbound_retired_key(platform, &agent, &task_id);
            if let Some(mut prev) = self.retired_unbound.remove(&k) {
                let ts = match prev.resumed_at_ts.as_deref() {
                    Some(old) if old > resumed_ts.as_str() => old.to_owned(),
                    _ => resumed_ts,
                };
                prev.resumed_at_ts = Some(ts);
                prev.observed_at_ms = now_ms;
                self.retired_unbound_order.retain(|x| x != &k);
                self.retired_unbound.insert(k.clone(), prev);
                self.retired_unbound_order.push_back(k);
            }
        }
        for k in changes.prune_retired_interactions {
            self.retired_interactions.remove(&k);
            self.retired_interactions_order.retain(|x| x != &k);
        }
        for (platform, agent, task_id) in changes.clear_retired_interactions_for {
            let keys: Vec<RetiredInteractionsKey> = self
                .retired_interactions
                .keys()
                .filter(|k| k.platform == platform && k.agent == agent && k.task_id == task_id)
                .cloned()
                .collect();
            for k in keys {
                self.retired_interactions.remove(&k);
                self.retired_interactions_order.retain(|x| x != &k);
            }
        }
        for (k, exact, at) in changes.remember_retired_interactions {
            lru_insert(
                &mut self.retired_interactions,
                &mut self.retired_interactions_order,
                k,
                (exact, at),
                MAX_RETIRED_TURN_INTERACTIONS,
            );
        }
        if let Some((task_id, ts)) = changes.set_ended_session {
            lru_insert(
                &mut self.ended_sessions,
                &mut self.ended_sessions_order,
                task_id,
                ts,
                self.capacity,
            );
        }
        if let Some(k) = changes.clear_suppressed_stop {
            self.suppressed_stops.remove(&k);
            self.suppressed_stops_order.retain(|x| x != &k);
        }
        if let Some((k, fence)) = changes.set_suppressed_stop {
            lru_insert(
                &mut self.suppressed_stops,
                &mut self.suppressed_stops_order,
                k,
                fence,
                self.capacity,
            );
        }
        for k in changes.remove_cold_background {
            self.cold_background.remove(&k);
        }
        for (k, fact) in changes.upsert_cold_background {
            self.cold_background.insert(k, fact);
        }
        if let Some(id) = changes.add_incomplete_bg_session {
            self.incomplete_bg_sessions.insert(id);
        }
        for id in changes.remove_incomplete_bg_sessions {
            self.incomplete_bg_sessions.remove(&id);
        }
        if changes.set_bg_capacity_reached {
            self.bg_evidence_capacity_reached = true;
        }
        for d in changes.upsert_delegations {
            self.delegations.insert(d.child_key.clone(), d);
        }
        if let Some((k, entry)) = changes.set_presentation {
            match entry {
                Some(e) => {
                    self.presentations.insert(k, e);
                }
                None => {
                    self.presentations.remove(&k);
                }
            }
        }
        if let Some((k, pid)) = changes.update_reconcile_project {
            self.receipts.update_reconcile_project(&k, &pid);
        }
        for k in changes.clear_reconcile_receipts {
            self.receipts.clear_reconcile(&k);
        }
        for rec in changes.record_receipts {
            let pid = rec
                .project_id
                .as_deref()
                .or_else(|| rec.reconcile.as_ref().map(|r| r.project_id.as_str()))
                .unwrap_or("");
            let sk = crate::model::session_key(&rec.agent, &rec.task_id, pid);
            let sessions_ref = &self.sessions;
            let leases_ref = &self.watcher_leases;
            self.receipts.record(
                sk,
                rec,
                now_ms,
                |k| sessions_ref.contains_key(k),
                |l| {
                    l.and_then(|name| leases_ref.get(name))
                        .is_some_and(|&at| now_ms - at >= 0 && now_ms - at <= CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS)
                },
            );
        }
        if changes.prune_receipts {
            let sessions_ref = &self.sessions;
            let leases_ref = &self.watcher_leases;
            self.receipts.prune(
                now_ms,
                |k| sessions_ref.contains_key(k),
                |l| {
                    l.and_then(|name| leases_ref.get(name))
                        .is_some_and(|&at| now_ms - at >= 0 && now_ms - at <= CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS)
                },
            );
        }

        for pid in touched_projects {
            let alive = self.sessions.values().any(|s| s.location.project_id == pid)
                || self.presence.values().any(|p| p.project_id == pid);
            if !alive {
                self.projects.remove(&pid);
            }
        }

        for (k, prev_row) in affected {
            let (upserts, release_models) = crate::delegation::reconcile_delegation_links(
                self,
                &k,
                prev_row.as_ref().map(|(pid, plat)| (pid.as_str(), *plat)),
                changes.new_turn_for_delegation.as_deref() == Some(k.as_str()),
                now_ms,
            );
            for rel in release_models {
                self.active_delegated_models.remove(&rel);
                released_delegated_owners.push(rel);
            }
            for d in upserts {
                self.delegations.insert(d.child_key.clone(), d);
            }
        }
        released_delegated_owners
    }

    pub fn derived_signal(&self, session: &Session, now_ms: i64) -> crate::signal::DerivedSignal {
        let ctx = self.signal_context();
        derive_signal(session, Some(&ctx), now_ms)
    }

    pub fn derived_signal_excluding_bg(
        &self,
        session: &Session,
        exclude: &BgSessionKey,
        now_ms: i64,
    ) -> crate::signal::DerivedSignal {
        let session_bg_id = bg_session_id(&session.task_id, &session.agent, session.platform);
        let bg_cap = session.supports_background
            && (self.bg_evidence_capacity_reached
                || (&session_bg_id != exclude
                    && self.incomplete_bg_sessions.contains(&session_bg_id)));
        derive_turn_facts_signal(
            &session.execution.current,
            &session.agent,
            session.owner.epoch,
            &self.tool_info,
            has_active_background_work(session),
            bg_cap,
            is_switch_capacity_reached(session, &self.bindings),
            session_has_unresolved_overflow(session, now_ms),
        )
    }
}
