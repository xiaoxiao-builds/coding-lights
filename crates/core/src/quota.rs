use crate::hosts::{builtin_host_by_id, is_hex_lower, QuotaStrategy};
use crate::types::{
    PlatformQuota, QuotaObservation, QuotaSample, QuotaStatus, RemainingWindow,
};
use std::collections::{BTreeMap, BTreeSet};

pub const QUOTA_PLATFORMS: [&str; 3] = ["codex-desktop", "claude-code", "antigravity"];
const MAX_UNRESOLVED_BLOCKS: usize = 64;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuotaConsent {
    pub codex_network: bool,
    pub claude_status_line: bool,
    pub antigravity_cli_status_line: bool,
}

impl QuotaConsent {
    pub fn all_enabled() -> Self {
        Self {
            codex_network: true,
            claude_status_line: true,
            antigravity_cli_status_line: true,
        }
    }

    pub fn is_enabled(&self, platform: &str) -> bool {
        match platform {
            "codex-desktop" => self.codex_network,
            "claude-code" => self.claude_status_line,
            "antigravity" => self.antigravity_cli_status_line,
            _ => false,
        }
    }
}

pub fn is_third_party_window_key(key: &str) -> bool {
    key == "3p"
        || key
            .strip_prefix("3p")
            .is_some_and(|rest| rest.starts_with('-') || rest.starts_with('_') || rest.starts_with('.'))
}

pub fn primary_quota_windows(windows: &[RemainingWindow]) -> Vec<&RemainingWindow> {
    windows
        .iter()
        .filter(|w| !is_third_party_window_key(&w.key))
        .collect()
}

pub fn platform_quota_status(sample: &QuotaSample) -> QuotaStatus {
    let primary = primary_quota_windows(&sample.windows);
    if sample.blocked == Some(true) || primary.iter().any(|w| w.remaining_percent == 0.0) {
        return QuotaStatus::QuotaBlocked;
    }
    if sample.additional_limited == Some(true) || primary.iter().any(|w| w.remaining_percent <= 10.0)
    {
        return QuotaStatus::QuotaLimited;
    }
    QuotaStatus::Normal
}

fn valid_window_key(strategy: QuotaStrategy, key: &str) -> bool {
    match strategy {
        QuotaStrategy::CliStatusLine => {
            if key.len() > 48 {
                return false;
            }
            let mut parts = key.split(['-', '_', '.']);
            let Some(head) = parts.next() else {
                return false;
            };
            if !matches!(head, "gemini" | "claude" | "gpt" | "3p") {
                return false;
            }
            let rest: Vec<&str> = parts.collect();
            if rest.len() > 6 {
                return false;
            }
            rest.iter().all(|seg| {
                (1..=16).contains(&seg.len())
                    && seg
                        .bytes()
                        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9'))
            })
        }
        QuotaStrategy::Network => matches!(key, "five_hour" | "seven_day" | "spend"),
        QuotaStrategy::StatusLine => matches!(key, "five_hour" | "seven_day"),
    }
}

pub fn validate_quota_sample(platform: &str, sample: &QuotaSample) -> bool {
    let Some(strategy) = builtin_host_by_id(platform).and_then(|s| s.quota_strategy) else {
        return false;
    };
    if sample.windows.len() > 16 {
        return false;
    }
    if sample.blocked.is_some_and(|v| !v || strategy != QuotaStrategy::Network)
        || sample
            .additional_limited
            .is_some_and(|v| !v || strategy != QuotaStrategy::Network)
    {
        return false;
    }
    if sample.windows.is_empty() && sample.blocked != Some(true) && sample.additional_limited != Some(true) {
        return false;
    }
    let mut keys = BTreeSet::new();
    for w in &sample.windows {
        if !keys.insert(w.key.as_str()) {
            return false;
        }
        if !valid_window_key(strategy, &w.key)
            || !w.remaining_percent.is_finite()
            || !(0.0..=100.0).contains(&w.remaining_percent)
        {
            return false;
        }
        if let Some(ra) = w.reset_at
            && (ra <= 0 || ra > 253_402_300_799)
        {
            return false;
        }
    }
    true
}

