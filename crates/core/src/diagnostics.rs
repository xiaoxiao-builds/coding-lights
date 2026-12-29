use crate::health::{CapacitySubReason, MonitoringIssue};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

pub const DIAGNOSTICS_WINDOW_MS: i64 = 30 * 60 * 1000;
pub const MAX_DIAGNOSTIC_TRANSITIONS: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DurationBucket {
    Under1s,
    From1To5s,
    From5To12s,
    From12To60s,
    Over60s,
}

impl DurationBucket {
    pub const fn from_ms(ms: i64) -> Self {
        if ms < 1_000 {
            Self::Under1s
        } else if ms < 5_000 {
            Self::From1To5s
        } else if ms < 12_000 {
            Self::From5To12s
        } else if ms < 60_000 {
            Self::From12To60s
        } else {
            Self::Over60s
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CountBucket {
    Zero,
    From1To5,
    From6To25,
    From26To100,
    Over100,
}

impl CountBucket {
    pub const fn from_count(count: usize) -> Self {
        match count {
            0 => Self::Zero,
            1..=5 => Self::From1To5,
            6..=25 => Self::From6To25,
            26..=100 => Self::From26To100,
            _ => Self::Over100,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelativeAgeBucket {
    JustNow,
    Under1m,
    From1To5m,
    From5To15m,
    From15To30m,
}

impl RelativeAgeBucket {
    pub const fn from_age_ms(age_ms: i64) -> Self {
        if age_ms < 10_000 {
            Self::JustNow
        } else if age_ms < 60_000 {
            Self::Under1m
        } else if age_ms < 5 * 60_000 {
            Self::From1To5m
        } else if age_ms < 15 * 60_000 {
            Self::From5To15m
        } else {
            Self::From15To30m
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticHint {
    None,
    WaitInitialSamples,
    CheckHostPermissions,
    ReduceActiveSessions,
    RestartDesktopEngine,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedactedTransition {
    pub age: RelativeAgeBucket,
    pub issues: Vec<MonitoringIssue>,
    pub capacity_sub_reasons: Vec<CapacitySubReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_duration: Option<DurationBucket>,
}

/// Strictly redacted diagnostic payload (zero paths, titles, PIDs, session IDs, account hashes,
/// raw error strings, absolute timestamps, or exact counts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedactedDiagnostics {
    pub schema_version: u8,
    pub engine_available: bool,
    pub server_ready: bool,
    pub monitoring_ready: bool,
    pub enabled_capability_categories: Vec<String>,
    pub active_issues: Vec<MonitoringIssue>,
    pub capacity_sub_reasons: Vec<CapacitySubReason>,
    pub live_task_bucket: CountBucket,
    pub recent_transitions: Vec<RedactedTransition>,
    pub next_step: DiagnosticHint,
}

#[derive(Debug, Clone)]
struct RecordedTransition {
    at_ms: i64,
    issues: Vec<MonitoringIssue>,
    capacity_sub_reasons: Vec<CapacitySubReason>,
    sample_duration: Option<DurationBucket>,
}

/// Bounded in-memory diagnostics ring (30m window, max 20 transitions, zero disk logs).
#[derive(Debug, Clone, Default)]
pub struct DiagnosticsRing {
    transitions: VecDeque<RecordedTransition>,
}

impl DiagnosticsRing {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(
        &mut self,
        now_ms: i64,
        issues: Vec<MonitoringIssue>,
        capacity_sub_reasons: Vec<CapacitySubReason>,
        sample_duration: Option<DurationBucket>,
    ) {
        self.prune(now_ms);
        if let Some(last) = self.transitions.back()
            && last.issues == issues
            && last.capacity_sub_reasons == capacity_sub_reasons
            && last.sample_duration == sample_duration
        {
            return;
        }
        self.transitions.push_back(RecordedTransition {
            at_ms: now_ms,
            issues,
            capacity_sub_reasons,
            sample_duration,
        });
        while self.transitions.len() > MAX_DIAGNOSTIC_TRANSITIONS {
            self.transitions.pop_front();
        }
    }

    pub fn prune(&mut self, now_ms: i64) {
        while let Some(front) = self.transitions.front() {
            if now_ms - front.at_ms > DIAGNOSTICS_WINDOW_MS {
                self.transitions.pop_front();
            } else {
                break;
            }
        }
    }

    pub fn summary(
        &self,
        now_ms: i64,
        server_ready: bool,
        enabled_capability_categories: Vec<String>,
        active_issues: Vec<MonitoringIssue>,
        capacity_sub_reasons: Vec<CapacitySubReason>,
        live_task_count: usize,
    ) -> RedactedDiagnostics {
        let monitoring_ready = active_issues.is_empty();
        let next_step = if !capacity_sub_reasons.is_empty() {
            DiagnosticHint::ReduceActiveSessions
        } else if active_issues.iter().any(MonitoringIssue::is_red_gap) {
            DiagnosticHint::CheckHostPermissions
        } else if !active_issues.is_empty() {
            DiagnosticHint::WaitInitialSamples
        } else {
            DiagnosticHint::None
        };
        let recent_transitions = self
            .transitions
            .iter()
            .filter(|entry| now_ms - entry.at_ms <= DIAGNOSTICS_WINDOW_MS && now_ms >= entry.at_ms)
            .map(|entry| RedactedTransition {
                age: RelativeAgeBucket::from_age_ms(now_ms - entry.at_ms),
                issues: entry.issues.clone(),
                capacity_sub_reasons: entry.capacity_sub_reasons.clone(),
                sample_duration: entry.sample_duration,
            })
            .collect();
        RedactedDiagnostics {
            schema_version: 1,
            engine_available: true,
            server_ready,
            monitoring_ready,
            enabled_capability_categories,
            active_issues,
            capacity_sub_reasons,
            live_task_bucket: CountBucket::from_count(live_task_count),
            recent_transitions,
            next_step,
        }
    }

    pub fn offline_summary(enabled_capability_categories: Vec<String>) -> RedactedDiagnostics {
        RedactedDiagnostics {
            schema_version: 1,
            engine_available: false,
            server_ready: false,
            monitoring_ready: false,
            enabled_capability_categories,
            active_issues: Vec::new(),
            capacity_sub_reasons: Vec::new(),
            live_task_bucket: CountBucket::Zero,
            recent_transitions: Vec::new(),
            next_step: DiagnosticHint::RestartDesktopEngine,
        }
    }
}
