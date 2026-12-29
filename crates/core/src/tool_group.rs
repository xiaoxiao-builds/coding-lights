use crate::hosts::ToolRegistry;
use crate::types::{
    is_running_status, PlatformQuota, QuotaPhase, QuotaStatus, ToolGroupState,
    QUOTA_RECOVERY_BLUE_TTL_MS, QUOTA_RED_MUTE_AFTER_MS,
};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone)]
pub struct ReconcileTaskSummary {
    pub agent: String,
    pub task_id: String,
    pub current_status: String,
    pub is_presence: bool,
}

#[derive(Debug, Clone)]
struct DismissState {
    presence_task_ids: BTreeSet<String>,
    saw_absence_after_dismiss: bool,
}

#[derive(Debug, Clone, Default)]
struct AgentLifecycleRecord {
    quota_blocked_since_ms: Option<i64>,
    blocked_by_platform_quota: bool,
    blocked_by_task_rate_limit: bool,
    quota_recovered_at_ms: Option<i64>,
    dismissed: Option<DismissState>,
}

fn is_completion_recovery_status(status: &str) -> bool {
    matches!(status, "completed" | "done" | "success" | "waiting_confirm")
}

fn is_real_activity_status(status: &str) -> bool {
    let lower = status.to_ascii_lowercase();
    is_running_status(&lower)
        || matches!(
            lower.as_str(),
            "waiting_input"
                | "waiting_approval"
                | "waiting_confirm"
                | "needs_attention"
                | "permission_required"
                | "completed"
                | "done"
                | "success"
                | "error"
                | "failed"
                | "blocked"
                | "test_failed"
                | "build_failed"
                | "hook_failed"
                | "adapter_failed"
                | "connection_failed"
                | "quota_blocked"
                | "rate_limit_blocked"
        )
}

#[derive(Debug, Clone)]
pub struct ToolGroupLifecycleStore {
    records: BTreeMap<String, AgentLifecycleRecord>,
    mute_after_ms: i64,
    recovery_blue_ttl_ms: i64,
}

impl Default for ToolGroupLifecycleStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ToolGroupLifecycleStore {
    pub fn new() -> Self {
        Self {
            records: BTreeMap::new(),
            mute_after_ms: QUOTA_RED_MUTE_AFTER_MS,
            recovery_blue_ttl_ms: QUOTA_RECOVERY_BLUE_TTL_MS,
        }
    }

    pub fn clear(&mut self) {
        self.records.clear();
    }

    pub fn canonical_agent(registry: &ToolRegistry, agent: &str) -> Option<String> {
        registry.resolve(agent).map(|d| d.id)
    }

    pub fn is_dismissed(&self, registry: &ToolRegistry, agent: &str) -> bool {
        Self::canonical_agent(registry, agent)
            .is_some_and(|c| self.records.get(&c).is_some_and(|r| r.dismissed.is_some()))
    }

    pub fn dismissed_agents(&self) -> BTreeSet<String> {
        self.records
            .iter()
            .filter(|(_, r)| r.dismissed.is_some())
            .map(|(a, _)| a.clone())
            .collect()
    }

    pub fn clear_platform_quota_tracking(&mut self, platform: &str) {
        if let Some(rec) = self.records.get_mut(platform) {
            rec.blocked_by_platform_quota = false;
            if !rec.blocked_by_task_rate_limit {
                rec.quota_blocked_since_ms = None;
            }
            rec.quota_recovered_at_ms = None;
        }
    }

