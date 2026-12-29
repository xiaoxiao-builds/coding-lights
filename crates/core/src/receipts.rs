use crate::limits::{COMPLETION_REPLAY_TTL_MS, MAX_COMPLETION_REPLAYS, MAX_RECONCILE_RECEIPTS};
use crate::model::{ReceiptRecord, RecordReceiptInput, SessionKey};
use crate::types::{
    ClientSurface, EventPlatform, CURRENT_STATE_LIVENESS_TIMEOUT_MS, DESKTOP_DORMANT_RETENTION_MS,
};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct ReplayKey {
    platform: EventPlatform,
    agent: String,
    task_id: String,
    completion_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum LocalStampKey {
    Turn {
        platform: EventPlatform,
        agent: String,
        project_id: String,
        task_id: String,
        turn_id: String,
    },
    Stamp {
        platform: EventPlatform,
        agent: String,
        project_id: String,
        task_id: String,
        surface: String,
        tty: String,
        stamp: String,
    },
}

fn replay_key(platform: EventPlatform, agent: &str, task_id: &str, completion_id: &str) -> ReplayKey {
    ReplayKey {
        platform,
        agent: agent.to_owned(),
        task_id: task_id.to_owned(),
        completion_id: completion_id.to_owned(),
    }
}

fn local_turn_key(
    platform: EventPlatform,
    agent: &str,
    project_id: &str,
    task_id: &str,
    turn_id: &str,
) -> LocalStampKey {
    LocalStampKey::Turn {
        platform,
        agent: agent.to_owned(),
        project_id: project_id.to_owned(),
        task_id: task_id.to_owned(),
        turn_id: turn_id.to_owned(),
    }
}

fn local_stamp_key(
    platform: EventPlatform,
    agent: &str,
    project_id: &str,
    task_id: &str,
    surface: Option<&str>,
    tty: Option<&str>,
    stamp: &str,
) -> LocalStampKey {
    LocalStampKey::Stamp {
        platform,
        agent: agent.to_owned(),
        project_id: project_id.to_owned(),
        task_id: task_id.to_owned(),
        surface: surface.unwrap_or("").to_owned(),
        tty: tty.unwrap_or("").to_owned(),
        stamp: stamp.to_owned(),
    }
}

#[derive(Debug, Clone, Default)]
pub struct ReceiptBook {
    reconcile: BTreeMap<SessionKey, ReceiptRecord>,
    replay: BTreeMap<ReplayKey, ReceiptRecord>,
    replay_order: VecDeque<ReplayKey>,
    local_stamps: BTreeMap<LocalStampKey, i64>,
    local_stamp_order: VecDeque<LocalStampKey>,
    replay_capacity_reached_by_agent: BTreeMap<String, i64>,
}

impl ReceiptBook {
    pub fn reconcile_size(&self) -> usize {
        self.reconcile.len()
    }

    pub fn replay_size(&self) -> usize {
        self.replay.len()
    }

    pub fn is_replay_capacity_reached(&self, now_ms: i64) -> bool {
        if self.replay_capacity_reached_by_agent.is_empty() {
            return false;
        }
        let any_within_ttl = self
            .replay_capacity_reached_by_agent
            .values()
            .any(|&at| now_ms - at <= COMPLETION_REPLAY_TTL_MS);
        if any_within_ttl {
            return true;
        }
        let live = self.replay.values().filter(|r| now_ms <= r.expires_at_ms).count();
        live >= MAX_COMPLETION_REPLAYS
    }

    pub fn get_reconcile(&self, key: &str) -> Option<&ReceiptRecord> {
        self.reconcile.get(key)
    }

    pub fn reconcile_values(&self) -> impl Iterator<Item = &ReceiptRecord> {
        self.reconcile.values()
    }

    pub fn has_exact_replay(
        &self,
        platform: EventPlatform,
        agent: &str,
        task_id: &str,
        completion_id: &str,
        now_ms: i64,
    ) -> bool {
        self.replay
            .get(&replay_key(platform, agent, task_id, completion_id))
            .is_some_and(|rec| now_ms <= rec.expires_at_ms)
    }

    pub fn find_replay_reconcile(
        &self,
        platform: EventPlatform,
        agent: &str,
        task_id: &str,
        completion_id: &str,
    ) -> Option<&ReceiptRecord> {
        if completion_id.is_empty() || task_id == "unknown" {
            return None;
        }
        self.replay
            .get(&replay_key(platform, agent, task_id, completion_id))
            .filter(|rec| rec.reconcile.is_some())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn has_local_stamp(
        &self,
        platform: EventPlatform,
        agent: &str,
        task_id: &str,
        project_id: &str,
        surface: Option<ClientSurface>,
        tty: Option<&str>,
        stamp: Option<&str>,
        turn_id: Option<&str>,
        now_ms: i64,
    ) -> bool {
        if let Some(tid) = turn_id {
            return self
                .local_stamps
                .get(&local_turn_key(platform, agent, project_id, task_id, tid))
                .is_some_and(|&exp| now_ms <= exp);
        }
        let Some(stamp) = stamp else {
            return false;
        };
        self.local_stamps
            .get(&local_stamp_key(
                platform,
                agent,
                project_id,
                task_id,
                surface.map(ClientSurface::as_str),
                tty,
                stamp,
            ))
            .is_some_and(|&exp| now_ms <= exp)
    }

    fn find_evictable_orphan(
        &self,
        has_live_session: impl Fn(&str) -> bool,
        is_lease_healthy: impl Fn(Option<&str>) -> bool,
        now_ms: i64,
    ) -> Option<SessionKey> {
        for (key, rec) in &self.reconcile {
            let Some(ref meta) = rec.reconcile else {
                continue;
            };
            if rec.completion_id.is_none() || has_live_session(key) {
                continue;
            }
            let ret_ms = if meta.completion_observed_at_ms.is_some()
                && is_lease_healthy(rec.watcher_lease.as_deref())
            {
                DESKTOP_DORMANT_RETENTION_MS
            } else {
                CURRENT_STATE_LIVENESS_TIMEOUT_MS
            };
            if now_ms - rec.acknowledged_at_ms >= ret_ms {
                return Some(key.clone());
            }
        }
        None
    }

    pub fn can_accept_reconcile(
        &self,
        key: &str,
        has_live_session: impl Fn(&str) -> bool,
        is_lease_healthy: impl Fn(Option<&str>) -> bool,
        now_ms: i64,
    ) -> bool {
        self.reconcile.contains_key(key)
            || self.reconcile.len() < MAX_RECONCILE_RECEIPTS
            || self
                .find_evictable_orphan(has_live_session, is_lease_healthy, now_ms)
                .is_some()
    }

    pub fn record(
        &mut self,
        session_key: SessionKey,
        input: RecordReceiptInput,
        now_ms: i64,
        has_live_session: impl Fn(&str) -> bool,
        is_lease_healthy: impl Fn(Option<&str>) -> bool,
    ) -> bool {
        let expires_at_ms = now_ms
            + if input.completion_id.is_some() {
                COMPLETION_REPLAY_TTL_MS
            } else {
                DESKTOP_DORMANT_RETENTION_MS + CURRENT_STATE_LIVENESS_TIMEOUT_MS
            };
        let rec = ReceiptRecord {
            platform: input.platform,
            agent: input.agent.clone(),
            task_id: input.task_id.clone(),
            completion_id: input.completion_id.clone(),
            turn_id: input.turn_id.clone(),
            acknowledged_at_ms: now_ms,
            expires_at_ms,
            watcher_lease: input.watcher_lease,
            reconcile: input.reconcile.clone(),
        };
        if input.reconcile.is_some()
            && !self.reconcile.contains_key(&session_key)
            && self.reconcile.len() >= MAX_RECONCILE_RECEIPTS
        {
            let Some(evict) = self.find_evictable_orphan(has_live_session, is_lease_healthy, now_ms) else {
                return false;
            };
            self.clear_reconcile(&evict);
        }
        if let Some(ref cid) = input.completion_id {
            let r_key = replay_key(input.platform, &input.agent, &input.task_id, cid);
            // Never retain project identities in 30-day replay suppression entries;
            // exact replay checks only match `(platform, agent, task_id, completion_id)`.
            let mut replay_rec = rec.clone();
            if let Some(ref mut meta) = replay_rec.reconcile {
                meta.project_id.clear();
            }
            self.replay_order.retain(|k| k != &r_key);
            self.replay.insert(r_key.clone(), replay_rec);
            self.replay_order.push_back(r_key);
            if self.replay.len() > MAX_COMPLETION_REPLAYS {
                self.prune_replay(now_ms);
            }
            while self.replay.len() > MAX_COMPLETION_REPLAYS {
                let Some(oldest) = self.replay_order.pop_front() else {
                    break;
                };
                if let Some(evicted) = self.replay.remove(&oldest)
                    && now_ms <= evicted.expires_at_ms
                {
                    self.replay_capacity_reached_by_agent
                        .insert(evicted.agent, now_ms);
                }
            }
        }
        let pid = input
            .project_id
            .as_deref()
            .or_else(|| input.reconcile.as_ref().map(|r| r.project_id.as_str()))
            .unwrap_or("");
        let mut put_local = |k: LocalStampKey| {
            self.local_stamp_order.retain(|x| x != &k);
            self.local_stamps.insert(k.clone(), now_ms + CURRENT_STATE_LIVENESS_TIMEOUT_MS);
            self.local_stamp_order.push_back(k);
            while self.local_stamps.len() > MAX_RECONCILE_RECEIPTS {
                if let Some(oldest) = self.local_stamp_order.pop_front() {
                    self.local_stamps.remove(&oldest);
                } else {
                    break;
                }
            }
        };
        if let Some(ref tid) = input.turn_id {
            put_local(local_turn_key(input.platform, &input.agent, pid, &input.task_id, tid));
        }
        if let Some(ref stamp) = input.reply_stamp {
            put_local(local_stamp_key(
                input.platform,
                &input.agent,
                pid,
                &input.task_id,
                input.surface.map(ClientSurface::as_str),
                input.tty.as_deref(),
                stamp,
            ));
            if let Some((ref rs, ref rt)) = input.raw_scope {
                put_local(local_stamp_key(
                    input.platform,
                    &input.agent,
                    pid,
                    &input.task_id,
                    Some(rs.as_str()),
                    Some(rt.as_str()),
                    stamp,
                ));
            }
        }
        if input.reconcile.is_some() {
            self.reconcile.insert(session_key, rec);
        }
        true
    }

    pub fn clear_reconcile(&mut self, key: &str) -> bool {
        self.reconcile.remove(key).is_some()
    }

    /// Purge all reconcile, replay, local-stamp receipts, and evicted-capacity alerts owned by
    /// a fully revoked host (preserving other hosts' eviction alerts independently).
    pub fn revoke_host(&mut self, matches_agent: impl Fn(&str) -> bool) {
        self.reconcile.retain(|_, rec| !matches_agent(&rec.agent));
        self.replay.retain(|k, _| !matches_agent(&k.agent));
        self.replay_order.retain(|k| self.replay.contains_key(k));
        self.replay_capacity_reached_by_agent
            .retain(|agent, _| !matches_agent(agent));
        self.local_stamps.retain(|k, _| match k {
            LocalStampKey::Turn { agent, .. } | LocalStampKey::Stamp { agent, .. } => {
                !matches_agent(agent)
            }
        });
        self.local_stamp_order
            .retain(|k| self.local_stamps.contains_key(k));
    }

    /// Remove orphaned reconcile and local-stamp receipts referencing revoked DB project IDs
    /// (as well as orphaned Watcher-source reconcile receipts and any local stamps whose exact
    /// `(platform, agent, project_id, task_id)` identity does not belong to a currently live
    /// Hook/extension session) for a retained host whose DB access was revoked.
    pub fn scrub_revoked_db_projects(
        &mut self,
        matches_agent: impl Fn(&str) -> bool,
        surviving_projects: &BTreeSet<String>,
        live_session_keys: &BTreeSet<SessionKey>,
        live_hook_identities: &BTreeSet<(EventPlatform, String, String, String)>,
    ) {
        self.reconcile.retain(|k, rec| {
            if !matches_agent(&rec.agent) {
                return true;
            }
            let Some(ref meta) = rec.reconcile else {
                return false;
            };
            if meta.source == crate::types::EventVia::Watcher && !live_session_keys.contains(k) {
                return false;
            }
            surviving_projects.contains(&meta.project_id)
        });
        self.local_stamps.retain(|k, _| match k {
            LocalStampKey::Turn {
                platform,
                agent,
                project_id,
                task_id,
                ..
            }
            | LocalStampKey::Stamp {
                platform,
                agent,
                project_id,
                task_id,
                ..
            } => {
                if !matches_agent(agent) {
                    return true;
                }
                live_hook_identities.contains(&(
                    *platform,
                    agent.clone(),
                    project_id.clone(),
                    task_id.clone(),
                ))
            }
        });
        self.local_stamp_order
            .retain(|k| self.local_stamps.contains_key(k));
    }

    pub fn update_reconcile_project(&mut self, key: &str, project_id: &str) {
        if let Some(rec) = self.reconcile.get_mut(key)
            && let Some(ref mut meta) = rec.reconcile
        {
            meta.project_id = project_id.to_owned();
        }
    }

    pub fn prune_replay(&mut self, now_ms: i64) {
        self.replay.retain(|_, rec| now_ms <= rec.expires_at_ms);
        self.replay_order.retain(|k| self.replay.contains_key(k));
        if self.replay.len() < MAX_COMPLETION_REPLAYS {
            self.replay_capacity_reached_by_agent
                .retain(|_, &mut at| now_ms - at <= COMPLETION_REPLAY_TTL_MS);
        }
    }

    pub fn has_prunable(
        &self,
        now_ms: i64,
        has_live_session: impl Fn(&str) -> bool,
        is_lease_healthy: impl Fn(Option<&str>) -> bool,
    ) -> bool {
        if self.replay.values().any(|r| now_ms > r.expires_at_ms) {
            return true;
        }
        if self.local_stamps.values().any(|&exp| now_ms > exp) {
            return true;
        }
        if !self.replay_capacity_reached_by_agent.is_empty()
            && self.replay.len() < MAX_COMPLETION_REPLAYS
            && self
                .replay_capacity_reached_by_agent
                .values()
                .any(|&at| now_ms - at > COMPLETION_REPLAY_TTL_MS)
        {
            return true;
        }
        let orphan_leased = DESKTOP_DORMANT_RETENTION_MS + CURRENT_STATE_LIVENESS_TIMEOUT_MS;
        for (key, rec) in &self.reconcile {
            if has_live_session(key) {
                continue;
            }
            if rec.completion_id.is_some() {
                if now_ms > rec.expires_at_ms {
                    return true;
                }
                continue;
            }
            let ret_ms = if rec
                .reconcile
                .as_ref()
                .is_some_and(|r| r.completion_observed_at_ms.is_some())
                && is_lease_healthy(rec.watcher_lease.as_deref())
            {
                orphan_leased
            } else {
                CURRENT_STATE_LIVENESS_TIMEOUT_MS
            };
            if now_ms - rec.acknowledged_at_ms >= ret_ms {
                return true;
            }
        }
        false
    }

    pub fn prune(
        &mut self,
        now_ms: i64,
        has_live_session: impl Fn(&str) -> bool,
        is_lease_healthy: impl Fn(Option<&str>) -> bool,
    ) -> bool {
        let mut changed = false;
        let prev_replay = self.replay.len();
        self.prune_replay(now_ms);
        if self.replay.len() != prev_replay {
            changed = true;
        }
        let prev_local = self.local_stamps.len();
        self.local_stamps.retain(|_, exp| now_ms <= *exp);
        self.local_stamp_order.retain(|k| self.local_stamps.contains_key(k));
        if self.local_stamps.len() != prev_local {
            changed = true;
        }
        let orphan_leased = DESKTOP_DORMANT_RETENTION_MS + CURRENT_STATE_LIVENESS_TIMEOUT_MS;
        let to_remove: Vec<SessionKey> = self
            .reconcile
            .iter()
            .filter_map(|(key, rec)| {
                if has_live_session(key) {
                    return None;
                }
                if rec.completion_id.is_some() {
                    return (now_ms > rec.expires_at_ms).then(|| key.clone());
                }
                let ret_ms = if rec
                    .reconcile
                    .as_ref()
                    .is_some_and(|r| r.completion_observed_at_ms.is_some())
                    && is_lease_healthy(rec.watcher_lease.as_deref())
                {
                    orphan_leased
                } else {
                    CURRENT_STATE_LIVENESS_TIMEOUT_MS
                };
                (now_ms - rec.acknowledged_at_ms >= ret_ms).then(|| key.clone())
            })
            .collect();
        for key in to_remove {
            changed = self.clear_reconcile(&key) || changed;
        }
        changed
    }

    pub fn next_expiry_ms(
        &self,
        now_ms: i64,
        has_live_session: impl Fn(&str) -> bool,
        is_lease_healthy: impl Fn(Option<&str>) -> bool,
    ) -> Option<i64> {
        let mut due: Option<i64> = None;
        let mut upd = |at: i64| {
            let d = now_ms.max(at);
            due = Some(due.map_or(d, |cur| cur.min(d)));
        };
        for &at in self.replay_capacity_reached_by_agent.values() {
            let cap_due = at + COMPLETION_REPLAY_TTL_MS + 1;
            if cap_due > now_ms {
                upd(cap_due);
            } else if self.replay.len() < MAX_COMPLETION_REPLAYS {
                upd(now_ms);
            }
        }
        for rec in self.replay.values() {
            upd(rec.expires_at_ms + 1);
        }
        for &exp in self.local_stamps.values() {
            upd(exp + 1);
        }
        let orphan_leased = DESKTOP_DORMANT_RETENTION_MS + CURRENT_STATE_LIVENESS_TIMEOUT_MS;
        for (key, rec) in &self.reconcile {
            if has_live_session(key) {
                continue;
            }
            if rec.completion_id.is_some() {
                upd(rec.expires_at_ms + 1);
            } else {
                let ret_ms = if rec
                    .reconcile
                    .as_ref()
                    .is_some_and(|r| r.completion_observed_at_ms.is_some())
                    && is_lease_healthy(rec.watcher_lease.as_deref())
                {
                    orphan_leased
                } else {
                    CURRENT_STATE_LIVENESS_TIMEOUT_MS
                };
                upd(rec.acknowledged_at_ms + ret_ms);
            }
        }
        due
    }

    pub fn clear(&mut self) {
        self.reconcile.clear();
        self.replay.clear();
        self.replay_order.clear();
        self.local_stamps.clear();
        self.local_stamp_order.clear();
        self.replay_capacity_reached_by_agent.clear();
    }
}