pub fn validate_quota_observation(obs: &QuotaObservation, now_ms: i64) -> bool {
    if !QUOTA_PLATFORMS.contains(&obs.platform.as_str()) {
        return false;
    }
    let strategy = builtin_host_by_id(&obs.platform).and_then(|s| s.quota_strategy);
    if let Some(at) = obs.observed_at_ms
        && (at <= 0 || at > now_ms + 5000)
    {
        return false;
    }
    if let Some(ref source_gen) = obs.source_generation
        && (strategy != Some(QuotaStrategy::Network) || !is_hex_lower(source_gen, 32))
    {
        return false;
    }
    if let Some(clear) = obs.clear {
        return clear
            && obs.source_generation.is_none()
            && obs.sample.is_none()
            && obs.in_use.is_none();
    }
    match obs.sample.as_ref() {
        None => obs.in_use.is_some(),
        Some(sample) => validate_quota_sample(&obs.platform, sample),
    }
}

fn merge_quota_windows(
    incoming: &[RemainingWindow],
    prior_blocks: &[RemainingWindow],
) -> Vec<RemainingWindow> {
    let mut out = Vec::new();
    for w in incoming {
        if !is_third_party_window_key(&w.key) && w.remaining_percent == 0.0 {
            out.push(w.clone());
        }
    }
    for w in prior_blocks {
        if !is_third_party_window_key(&w.key) {
            out.push(w.clone());
        }
    }
    for w in incoming {
        if !is_third_party_window_key(&w.key) && w.remaining_percent != 0.0 {
            out.push(w.clone());
        }
    }
    for w in incoming {
        if is_third_party_window_key(&w.key) {
            out.push(w.clone());
        }
    }
    for w in prior_blocks {
        if is_third_party_window_key(&w.key) {
            out.push(w.clone());
        }
    }
    out.truncate(16);
    out
}

fn reset_priority(w: &RemainingWindow) -> i64 {
    w.reset_at.unwrap_or(i64::MAX)
}

fn retain_unresolved_blocks(
    blocks: &mut BTreeMap<String, RemainingWindow>,
    incoming: &[RemainingWindow],
    now_ms: i64,
) {
    for w in incoming {
        if w.remaining_percent == 0.0 && w.reset_at.is_none_or(|ra| ra * 1000 > now_ms) {
            blocks.insert(w.key.clone(), w.clone());
        }
    }
    if blocks.len() <= MAX_UNRESOLVED_BLOCKS {
        return;
    }
    let all: Vec<RemainingWindow> = blocks.values().cloned().collect();
    let mut primary: Vec<RemainingWindow> = all
        .iter()
        .filter(|w| !is_third_party_window_key(&w.key))
        .cloned()
        .collect();
    let mut non_primary: Vec<RemainingWindow> = all
        .into_iter()
        .filter(|w| is_third_party_window_key(&w.key))
        .collect();
    primary.sort_by_key(|b| std::cmp::Reverse(reset_priority(b)));
    non_primary.sort_by_key(|b| std::cmp::Reverse(reset_priority(b)));
    blocks.clear();
    for w in primary.into_iter().chain(non_primary).take(MAX_UNRESOLVED_BLOCKS) {
        blocks.insert(w.key.clone(), w);
    }
}

fn project_quota_sample(
    latest_sample: &QuotaSample,
    unresolved_blocks: &BTreeMap<String, RemainingWindow>,
) -> QuotaSample {
    let latest_keys: BTreeSet<&str> = latest_sample.windows.iter().map(|w| w.key.as_str()).collect();
    let missing_blocks: Vec<RemainingWindow> = unresolved_blocks
        .values()
        .filter(|w| !latest_keys.contains(w.key.as_str()))
        .cloned()
        .collect();
    if missing_blocks.is_empty() {
        return latest_sample.clone();
    }
    QuotaSample {
        windows: merge_quota_windows(&latest_sample.windows, &missing_blocks),
        blocked: latest_sample.blocked,
        additional_limited: latest_sample.additional_limited,
    }
}

#[derive(Debug, Clone)]
struct SourceState {
    generation: String,
    confirmed_at_ms: i64,
}