    pub fn revoke_agent(&mut self, canonical_agent: &str) {
        self.records.remove(canonical_agent);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn observe_task_event(
        &mut self,
        registry: &ToolRegistry,
        agent: &str,
        task_id: &str,
        status: &str,
        is_presence: bool,
        is_removal: bool,
        now_ms: i64,
    ) -> bool {
        let Some(canonical) = Self::canonical_agent(registry, agent) else {
            return false;
        };
        if is_removal {
            return false;
        }
        let lower = status.to_ascii_lowercase();
        let rec = self.records.entry(canonical).or_default();
        let mut changed = false;

        if is_presence {
            if let Some(ref dis) = rec.dismissed
                && (dis.saw_absence_after_dismiss || !dis.presence_task_ids.contains(task_id))
            {
                rec.dismissed = None;
                changed = true;
            }
            return changed;
        }

        if lower == "rate_limit_blocked" {
            if rec.dismissed.is_some() {
                rec.dismissed = None;
                changed = true;
            }
            if !rec.blocked_by_task_rate_limit {
                rec.blocked_by_task_rate_limit = true;
                changed = true;
            }
            if rec.quota_blocked_since_ms.is_none() {
                rec.quota_blocked_since_ms = Some(now_ms);
            }
            if rec.quota_recovered_at_ms.is_some() {
                rec.quota_recovered_at_ms = None;
                changed = true;
            }
            return changed;
        }

        if is_real_activity_status(&lower) {
            if rec.dismissed.is_some() {
                rec.dismissed = None;
                changed = true;
            }
            if rec.quota_recovered_at_ms.is_some() {
                rec.quota_recovered_at_ms = None;
                changed = true;
            }
            if rec.blocked_by_task_rate_limit && is_completion_recovery_status(&lower) {
                rec.blocked_by_task_rate_limit = false;
                if !rec.blocked_by_platform_quota {
                    rec.quota_blocked_since_ms = None;
                }
                changed = true;
            }
        }
        changed
    }

    pub fn dismiss(
        &mut self,
        canonical_agent: &str,
        current_presence_task_ids: &[String],
    ) -> bool {
        let rec = self
            .records
            .entry(canonical_agent.to_owned())
            .or_default();
        let had_recovery = rec.quota_recovered_at_ms.is_some();
        let was_dismissed = rec.dismissed.is_some();
        rec.quota_recovered_at_ms = None;
        rec.blocked_by_task_rate_limit = false;
        if !rec.blocked_by_platform_quota {
            rec.quota_blocked_since_ms = None;
        }
        rec.dismissed = Some(DismissState {
            presence_task_ids: current_presence_task_ids.iter().cloned().collect(),
            saw_absence_after_dismiss: current_presence_task_ids.is_empty(),
        });
        !was_dismissed || had_recovery
    }

    pub fn ack_recovery(&mut self, canonical_agent: &str) -> bool {
        let Some(rec) = self.records.get_mut(canonical_agent) else {
            return false;
        };
        if rec.quota_recovered_at_ms.is_none() {
            return false;
        }
        rec.quota_recovered_at_ms = None;
        true
    }

    pub fn reconcile(
        &mut self,
        registry: &ToolRegistry,
        tasks: &[ReconcileTaskSummary],
        quotas: &[PlatformQuota],
        now_ms: i64,
    ) -> Vec<ToolGroupState> {
        let mut states = Vec::new();
        for desc in registry.list() {
            let agent = desc.id;
            let agent_tasks: Vec<&ReconcileTaskSummary> = tasks
                .iter()
                .filter(|t| Self::canonical_agent(registry, &t.agent).as_deref() == Some(agent.as_str()))
                .collect();
            let has_presence = agent_tasks.iter().any(|t| t.is_presence);
            let task_rate_limit_blocked = agent_tasks
                .iter()
                .any(|t| t.current_status.eq_ignore_ascii_case("rate_limit_blocked"));
            let platform_blocked = quotas
                .iter()
                .find(|q| q.platform == agent)
                .is_some_and(|q| q.status == QuotaStatus::QuotaBlocked);

            if !self.records.contains_key(&agent) && !platform_blocked && !task_rate_limit_blocked {
                continue;
            }
            let current = self.records.entry(agent.clone()).or_default();

            if let Some(ref mut dis) = current.dismissed
                && !has_presence
            {
                dis.saw_absence_after_dismiss = true;
            }

            if platform_blocked {
                current.blocked_by_platform_quota = true;
                if current.quota_blocked_since_ms.is_none() {
                    current.quota_blocked_since_ms = Some(now_ms);
                }
                current.quota_recovered_at_ms = None;
            } else if current.blocked_by_platform_quota {
                current.blocked_by_platform_quota = false;
                if !task_rate_limit_blocked {
                    current.quota_blocked_since_ms = None;
                    current.dismissed = None;
                    current.quota_recovered_at_ms = Some(now_ms);
                }
            }

            if task_rate_limit_blocked {
                current.blocked_by_task_rate_limit = true;
                if current.quota_blocked_since_ms.is_none() {
                    current.quota_blocked_since_ms = Some(now_ms);
                }
                current.quota_recovered_at_ms = None;
            } else if current.blocked_by_task_rate_limit {
                current.blocked_by_task_rate_limit = false;
                if !current.blocked_by_platform_quota {
                    current.quota_blocked_since_ms = None;
                }
            }

            if let Some(rec_at) = current.quota_recovered_at_ms
                && now_ms - rec_at >= self.recovery_blue_ttl_ms
            {
                current.quota_recovered_at_ms = None;
            }

            let currently_blocked = platform_blocked || task_rate_limit_blocked;
            let quota_phase = if current.quota_recovered_at_ms.is_some() {
                Some(QuotaPhase::QuotaRecovered)
            } else if currently_blocked
                && current
                    .quota_blocked_since_ms
                    .is_some_and(|since| now_ms - since >= self.mute_after_ms)
            {
                Some(QuotaPhase::QuotaMuted)
            } else {
                None
            };
            let dismissed = current.dismissed.as_ref().map(|_| true);
            if dismissed.is_some() || quota_phase.is_some() {
                states.push(ToolGroupState {
                    agent,
                    dismissed,
                    quota_phase,
                });
            }
        }
        states
    }

    pub fn next_deadline_ms(&self, now_ms: i64) -> Option<i64> {
        let mut due: Option<i64> = None;
        for rec in self.records.values() {
            if let Some(since) = rec.quota_blocked_since_ms
                && (rec.blocked_by_platform_quota || rec.blocked_by_task_rate_limit)
            {
                let at = since + self.mute_after_ms;
                if at > now_ms {
                    due = Some(due.map_or(at, |d| d.min(at)));
                }
            }
            if let Some(rec_at) = rec.quota_recovered_at_ms {
                let at = rec_at + self.recovery_blue_ttl_ms;
                if at > now_ms {
                    due = Some(due.map_or(at, |d| d.min(at)));
                }
            }
        }
        due
    }
}
