use crate::hosts::BuiltinHostLane;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_STALE_THRESHOLD_MS: i64 = 180_000;
pub const DEFAULT_INITIAL_SAMPLE_TIMEOUT_MS: i64 = 30_000;
pub const WAKE_GAP_MS: i64 = 60_000;
pub const WAKE_GRACE_MS: i64 = 75_000;

/// Real monitoring check sources (zero fictional `Monitor(Supervisor)` source).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MonitorSource {
    HostPoll { lane: BuiltinHostLane },
    AntigravityAttention,
    ExternalCollector { lane: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureStage {
    Runtime,
    Process,
    Lifecycle,
    Delivery,
    Publisher,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCause {
    Failed,
    Timeout,
    Incomplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub struct CollectorFailure {
    pub stage: FailureStage,
    pub cause: FailureCause,
}

/// Three-valued sampling result: query execution success does not imply full coverage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SampleCoverage {
    Complete,
    Partial,
    Failed,
}

/// Structured internal capacity sub-reasons (all map externally to `MonitoringIssue::CapacityLimit`
/// while preserving redacted root-cause visibility inside the diagnostics ring).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapacitySubReason {
    MissedTasks,
    ReplayBookFull,
    BackgroundEvidenceFull,
    IncompleteBackgroundSession,
    ProcessSwitchLimit,
    SessionOverflowOrStalePendingTurn,
}

/// Single authoritative outward monitoring issue model (replaces `monitoring_reasons` + `monitoring_incomplete`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum MonitoringIssue {
    CapacityLimit,
    AwaitingSample { source: MonitorSource },
    CollectorStalled { source: MonitorSource },
    CollectorError { source: MonitorSource, failure: CollectorFailure },
}

