use crate::delegation::{
    delegation_badges_for_session, is_presence_visible_on_desktop, is_session_visible_on_desktop,
    open_desktop_tools,
};
use crate::health::{CapacitySubReason, MonitorSource, MonitoringIssue};
use crate::hosts::{hex_lower, is_unlinked_project_id, BuiltinHostLane, ToolRegistry};
use crate::lifecycle::{is_presence_alive, is_session_alive};
use crate::model::{Presence, Session};
use crate::quota::{primary_quota_windows, QuotaConsent};
use crate::signal::{derive_signal, presence_status, safe_message, DerivedSignal};
use crate::store::CoreStore;
use crate::time_util::{format_iso_ms, parse_timestamp_ms};
use crate::tool_group::{ReconcileTaskSummary, ToolGroupLifecycleStore};
use crate::types::{
    aggregate_colors, compare_signals, is_actionable_attention_status, is_completion_status,
    is_quota_status, is_running_status, ActivitySummary, ClientSurface, DesktopTask, PlatformQuota,
    ProjectSnapshot, QuotaPhase, QuotaStatus, RowKind, SignalColor, SnapshotVersion,
    ToolDescriptor, ToolGroupState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

/// RFC 2104 HMAC-SHA256 using `sha2::Sha256` (zero extra crates).
pub fn hmac_sha256_hex(key: &[u8], data: &[u8]) -> String {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let mut h = Sha256::new();
        h.update(key);
        key_block[..32].copy_from_slice(&h.finalize());
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    hex_lower(&outer.finalize())
}

pub fn jump_handle_for(
    secret: &[u8],
    project_id: &str,
    task_id: &str,
    agent: &str,
    generation: &str,
    completion_id: Option<&str>,
) -> String {
    let payload = match completion_id {
        Some(cid) => serde_json::to_string(&(project_id, task_id, agent, generation, cid))
            .expect("tuple serializes"),
        None => serde_json::to_string(&(project_id, task_id, agent, generation, serde_json::Value::Null))
            .expect("tuple serializes"),
    };
    hmac_sha256_hex(secret, payload.as_bytes())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UiSnapshot {
    pub engine_epoch: String,
    pub revision: u64,
    #[serde(default)]
    pub revocation_epoch: u64,
    pub tools: Vec<ToolDescriptor>,
    pub projects: Vec<ProjectSnapshot>,
    pub quotas: Vec<PlatformQuota>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub tool_states: Vec<ToolGroupState>,
    pub global_color: SignalColor,
    pub monitoring_issues: Vec<MonitoringIssue>,
    pub monitoring_incomplete: bool,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub capacity_sub_reasons: Vec<CapacitySubReason>,
}

impl UiSnapshot {
    pub fn version(&self) -> SnapshotVersion {
        SnapshotVersion {
            engine_epoch: self.engine_epoch.clone(),
            revision: self.revision,
            revocation_epoch: self.revocation_epoch,
        }
    }

    fn canonical_tool_id(&self, agent: &str) -> String {
        let trimmed = agent.trim();
        let lower = trimmed.to_ascii_lowercase();
        for desc in &self.tools {
            if desc.id == lower
                || desc
                    .aliases
                    .iter()
                    .any(|alias| alias.eq_ignore_ascii_case(&lower))
            {
                return desc.id.clone();
            }
        }
        lower
    }

    fn rail_label_for(&self, canonical: &str) -> String {
        self.tools
            .iter()
            .find(|d| d.id == canonical)
            .map(|d| d.rail_label.clone())
            .unwrap_or_else(|| canonical.to_owned())
    }

    pub fn main_window_view(&self) -> MainWindowView {
        let muted: BTreeSet<String> = self
            .tool_states
            .iter()
            .filter(|t| t.quota_phase == Some(QuotaPhase::QuotaMuted) || t.dismissed == Some(true))
            .map(|t| self.canonical_tool_id(&t.agent))
            .collect();
        let dismissed: BTreeSet<String> = self
            .tool_states
            .iter()
            .filter(|t| t.dismissed == Some(true))
            .map(|t| self.canonical_tool_id(&t.agent))
            .collect();

        let mut red_count = 0usize;
        let mut yellow_count = 0usize;
        let mut green_count = 0usize;
        let mut running_count = 0usize;
        let mut approval_count = 0usize;
        let mut completed_count = 0usize;
        let mut active_colors_set = BTreeSet::new();
        let mut red_issue_keys = BTreeSet::new();
        // Per-provider deduplicated attention project/standalone keys and max severity (2=red, 1=yellow).
        let mut provider_attention: BTreeMap<String, (u8, BTreeSet<String>)> = BTreeMap::new();
        // Providers that currently have at least one live non-HostPresence task (eligible for green quota % on rail).
        let mut active_task_providers: BTreeSet<String> = BTreeSet::new();

        if self.monitoring_incomplete {
            active_colors_set.insert(SignalColor::Red);
            red_issue_keys.insert("monitoring".to_owned());
        }

        for project in &self.projects {
            let filtered: Vec<(String, &DesktopTask)> = project
                .tasks
                .iter()
                .filter_map(|t| {
                    if t.row_kind == RowKind::HostPresence {
                        return None;
                    }
                    let canonical = self.canonical_tool_id(&t.agent);
                    if dismissed.contains(&canonical)
                        || is_muted_task(&t.current_status, muted.contains(&canonical))
                    {
                        return None;
                    }
                    Some((canonical, t))
                })
                .collect();
            if filtered.is_empty() {
                continue;
            }
            let proj_color = aggregate_colors(filtered.iter().map(|(_, t)| t.current_color));
            active_colors_set.insert(proj_color);
            for (canonical, t) in &filtered {
                active_task_providers.insert(canonical.clone());
                active_colors_set.insert(t.current_color);
                if t.current_color == SignalColor::Red {
                    red_issue_keys.insert(format!("agent:{canonical}:red"));
                }
            }
            match proj_color {
                SignalColor::Red => red_count += 1,
                SignalColor::Yellow => {
                    yellow_count += 1;
                    if filtered
                        .iter()
                        .any(|(_, t)| is_actionable_attention_status(&t.current_status))
                    {
                        approval_count += 1;
                    } else if filtered
                        .iter()
                        .any(|(_, t)| is_completion_status(&t.current_status))
                    {
                        completed_count += 1;
                    }
                }
                SignalColor::Green => {
                    green_count += 1;
                    if filtered
                        .iter()
                        .any(|(_, t)| is_running_status(&t.current_status))
                    {
                        running_count += 1;
                    }
                }
            }

            // Universal provider attention counting (aligned with `compactProviderSummaries`):
            // only red/yellow tasks ever appear as attention items on the 3-light rail;
            // open-only (`HostPresence`) and idle/green projects never appear as bare tool names.
            let unlinked = is_unlinked_project_id(&project.project_id);
            let mut by_agent: BTreeMap<&str, Vec<&DesktopTask>> = BTreeMap::new();
            for (canonical, t) in &filtered {
                by_agent.entry(canonical.as_str()).or_default().push(*t);
            }
            for (canonical, tasks) in by_agent {
                if unlinked {
                    for t in tasks {
                        if t.current_color == SignalColor::Green {
                            continue;
                        }
                        let sev = if t.current_color == SignalColor::Red { 2 } else { 1 };
                        let is_terminal = t
                            .terminal_tty
                            .as_deref()
                            .is_some_and(|tty| !tty.trim().is_empty());
                        let is_desktop_conv = t.row_kind == RowKind::Session
                            && !t.task_id.is_empty()
                            && t.task_id != "unknown"
                            && !is_terminal
                            && !matches!(
                                t.client_surface,
                                Some(ClientSurface::Terminal | ClientSurface::Unknown)
                            );
                        let item_key = if is_desktop_conv {
                            let root = t
                                .conversation
                                .as_ref()
                                .and_then(|c| c.parent_id.as_deref())
                                .unwrap_or(t.task_id.as_str());
                            format!("{}:desktop:standalone:{root}", project.project_id)
                        } else if is_terminal {
                            format!("{}:terminal:{}", project.project_id, t.task_id)
                        } else {
                            project.project_id.clone()
                        };
                        let entry = provider_attention
                            .entry(canonical.to_owned())
                            .or_insert_with(|| (0, BTreeSet::new()));
                        entry.0 = entry.0.max(sev);
                        entry.1.insert(item_key);
                    }
                } else {
                    let agent_color = aggregate_colors(tasks.iter().map(|t| t.current_color));
                    if agent_color != SignalColor::Green {
                        let sev = if agent_color == SignalColor::Red { 2 } else { 1 };
                        let entry = provider_attention
                            .entry(canonical.to_owned())
                            .or_insert_with(|| (0, BTreeSet::new()));
                        entry.0 = entry.0.max(sev);
                        entry.1.insert(project.project_id.clone());
                    }
                }
            }
        }

        for q in &self.quotas {
            let canonical = self.canonical_tool_id(&q.platform);
            if q.status == QuotaStatus::QuotaBlocked && !muted.contains(&canonical) {
                active_colors_set.insert(SignalColor::Red);
                red_issue_keys.insert(format!("quota:{canonical}"));
            }
        }
        if active_colors_set.is_empty() {
            active_colors_set.insert(self.global_color);
        }

        let mut active_colors = Vec::with_capacity(3);
        for color in [SignalColor::Red, SignalColor::Yellow, SignalColor::Green] {
            if active_colors_set.contains(&color) {
                active_colors.push(color);
            }
        }

        let mut attention_providers: Vec<(u8, String, usize)> = provider_attention
            .into_iter()
            .filter_map(|(canonical, (sev, keys))| {
                let count = keys.len();
                (count > 0).then(|| (sev, self.rail_label_for(&canonical), count))
            })
            .collect();
        attention_providers.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let attention_project_count: usize = attention_providers.iter().map(|(_, _, c)| *c).sum();

        let quota_alerts: Vec<(&PlatformQuota, String)> = self
            .quotas
            .iter()
            .filter_map(|q| {
                let canonical = self.canonical_tool_id(&q.platform);
                (!muted.contains(&canonical)
                    && matches!(q.status, QuotaStatus::QuotaBlocked | QuotaStatus::QuotaLimited))
                .then_some((q, canonical))
            })
            .collect();

        let mut recovered_labels: Vec<String> = Vec::new();
        for entry in &self.tool_states {
            if entry.quota_phase == Some(QuotaPhase::QuotaRecovered) && entry.dismissed != Some(true)
            {
                let canonical = self.canonical_tool_id(&entry.agent);
                let label = self.rail_label_for(&canonical);
                if !recovered_labels.contains(&label) {
                    recovered_labels.push(label);
                }
            }
        }

        let rail_items: Vec<MainRailItem> = if !attention_providers.is_empty() {
            attention_providers
                .into_iter()
                .map(|(_, label, count)| MainRailItem::Attention { label, count })
                .collect()
        } else if quota_alerts.is_empty() && !recovered_labels.is_empty() {
            recovered_labels
                .into_iter()
                .map(|label| MainRailItem::QuotaRecovered { label })
                .collect()
        } else {
            let source: Vec<(&PlatformQuota, String)> = if !quota_alerts.is_empty() {
                quota_alerts
            } else {
                self.quotas
                    .iter()
                    .filter_map(|q| {
                        let canonical = self.canonical_tool_id(&q.platform);
                        (q.status == QuotaStatus::Normal
                            && !muted.contains(&canonical)
                            && active_task_providers.contains(&canonical))
                        .then_some((q, canonical))
                    })
                    .collect()
            };
            source
                .into_iter()
                .filter_map(|(q, canonical)| {
                    let label = self.rail_label_for(&canonical);
                    let minimum = primary_quota_windows(&q.windows)
                        .into_iter()
                        .map(|w| w.remaining_percent)
                        .filter(|v| v.is_finite() && (0.0..=100.0).contains(v))
                        .fold(None::<f64>, |acc, v| Some(acc.map_or(v, |cur| cur.min(v))));
                    if q.status == QuotaStatus::QuotaBlocked && minimum.is_none_or(|m| m > 0.0) {
                        Some(MainRailItem::QuotaBlocked { label })
                    } else if q.status == QuotaStatus::QuotaLimited
                        && minimum.is_none_or(|m| m > 10.0)
                    {
                        Some(MainRailItem::QuotaLimited { label })
                    } else if let Some(min) = minimum {
                        let percent = if min > 0.0 && min < 1.0 {
                            "<1%".to_owned()
                        } else if min > 10.0 && min < 10.5 {
                            ">10%".to_owned()
                        } else {
                            format!("{}%", min.round() as i64)
                        };
                        Some(MainRailItem::QuotaPercent { label, percent })
                    } else {
                        None
                    }
                })
                .collect()
        };

        let has_active_attention = red_count > 0
            || yellow_count > 0
            || active_colors_set.contains(&SignalColor::Red)
            || active_colors_set.contains(&SignalColor::Yellow);
        let rail_recovered_blue = !self.monitoring_incomplete
            && !has_active_attention
            && self.tool_states.iter().any(|t| {
                t.quota_phase == Some(QuotaPhase::QuotaRecovered) && t.dismissed != Some(true)
            });

        MainWindowView {
            version: self.version(),
            global_color: self.global_color,
            active_colors,
            monitoring_issues: self.monitoring_issues.clone(),
            monitoring_incomplete: self.monitoring_incomplete,
            monitoring_ready: self.monitoring_issues.is_empty(),
            attention_project_count,
            red_count,
            yellow_count,
            green_count,
            running_count,
            approval_count,
            completed_count,
            rail_items,
            rail_recovered_blue,
            has_active_attention,
            red_issue_keys: red_issue_keys.into_iter().collect(),
        }
    }

    pub fn panel_window_view(&self) -> PanelWindowView {
        PanelWindowView {
            version: self.version(),
            tools: self.tools.clone(),
            projects: self.projects.clone(),
            quotas: self.quotas.clone(),
            tool_states: self.tool_states.clone(),
            global_color: self.global_color,
            monitoring_issues: self.monitoring_issues.clone(),
        }
    }

    pub fn setup_window_view(&self, server_ready: bool) -> SetupWindowView {
        let host_signals = BuiltinHostLane::ALL
            .iter()
            .map(|&lane| {
                let agent_id = lane.host_id();
                let mut observed = false;
                let mut active_count = 0usize;
                let mut attention_count = 0usize;
                let mut colors = Vec::new();
                for p in &self.projects {
                    for t in &p.tasks {
                        if t.agent != agent_id {
                            continue;
                        }
                        observed = true;
                        if t.row_kind == RowKind::HostPresence {
                            continue;
                        }
                        colors.push(t.current_color);
                        if t.current_color != SignalColor::Green {
                            attention_count += 1;
                        } else if is_running_status(&t.current_status) {
                            active_count += 1;
                        }
                    }
                }
                let degraded = self
                    .monitoring_issues
                    .iter()
                    .any(|issue| issue_affects_lane(issue, lane));
                let awaiting = self
                    .monitoring_issues
                    .iter()
                    .any(|issue| issue_awaits_lane(issue, lane));
                let color = if !colors.is_empty() {
                    Some(aggregate_colors(colors))
                } else if observed {
                    Some(SignalColor::Green)
                } else {
                    None
                };
                SetupHostSignal {
                    lane,
                    ready: server_ready && !awaiting,
                    observed,
                    active_count,
                    attention_count,
                    color,
                    degraded,
                }
            })
            .collect();

        SetupWindowView {
            version: self.version(),
            tools: self.tools.clone(),
            monitoring_issues: self.monitoring_issues.clone(),
            server_ready,
            monitoring_ready: self.monitoring_issues.is_empty(),
            global_color: self.global_color,
            host_signals,
        }
    }
}

fn issue_affects_lane(issue: &MonitoringIssue, lane: BuiltinHostLane) -> bool {
    match issue {
        MonitoringIssue::CapacityLimit => false,
        MonitoringIssue::AwaitingSample { .. } => false,
        MonitoringIssue::CollectorStalled { source }
        | MonitoringIssue::CollectorError { source, .. } => source_matches_lane(source, lane),
    }
}

fn issue_awaits_lane(issue: &MonitoringIssue, lane: BuiltinHostLane) -> bool {
    match issue {
        MonitoringIssue::AwaitingSample { source } => source_matches_lane(source, lane),
        _ => false,
    }
}

fn source_matches_lane(source: &MonitorSource, lane: BuiltinHostLane) -> bool {
    match source {
        MonitorSource::HostPoll { lane: l } => *l == lane,
        MonitorSource::AntigravityAttention => lane == BuiltinHostLane::Antigravity,
        MonitorSource::ExternalCollector { .. } => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MainRailItem {
    Attention { label: String, count: usize },
    QuotaRecovered { label: String },
    QuotaBlocked { label: String },
    QuotaLimited { label: String },
    QuotaPercent { label: String, percent: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MainWindowView {
    pub version: SnapshotVersion,
    pub global_color: SignalColor,
    pub active_colors: Vec<SignalColor>,
    pub monitoring_issues: Vec<MonitoringIssue>,
    pub monitoring_incomplete: bool,
    pub monitoring_ready: bool,
    pub attention_project_count: usize,
    pub red_count: usize,
    pub yellow_count: usize,
    pub green_count: usize,
    pub running_count: usize,
    pub approval_count: usize,
    pub completed_count: usize,
    pub rail_items: Vec<MainRailItem>,
    pub rail_recovered_blue: bool,
    pub has_active_attention: bool,
    pub red_issue_keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PanelWindowView {
    pub version: SnapshotVersion,
    pub tools: Vec<ToolDescriptor>,
    pub projects: Vec<ProjectSnapshot>,
    pub quotas: Vec<PlatformQuota>,
    pub tool_states: Vec<ToolGroupState>,
    pub global_color: SignalColor,
    pub monitoring_issues: Vec<MonitoringIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupHostSignal {
    pub lane: BuiltinHostLane,
    pub ready: bool,
    pub observed: bool,
    pub active_count: usize,
    pub attention_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<SignalColor>,
    pub degraded: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupWindowView {
    pub version: SnapshotVersion,
    pub tools: Vec<ToolDescriptor>,
    pub monitoring_issues: Vec<MonitoringIssue>,
    pub server_ready: bool,
    pub monitoring_ready: bool,
    pub global_color: SignalColor,
    pub host_signals: Vec<SetupHostSignal>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BreakWindowView {
    pub version: SnapshotVersion,
    pub global_color: SignalColor,
    pub has_pending_attention: bool,
    pub all_green_running: bool,
    pub has_active_tool: bool,
}

fn is_muted_task(status: &str, muted: bool) -> bool {
    muted && (status.eq_ignore_ascii_case("rate_limit_blocked") || is_quota_status(status))
}

fn canonical_id_lower(registry: &ToolRegistry, agent: &str) -> String {
    registry
        .resolve(agent)
        .map(|d| d.id)
        .unwrap_or_else(|| agent.trim().to_ascii_lowercase())
}

pub fn project_signals_global_color(
    registry: &ToolRegistry,
    projects: &[ProjectSnapshot],
    quotas: &[PlatformQuota],
    tool_states: &[ToolGroupState],
) -> SignalColor {
    let muted: BTreeSet<String> = tool_states
        .iter()
        .filter(|row| row.quota_phase == Some(QuotaPhase::QuotaMuted) || row.dismissed == Some(true))
        .map(|row| canonical_id_lower(registry, &row.agent))
        .collect();
    let dismissed: BTreeSet<String> = tool_states
        .iter()
        .filter(|row| row.dismissed == Some(true))
        .map(|row| canonical_id_lower(registry, &row.agent))
        .collect();

    let mut colors = Vec::new();
    for project in projects {
        if muted.is_empty() {
            colors.push(project.current_color);
            for t in &project.tasks {
                colors.push(t.current_color);
            }
            continue;
        }
        let filtered: Vec<&DesktopTask> = project
            .tasks
            .iter()
            .filter(|t| {
                let agent = canonical_id_lower(registry, &t.agent);
                !dismissed.contains(&agent) && !is_muted_task(&t.current_status, muted.contains(&agent))
            })
            .collect();
        if filtered.is_empty() {
            continue;
        }
        let first = filtered
            .iter()
            .copied()
            .min_by(|a, b| compare_signals(a.current_color, &a.current_status, b.current_color, &b.current_status))
            .expect("non-empty");
        colors.push(first.current_color);
        for t in filtered {
            colors.push(t.current_color);
        }
    }
    let blocked = quotas
        .iter()
        .any(|q| q.status == QuotaStatus::QuotaBlocked && !muted.contains(&canonical_id_lower(registry, &q.platform)));
    if blocked {
        colors.push(SignalColor::Red);
    }
    aggregate_colors(colors)
}

pub struct ProjectedRow<'a> {
    pub is_presence: bool,
    pub project_id: &'a str,
    pub agent: &'a str,
    pub task_id: &'a str,
    pub current_status: String,
    pub current_color: SignalColor,
    pub last_message: String,
    pub changed_at_ms: i64,
    pub representative_at_ms: i64,
    pub representative_seq: u64,
    pub session: Option<&'a Session>,
    pub presence: Option<&'a Presence>,
    pub signal: Option<DerivedSignal>,
}

fn compare_representative_order(left: &ProjectedRow<'_>, right: &ProjectedRow<'_>) -> Ordering {
    compare_signals(
        left.current_color,
        &left.current_status,
        right.current_color,
        &right.current_status,
    )
    .then_with(|| right.representative_at_ms.cmp(&left.representative_at_ms))
    .then_with(|| right.representative_seq.cmp(&left.representative_seq))
}

pub fn live_rows<'a>(
    store: &'a CoreStore,
    now_ms: i64,
    include_delegated: bool,
    project_filter: Option<&str>,
) -> Vec<ProjectedRow<'a>> {
    let alive_sessions: Vec<&Session> = store
        .sessions
        .values()
        .filter(|s| is_session_alive(s, store, now_ms))
        .collect();
    let alive_presences: Vec<&Presence> = store
        .presence
        .values()
        .filter(|p| !store.sessions.contains_key(&p.key) && is_presence_alive(p, store, now_ms))
        .collect();
    let open_tools = (!include_delegated)
        .then(|| open_desktop_tools(&alive_sessions, &alive_presences, store, now_ms));
    let ctx = store.signal_context();
    let mut rows = Vec::new();
    for s in alive_sessions {
        if project_filter.is_some_and(|pf| s.location.project_id != pf) {
            continue;
        }
        if let Some(ref open) = open_tools
            && !is_session_visible_on_desktop(s, store, open, now_ms)
        {
            continue;
        }
        let sig = derive_signal(s, Some(&ctx), now_ms);
        rows.push(ProjectedRow {
            is_presence: false,
            project_id: &s.location.project_id,
            agent: &s.agent,
            task_id: &s.task_id,
            current_status: sig.status.clone(),
            current_color: sig.color,
            last_message: sig.message.clone(),
            changed_at_ms: s.changed_at_ms,
            representative_at_ms: s.representative_at_ms,
            representative_seq: s.representative_seq,
            session: Some(s),
            presence: None,
            signal: Some(sig),
        });
    }
    for p in alive_presences {
        if project_filter.is_some_and(|pf| p.project_id != pf) {
            continue;
        }
        if let Some(ref open) = open_tools
            && !is_presence_visible_on_desktop(p, store, open)
        {
            continue;
        }
        let status = presence_status(p.owner_via);
        let msg = safe_message(&p.agent, status, p.row_kind, None, &store.tool_info);
        rows.push(ProjectedRow {
            is_presence: true,
            project_id: &p.project_id,
            agent: &p.agent,
            task_id: &p.task_id,
            current_status: status.to_owned(),
            current_color: SignalColor::Green,
            last_message: msg,
            changed_at_ms: p.changed_at_ms,
            representative_at_ms: p.changed_at_ms,
            representative_seq: 0,
            session: None,
            presence: Some(p),
            signal: None,
        });
    }
    rows
}

fn valid_origin_tty(tty: &str) -> bool {
    let b = tty.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'/' | b'-'))
}

pub fn public_task(store: &CoreStore, row: &ProjectedRow<'_>, jump_secret: &[u8]) -> DesktopTask {
    if let Some(p) = row.presence {
        let status = presence_status(p.owner_via).to_owned();
        return DesktopTask {
            row_kind: p.row_kind,
            opaque_jump_handle: jump_handle_for(
                jump_secret,
                &p.project_id,
                &p.task_id,
                &p.agent,
                &p.generation,
                None,
            ),
            group_label: p.group_label.clone(),
            conversation: None,
            task_id: p.task_id.clone(),
            project_id: p.project_id.clone(),
            agent: p.agent.clone(),
            source: p.owner_via,
            platform: p.platform,
            current_status: status,
            current_color: SignalColor::Green,
            last_message: row.last_message.clone(),
            diagnostic_code: None,
            cwd: (!p.cwd.is_empty()).then(|| p.cwd.clone()),
            terminal_tty: p.tty.clone(),
            client_surface: p.surface,
            reply_origin_surface: None,
            reply_origin_tty: None,
            completion_id: None,
            generation: p.generation.clone(),
            delegated_agents: None,
            delegated_models: None,
            updated_at: format_iso_ms(p.changed_at_ms),
        };
    }
    let s = row.session.expect("session row");
    let sig = row.signal.as_ref().expect("session signal");
    let pres = store.presentations.get(&s.key).map(|e| e.value.clone());
    let cid = (!sig.reply_settling)
        .then(|| sig.active_reply.as_ref().and_then(|r| r.completion_id.clone()))
        .flatten();
    let origin = (!sig.reply_settling)
        .then(|| sig.migrated_reply.as_ref().map(|r| &r.origin))
        .flatten();
    let origin_differs = origin.is_some_and(|o| {
        o.surface != s.owner.surface
            || (o.surface == Some(crate::types::ClientSurface::Terminal)
                && o.tty.as_deref() != s.owner.tty.as_deref())
    });
    let reply_origin_surface = origin_differs
        .then(|| origin.and_then(|o| o.surface))
        .flatten();
    let reply_origin_tty = (origin_differs
        && origin.is_some_and(|o| o.surface == Some(crate::types::ClientSurface::Terminal)))
    .then(|| {
        origin
            .and_then(|o| o.tty.as_deref())
            .filter(|t| valid_origin_tty(t))
            .map(str::to_owned)
    })
    .flatten();
    let (delegated_agents, delegated_models) = delegation_badges_for_session(store, s, &sig.status);
    DesktopTask {
        row_kind: RowKind::Session,
        opaque_jump_handle: jump_handle_for(
            jump_secret,
            &s.location.project_id,
            &s.task_id,
            &s.agent,
            &s.generation,
            cid.as_deref(),
        ),
        group_label: s.group_label.clone(),
        conversation: pres,
        task_id: s.task_id.clone(),
        project_id: s.location.project_id.clone(),
        agent: s.agent.clone(),
        source: s.execution.owner_via,
        platform: s.platform,
        current_status: sig.status.clone(),
        current_color: sig.color,
        last_message: sig.message.clone(),
        diagnostic_code: sig.diagnostic_code.clone(),
        cwd: (!s.location.cwd.is_empty()).then(|| s.location.cwd.clone()),
        terminal_tty: s.owner.tty.clone(),
        client_surface: s.owner.surface,
        reply_origin_surface,
        reply_origin_tty,
        completion_id: cid,
        generation: s.generation.clone(),
        delegated_agents,
        delegated_models,
        updated_at: format_iso_ms(s.changed_at_ms),
    }
}

pub fn filter_consented_tool_states(
    registry: &ToolRegistry,
    states: Vec<ToolGroupState>,
    projects: &[ProjectSnapshot],
    consent: &QuotaConsent,
) -> Vec<ToolGroupState> {
    let mut task_rate_limited = BTreeSet::new();
    for p in projects {
        for t in &p.tasks {
            if t.current_status == "rate_limit_blocked"
                && let Some(c) = ToolGroupLifecycleStore::canonical_agent(registry, &t.agent)
            {
                task_rate_limited.insert(c);
            }
        }
    }
    states
        .into_iter()
        .filter_map(|t| {
            let needs_consent = crate::hosts::builtin_host_by_id(&t.agent)
                .and_then(|h| h.quota_strategy)
                .is_some();
            if t.quota_phase.is_none() || !needs_consent || consent.is_enabled(&t.agent) {
                return Some(t);
            }
            if t.quota_phase == Some(QuotaPhase::QuotaMuted) && task_rate_limited.contains(&t.agent) {
                return Some(t);
            }
            t.dismissed.map(|_| ToolGroupState {
                agent: t.agent,
                dismissed: Some(true),
                quota_phase: None,
            })
        })
        .collect()
}

pub fn build_desktop_projects(
    store: &CoreStore,
    registry: &ToolRegistry,
    rows: &[ProjectedRow<'_>],
    dismissed_agents: &BTreeSet<String>,
    jump_secret: &[u8],
) -> Vec<ProjectSnapshot> {
    let mut groups: BTreeMap<&str, Vec<&ProjectedRow<'_>>> = BTreeMap::new();
    for row in rows {
        let canonical = ToolGroupLifecycleStore::canonical_agent(registry, row.agent);
        if canonical.as_deref().is_some_and(|c| dismissed_agents.contains(c)) {
            continue;
        }
        groups.entry(row.project_id).or_default().push(row);
    }
    let mut projects = Vec::new();
    for (pid, mut list) in groups {
        let Some(proj) = store.projects.get(pid) else {
            continue;
        };
        if list.is_empty() {
            continue;
        }
        list.sort_by(|a, b| compare_representative_order(a, b));
        let main = list[0];
        let agg = aggregate_colors(list.iter().map(|r| r.current_color));
        let tasks: Vec<DesktopTask> = list
            .iter()
            .map(|r| public_task(store, r, jump_secret))
            .collect();
        projects.push(ProjectSnapshot {
            project_id: proj.project_id.clone(),
            project_name: if proj.project_name.is_empty() {
                proj.project_id.clone()
            } else {
                proj.project_name.clone()
            },
            repo_path: proj.repo_path.clone(),
            current_status: main.current_status.clone(),
            current_color: agg,
            last_message: main.last_message.clone(),
            updated_at: format_iso_ms(main.changed_at_ms),
            tasks,
        });
    }
    projects.sort_by(|a, b| {
        let max_b = b
            .tasks
            .iter()
            .map(|t| parse_timestamp_ms(Some(&t.updated_at)))
            .max()
            .unwrap_or(0);
        let max_a = a
            .tasks
            .iter()
            .map(|t| parse_timestamp_ms(Some(&t.updated_at)))
            .max()
            .unwrap_or(0);
        max_b.cmp(&max_a)
    });
    projects
}

pub fn reconcile_summaries_from_rows(rows: &[ProjectedRow<'_>]) -> Vec<ReconcileTaskSummary> {
    rows.iter()
        .map(|r| ReconcileTaskSummary {
            agent: r.agent.to_owned(),
            task_id: r.task_id.to_owned(),
            current_status: r.current_status.clone(),
            is_presence: r.is_presence,
        })
        .collect()
}

pub fn activity_summary(
    store: &CoreStore,
    monitoring_incomplete: bool,
    now_ms: i64,
) -> ActivitySummary {
    let mut has_pending_attention = monitoring_incomplete;
    let mut running = false;
    for r in live_rows(store, now_ms, false, None) {
        if is_quota_status(&r.current_status) || r.current_status == "rate_limit_blocked" {
            continue;
        }
        if r.current_color != SignalColor::Green {
            has_pending_attention = true;
        }
        if is_running_status(&r.current_status) {
            running = true;
        }
    }
    ActivitySummary {
        has_pending_attention,
        all_green_running: running && !has_pending_attention,
        has_active_tool: running || has_pending_attention,
    }
}
