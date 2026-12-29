use coding_lights_core::delegation::unique_delegation_parent;
use coding_lights_core::hosts::ToolRegistry;
use coding_lights_core::model::session_key;
use coding_lights_core::signal::derive_signal;
use coding_lights_core::store::CoreStore;
use coding_lights_core::time_util::parse_timestamp_ms;
use coding_lights_core::types::{is_running_status, DelegatedModel};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegatedModelObservation {
    pub agent: String,
    pub orchestrator_agent: String,
    pub worker: String,
    pub timestamp: String,
    pub finished: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

fn is_valid_model_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.split('/').all(|part| {
            part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:+-".contains(&b))
        })
}

fn is_valid_identity(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

fn parse_worker_key(worker: &str) -> Option<(u32, i64)> {
    let (pid_str, birth_str) = worker.split_once(':')?;
    if pid_str.is_empty()
        || pid_str.len() > 10
        || pid_str.starts_with('0')
        || !pid_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    if birth_str.len() != 13
        || birth_str.starts_with('0')
        || !birth_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let pid: u32 = pid_str.parse().ok()?;
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let birth_ms: i64 = birth_str.parse().ok()?;
    Some((pid, birth_ms))
}

fn is_nanosecond_utc_timestamp(ts: &str) -> bool {
    let b = ts.as_bytes();
    b.len() == 30
        && b[4] == b'-'
        && b[7] == b'-'
        && b[10] == b'T'
        && b[13] == b':'
        && b[16] == b':'
        && b[19] == b'.'
        && b[29] == b'Z'
        && [
            0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18, 20, 21, 22, 23, 24, 25, 26, 27, 28,
        ]
        .iter()
        .all(|&i| b[i].is_ascii_digit())
}

pub fn validate_delegated_model_observation(
    raw: &Value,
    registry: &ToolRegistry,
    now_ms: i64,
) -> Option<(DelegatedModelObservation, u32)> {
    const ALLOWED: [&str; 8] = [
        "agent",
        "orchestrator_agent",
        "worker",
        "timestamp",
        "finished",
        "project_id",
        "parent_task_id",
        "model",
    ];
    let obj = raw.as_object()?;
    if !obj.keys().all(|k| ALLOWED.contains(&k.as_str())) {
        return None;
    }
    let obs: DelegatedModelObservation = serde_json::from_value(raw.clone()).ok()?;
    if registry.resolve(&obs.agent).map(|d| d.id).as_deref() != Some(obs.agent.as_str()) {
        return None;
    }
    if registry
        .resolve(&obs.orchestrator_agent)
        .map(|d| d.id)
        .as_deref()
        != Some(obs.orchestrator_agent.as_str())
    {
        return None;
    }
    if obs.agent == obs.orchestrator_agent {
        return None;
    }
    let (pid, birth_ms) = parse_worker_key(&obs.worker)?;
    if !is_nanosecond_utc_timestamp(&obs.timestamp) {
        return None;
    }
    let ts_ms = parse_timestamp_ms(Some(&obs.timestamp));
    if ts_ms <= 0 || ts_ms < birth_ms || ts_ms > now_ms + 5_000 {
        return None;
    }
    if let Some(ref p) = obs.project_id
        && !is_valid_identity(p)
    {
        return None;
    }
    if let Some(ref pt) = obs.parent_task_id
        && !is_valid_identity(pt)
    {
        return None;
    }
    if !obs.finished && obs.project_id.is_none() && obs.parent_task_id.is_none() {
        return None;
    }
    if let Some(ref m) = obs.model
        && (obs.finished || !is_valid_model_id(m))
    {
        return None;
    }
    Some((obs, pid))
}

#[derive(Debug, Clone)]
struct WorkerEntry {
    pid: u32,
    timestamp: String,
    owner: String,
    owner_generation: String,
    orchestrator_agent: String,
    exact: bool,
    active: bool,
    model: Option<String>,
    agent: String,
}

#[derive(Debug, Default, Clone)]
pub struct DelegatedModelStore {
    workers: BTreeMap<String, WorkerEntry>,
}

impl DelegatedModelStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.workers.is_empty()
    }

    /// Permanently releases all workers attached to the given parent session keys so a CLI worker
    /// can NEVER re-attach to a parent session's subsequent turn after completion/rotation.
    pub fn release_owners(&mut self, owners: &[String]) {
        if owners.is_empty() {
            return;
        }
        for w in self.workers.values_mut() {
            if !w.owner.is_empty() && owners.iter().any(|o| o == &w.owner) {
                w.active = false;
                w.owner.clear();
                w.owner_generation.clear();
            }
        }
    }

    pub fn observe(
        &mut self,
        store: &mut CoreStore,
        obs: &DelegatedModelObservation,
        pid: u32,
        now_ms: i64,
    ) -> bool {
        let key = obs.worker.clone();
        if let Some(prior) = self.workers.get(&key)
            && (prior.timestamp >= obs.timestamp
                || prior.agent != obs.agent
                || prior.orchestrator_agent != obs.orchestrator_agent
                || prior.owner.is_empty())
        {
            return false;
        }
        if !self.workers.contains_key(&key) && self.workers.len() >= store.capacity {
            return false;
        }

        let agent = obs.orchestrator_agent.as_str();
        let parent_info = if let Some(ref ptid) = obs.parent_task_id {
            let sk = session_key(agent, ptid, "");
            store.sessions.get(&sk).and_then(|s| {
                let ctx = store.signal_context();
                let sig = derive_signal(s, Some(&ctx), now_ms);
                (s.agent == agent && is_running_status(&sig.status))
                    .then(|| (s.key.clone(), s.generation.clone()))
            })
        } else if let Some(ref proj_id) = obs.project_id {
            unique_delegation_parent(store, agent, proj_id, now_ms)
                .map(|s| (s.key.clone(), s.generation.clone()))
        } else {
            None
        };

        let prior = self.workers.get(&key).cloned();
        if !obs.finished {
            let Some((ref owner, ref parent_gen)) = parent_info else {
                return false;
            };
            if !store.sessions.contains_key(owner)
                || prior
                    .as_ref()
                    .is_some_and(|p| p.owner != *owner || p.owner_generation != *parent_gen)
            {
                return false;
            }
        }

        let active = !obs.finished;
        let changed = active != prior.as_ref().is_some_and(|p| p.active)
            || prior.as_ref().and_then(|p| p.model.as_deref()) != obs.model.as_deref();

        let (owner, owner_generation) = match (&prior, parent_info) {
            (Some(p), _) => (p.owner.clone(), p.owner_generation.clone()),
            (None, Some((o, g))) => (o, g),
            (None, None) => (String::new(), String::new()),
        };

        self.workers.insert(
            key,
            WorkerEntry {
                pid,
                timestamp: obs.timestamp.clone(),
                owner,
                owner_generation,
                orchestrator_agent: prior
                    .as_ref()
                    .map(|p| p.orchestrator_agent.clone())
                    .unwrap_or_else(|| obs.orchestrator_agent.clone()),
                exact: prior
                    .as_ref()
                    .map_or(obs.parent_task_id.is_some(), |p| p.exact),
                active,
                model: obs.model.clone(),
                agent: obs.agent.clone(),
            },
        );
        self.sync_to_store(store, now_ms);
        changed
    }

    pub fn revoke_agent(&mut self, store: &mut CoreStore, agent: &str, now_ms: i64) {
        self.workers
            .retain(|_, w| w.agent != agent && w.orchestrator_agent != agent);
        self.sync_to_store(store, now_ms);
    }

    pub fn prune_dead(
        &mut self,
        store: &mut CoreStore,
        is_alive: impl Fn(u32) -> bool,
        now_ms: i64,
    ) -> bool {
        let mut changed = false;
        self.workers.retain(|_, w| {
            if is_alive(w.pid) {
                true
            } else {
                if w.active {
                    changed = true;
                }
                false
            }
        });
        if changed {
            self.sync_to_store(store, now_ms);
        }
        changed
    }

    pub fn sync_to_store(&mut self, store: &mut CoreStore, now_ms: i64) {
        let mut next_models: BTreeMap<String, Vec<DelegatedModel>> = BTreeMap::new();
        {
            let ctx = store.signal_context();
            for w in self.workers.values_mut() {
                if !w.active || w.owner.is_empty() {
                    continue;
                }
                let Some(parent) = store.sessions.get(&w.owner) else {
                    // Parent gone: permanently release worker so it can never re-attach.
                    w.active = false;
                    w.owner.clear();
                    w.owner_generation.clear();
                    continue;
                };
                let sig = derive_signal(parent, Some(&ctx), now_ms);
                if parent.generation != w.owner_generation || !is_running_status(&sig.status) {
                    // Parent finished or rotated to a new turn: permanently release worker!
                    w.active = false;
                    w.owner.clear();
                    w.owner_generation.clear();
                    continue;
                }
                if !w.exact {
                    let unique = unique_delegation_parent(
                        store,
                        &parent.agent,
                        &parent.location.project_id,
                        now_ms,
                    );
                    if unique.map(|u| u.task_id.as_str()) != Some(parent.task_id.as_str()) {
                        continue;
                    }
                }
                // Record both named-model AND model-less active delegations so `CoreStore` knows
                // an active delegated worker is running (UI projection filters empty model strings).
                let model_str = w.model.clone().unwrap_or_default();
                let list = next_models.entry(w.owner.clone()).or_default();
                if !list
                    .iter()
                    .any(|m| m.agent == w.agent && m.model == model_str)
                {
                    list.push(DelegatedModel {
                        agent: w.agent.clone(),
                        model: model_str,
                    });
                }
            }
        }
        store.active_delegated_models = next_models;
    }
}