#[derive(Debug, Clone)]
struct CurrentEntry {
    generation: Option<String>,
    latest_sample: QuotaSample,
    unresolved_blocks: BTreeMap<String, RemainingWindow>,
    projected: QuotaSample,
}

#[derive(Debug, Clone, Default)]
pub struct PlatformQuotaStore {
    sample_times: BTreeMap<String, i64>,
    source_states: BTreeMap<String, SourceState>,
    entries: BTreeMap<String, CurrentEntry>,
}

impl PlatformQuotaStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.sample_times.clear();
        self.source_states.clear();
    }

    pub fn revoke_platform(&mut self, platform: &str, now_ms: i64) -> bool {
        let prev = self.sample_times.get(platform).copied().unwrap_or(0);
        self.sample_times.insert(platform.to_owned(), prev.max(now_ms));
        self.source_states.remove(platform);
        self.entries.remove(platform).is_some()
    }

    /// Returns `(changed, cleared_platform)`.
    pub fn observe(
        &mut self,
        event: &QuotaObservation,
        consent: &QuotaConsent,
        now_ms: i64,
    ) -> (bool, Option<String>) {
        let platform = event.platform.as_str();
        let timestamp = event.observed_at_ms.unwrap_or(now_ms);
        let prev_time = self.sample_times.get(platform).copied().unwrap_or(0);
        if !consent.is_enabled(platform) {
            self.sample_times
                .insert(platform.to_owned(), prev_time.max(timestamp).max(now_ms));
            self.source_states.remove(platform);
            let removed = self.entries.remove(platform).is_some();
            return (removed, Some(platform.to_owned()));
        }
        if event.observed_at_ms.is_some() && timestamp < prev_time {
            return (false, None);
        }
        if event.observed_at_ms.is_some()
            && let Some(ref sg) = event.source_generation
            && let Some(es) = self.source_states.get(platform)
            && es.generation != *sg
            && timestamp < es.confirmed_at_ms
        {
            return (false, None);
        }
        if event.clear == Some(true) {
            self.sample_times
                .insert(platform.to_owned(), prev_time.max(timestamp));
            if self
                .source_states
                .get(platform)
                .is_none_or(|es| es.confirmed_at_ms <= timestamp)
            {
                self.source_states.remove(platform);
            }
            let removed = self.entries.remove(platform).is_some();
            return (removed, Some(platform.to_owned()));
        }

        let mut cleared_platform: Option<String> = None;
        let existing_source = self.source_states.get(platform).cloned();
        let mut previous = self.entries.get(platform).cloned();
        let known_gen = existing_source
            .as_ref()
            .map(|s| s.generation.as_str())
            .or_else(|| previous.as_ref().and_then(|p| p.generation.as_deref()));
        let generation_changed = event
            .source_generation
            .as_deref()
            .is_some_and(|sg| known_gen.is_some_and(|kg| kg != sg));
        let changed_source = previous.is_some() && generation_changed;
        if let Some(ref sg) = event.source_generation {
            if known_gen != Some(sg.as_str()) {
                self.source_states.insert(
                    platform.to_owned(),
                    SourceState {
                        generation: sg.clone(),
                        confirmed_at_ms: timestamp,
                    },
                );
                self.sample_times
                    .insert(platform.to_owned(), prev_time.max(timestamp));
            } else {
                self.source_states.insert(
                    platform.to_owned(),
                    SourceState {
                        generation: sg.clone(),
                        confirmed_at_ms: existing_source
                            .as_ref()
                            .map_or(0, |s| s.confirmed_at_ms)
                            .max(timestamp),
                    },
                );
            }
            if changed_source {
                self.entries.remove(platform);
                cleared_platform = Some(platform.to_owned());
                previous = None;
            }
        }
        let Some(ref sample) = event.sample else {
            return (changed_source, cleared_platform);
        };
        let cur_time = self.sample_times.get(platform).copied().unwrap_or(0);
        self.sample_times
            .insert(platform.to_owned(), cur_time.max(timestamp));
        let keys: BTreeSet<&str> = sample.windows.iter().map(|w| w.key.as_str()).collect();
        let mut unresolved_blocks = BTreeMap::new();
        if let Some(ref prev) = previous {
            for block in prev
                .unresolved_blocks
                .values()
                .chain(prev.latest_sample.windows.iter())
            {
                if block.remaining_percent == 0.0
                    && !keys.contains(block.key.as_str())
                    && block.reset_at.is_none_or(|ra| ra * 1000 > now_ms)
                {
                    unresolved_blocks.insert(block.key.clone(), block.clone());
                }
            }
        }
        let projected = project_quota_sample(sample, &unresolved_blocks);
        retain_unresolved_blocks(&mut unresolved_blocks, &sample.windows, now_ms);
        let generation = event
            .source_generation
            .clone()
            .or_else(|| self.source_states.get(platform).map(|s| s.generation.clone()))
            .or_else(|| previous.as_ref().and_then(|p| p.generation.clone()));
        if let Some(ref source_gen) = generation {
            let prev_confirmed = self
                .source_states
                .get(platform)
                .map_or(0, |s| s.confirmed_at_ms);
            self.source_states.insert(
                platform.to_owned(),
                SourceState {
                    generation: source_gen.clone(),
                    confirmed_at_ms: prev_confirmed.max(timestamp),
                },
            );
        }
        let prev_projected = previous.as_ref().map(|p| &p.projected);
        let changed = changed_source || prev_projected != Some(&projected);
        self.entries.insert(
            platform.to_owned(),
            CurrentEntry {
                generation,
                latest_sample: sample.clone(),
                unresolved_blocks,
                projected,
            },
        );
        (changed, cleared_platform)
    }

    /// Returns `(quotas, cleared_platforms)` respecting current consent and window expiry.
    pub fn snapshot(&mut self, consent: &QuotaConsent, now_ms: i64) -> (Vec<PlatformQuota>, Vec<String>) {
        let mut result = Vec::new();
        let mut cleared = Vec::new();
        for &platform in &QUOTA_PLATFORMS {
            let Some(spec) = builtin_host_by_id(platform).and_then(|h| h.quota_strategy) else {
                continue;
            };
            if !consent.is_enabled(platform) {
                let prev = self.sample_times.get(platform).copied().unwrap_or(0);
                self.sample_times
                    .insert(platform.to_owned(), prev.max(now_ms));
                let had = self.entries.remove(platform).is_some()
                    || self.source_states.remove(platform).is_some();
                if had {
                    cleared.push(platform.to_owned());
                }
                continue;
            }
            let Some(current) = self.entries.get_mut(platform) else {
                continue;
            };
            if spec != QuotaStrategy::Network {
                current
                    .unresolved_blocks
                    .retain(|_, b| b.reset_at.is_none_or(|ra| now_ms < ra * 1000));
                current
                    .latest_sample
                    .windows
                    .retain(|w| w.reset_at.is_none_or(|ra| now_ms < ra * 1000));
                let projected = project_quota_sample(&current.latest_sample, &current.unresolved_blocks);
                if projected.windows.is_empty()
                    || (spec == QuotaStrategy::CliStatusLine
                        && primary_quota_windows(&projected.windows).is_empty())
                {
                    self.entries.remove(platform);
                    continue;
                }
                current.projected = projected;
            }
            let proj = &current.projected;
            result.push(PlatformQuota {
                platform: platform.to_owned(),
                status: platform_quota_status(proj),
                windows: proj.windows.clone(),
                blocked: proj.blocked,
                additional_limited: proj.additional_limited,
            });
        }
        (result, cleared)
    }

    pub fn next_expiry_ms(&self, now_ms: i64) -> Option<i64> {
        let mut due: Option<i64> = None;
        for (platform, current) in &self.entries {
            let strategy = builtin_host_by_id(platform).and_then(|h| h.quota_strategy);
            if strategy == Some(QuotaStrategy::Network) {
                continue;
            }
            for w in current
                .latest_sample
                .windows
                .iter()
                .chain(current.unresolved_blocks.values())
            {
                if let Some(ra) = w.reset_at {
                    let at = ra * 1000;
                    if at > now_ms {
                        due = Some(due.map_or(at, |d| d.min(at)));
                    }
                }
            }
        }
        due
    }
}