impl MonitoringIssue {
    /// Only genuine core gaps turn the global light red; `AwaitingSample` shows quiet "connecting"
    /// without falsely flashing red or falsely claiming green.
    pub const fn is_red_gap(&self) -> bool {
        !matches!(self, Self::AwaitingSample { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SampleReport {
    pub source: MonitorSource,
    pub run: u64,
    pub seq: u64,
    pub coverage: SampleCoverage,
    pub failure: Option<CollectorFailure>,
}

#[derive(Debug, Clone)]
struct SourceState {
    registered_at_ms: i64,
    last_run: u64,
    last_seq: u64,
    last_complete_at_ms: Option<i64>,
    active_failure: Option<CollectorFailure>,
    wake_grace_until_ms: Option<i64>,
}

/// Single-source monitoring health tracker exposing `next_deadline_ms(now)` directly
/// (eliminating duplicated lane/wake mirrors in the runtime shell).
#[derive(Debug, Clone)]
pub struct MonitorHealth {
    expected: BTreeSet<MonitorSource>,
    states: BTreeMap<MonitorSource, SourceState>,
    stale_threshold_ms: i64,
    initial_sample_timeout_ms: i64,
    last_clock_ms: Option<i64>,
}

impl Default for MonitorHealth {
    fn default() -> Self {
        Self::new()
    }
}

impl MonitorHealth {
    pub fn new() -> Self {
        Self {
            expected: BTreeSet::new(),
            states: BTreeMap::new(),
            stale_threshold_ms: DEFAULT_STALE_THRESHOLD_MS,
            initial_sample_timeout_ms: DEFAULT_INITIAL_SAMPLE_TIMEOUT_MS,
            last_clock_ms: None,
        }
    }

    pub fn set_thresholds_for_tests(&mut self, stale_ms: i64, initial_ms: i64) {
        self.stale_threshold_ms = stale_ms.max(1);
        self.initial_sample_timeout_ms = initial_ms.max(1);
    }

    /// Replace the expected check set atomically (e.g. on authorization change or Antigravity
    /// applicability transition), preserving healthy heartbeats of still-expected sources.
    pub fn set_expected_sources(&mut self, sources: BTreeSet<MonitorSource>, now_ms: i64) {
        self.states.retain(|src, _| sources.contains(src));
        for src in &sources {
            self.states.entry(src.clone()).or_insert(SourceState {
                registered_at_ms: now_ms,
                last_run: 0,
                last_seq: 0,
                last_complete_at_ms: None,
                active_failure: None,
                wake_grace_until_ms: None,
            });
        }
        self.expected = sources;
    }

    pub fn expected_sources(&self) -> &BTreeSet<MonitorSource> {
        &self.expected
    }

    pub fn last_run(&self, source: &MonitorSource) -> Option<u64> {
        self.states.get(source).map(|s| s.last_run)
    }

    /// Observe monotonic wall-clock advancement; grants at most ONE bounded 75s wake grace
    /// to previously healthy sources after a >=60s sleep jump (never renews without a new sample).
    pub fn observe_clock(&mut self, now_ms: i64) -> bool {
        let mut granted = false;
        if let Some(prev) = self.last_clock_ms {
            if now_ms - prev >= WAKE_GAP_MS {
                for state in self.states.values_mut() {
                    if state.wake_grace_until_ms.is_some() {
                        continue;
                    }
                    if let Some(last_ok) = state.last_complete_at_ms
                        && prev - last_ok <= self.stale_threshold_ms
                        && now_ms + WAKE_GRACE_MS - last_ok > self.stale_threshold_ms
                    {
                        state.wake_grace_until_ms = Some(now_ms + WAKE_GRACE_MS);
                        granted = true;
                    }
                }
            }
            self.last_clock_ms = Some(prev.max(now_ms));
        } else {
            self.last_clock_ms = Some(now_ms);
        }
        granted
    }

    /// Explicitly note OS wake (`NSWorkspaceDidWakeNotification`) granting a single 75s grace
    /// without resetting stale or already-failed sources.
    pub fn note_system_wake(&mut self, now_ms: i64) -> bool {
        let mut granted = false;
        for state in self.states.values_mut() {
            if state.wake_grace_until_ms.is_none()
                && state.active_failure.is_none()
                && let Some(last_ok) = state.last_complete_at_ms
                && now_ms - last_ok <= self.stale_threshold_ms + WAKE_GAP_MS
            {
                state.wake_grace_until_ms = Some(now_ms + WAKE_GRACE_MS);
                granted = true;
            }
        }
        self.last_clock_ms = Some(self.last_clock_ms.map_or(now_ms, |p| p.max(now_ms)));
        granted
    }

    /// Record a collector observation with monotonic `(run, seq)` ordering.
    /// - Old `(run, seq)` cannot overwrite newer state.
    /// - Duplicate idempotent `(run, seq)` NEVER refreshes heartbeat timestamps.
    /// - First confirmed `Failed` or `Partial` sample immediately marks `CollectorError` (red).
    /// - Only a newer `Complete` sample clears `active_failure` and refreshes heartbeat.
    pub fn observe_report(&mut self, report: SampleReport, now_ms: i64) -> bool {
        self.observe_clock(now_ms);
        if !self.expected.contains(&report.source) {
            return false;
        }
        let stale_ms = self.stale_threshold_ms;
        let initial_ms = self.initial_sample_timeout_ms;
        let state = self.states.entry(report.source.clone()).or_insert(SourceState {
            registered_at_ms: now_ms,
            last_run: 0,
            last_seq: 0,
            last_complete_at_ms: None,
            active_failure: None,
            wake_grace_until_ms: None,
        });
        if report.run < state.last_run {
            return false;
        }
        if report.run == state.last_run && report.seq <= state.last_seq {
            return false;
        }
        let prev_issue = Self::issue_for_thresholds(&report.source, state, now_ms, stale_ms, initial_ms);
        state.last_run = report.run;
        state.last_seq = report.seq;
        match report.coverage {
            SampleCoverage::Complete => {
                state.last_complete_at_ms = Some(now_ms);
                state.active_failure = None;
                state.wake_grace_until_ms = None;
            }
            SampleCoverage::Partial => {
                state.active_failure = Some(report.failure.unwrap_or(CollectorFailure {
                    stage: FailureStage::Lifecycle,
                    cause: FailureCause::Incomplete,
                }));
            }
            SampleCoverage::Failed => {
                state.active_failure = Some(report.failure.unwrap_or(CollectorFailure {
                    stage: FailureStage::Runtime,
                    cause: FailureCause::Failed,
                }));
            }
        }
        let next_issue = Self::issue_for_thresholds(&report.source, state, now_ms, stale_ms, initial_ms);
        prev_issue != next_issue
    }

    fn issue_for(&self, source: &MonitorSource, state: &SourceState, now_ms: i64) -> Option<MonitoringIssue> {
        Self::issue_for_thresholds(
            source,
            state,
            now_ms,
            self.stale_threshold_ms,
            self.initial_sample_timeout_ms,
        )
    }

    fn issue_for_thresholds(
        source: &MonitorSource,
        state: &SourceState,
        now_ms: i64,
        stale_threshold_ms: i64,
        initial_sample_timeout_ms: i64,
    ) -> Option<MonitoringIssue> {
        if let Some(failure) = state.active_failure {
            return Some(MonitoringIssue::CollectorError {
                source: source.clone(),
                failure,
            });
        }
        match state.last_complete_at_ms {
            None => {
                if now_ms - state.registered_at_ms > initial_sample_timeout_ms {
                    Some(MonitoringIssue::CollectorStalled { source: source.clone() })
                } else {
                    Some(MonitoringIssue::AwaitingSample { source: source.clone() })
                }
            }
            Some(last_ok) => {
                let stale_at = last_ok + stale_threshold_ms;
                let deadline = state.wake_grace_until_ms.map_or(stale_at, |g| stale_at.max(g));
                if now_ms > deadline {
                    Some(MonitoringIssue::CollectorStalled { source: source.clone() })
                } else {
                    None
                }
            }
        }
    }

    pub fn issues(&self, capacity_reasons: &[CapacitySubReason], now_ms: i64) -> Vec<MonitoringIssue> {
        let mut out = Vec::new();
        if !capacity_reasons.is_empty() {
            out.push(MonitoringIssue::CapacityLimit);
        }
        for source in &self.expected {
            if let Some(state) = self.states.get(source)
                && let Some(issue) = self.issue_for(source, state, now_ms)
            {
                out.push(issue);
            }
        }
        out
    }

    pub fn has_red_gap(&self, capacity_reasons: &[CapacitySubReason], now_ms: i64) -> bool {
        self.issues(capacity_reasons, now_ms)
            .iter()
            .any(MonitoringIssue::is_red_gap)
    }

    pub fn is_monitoring_ready(&self, capacity_reasons: &[CapacitySubReason], now_ms: i64) -> bool {
        self.issues(capacity_reasons, now_ms).is_empty()
    }

    /// Authoritative next transition deadline (initial sample timeout or stall expiry).
    pub fn next_deadline_ms(&self, now_ms: i64) -> Option<i64> {
        let mut due: Option<i64> = None;
        for source in &self.expected {
            let Some(state) = self.states.get(source) else {
                continue;
            };
            if state.active_failure.is_some() {
                continue;
            }
            let at = match state.last_complete_at_ms {
                None => state.registered_at_ms + self.initial_sample_timeout_ms + 1,
                Some(last_ok) => {
                    let stale_at = last_ok + self.stale_threshold_ms;
                    state.wake_grace_until_ms.map_or(stale_at, |g| stale_at.max(g)) + 1
                }
            };
            if at > now_ms {
                due = Some(due.map_or(at, |d| d.min(at)));
            }
        }
        due
    }
}
