use crate::types::{EventPlatform, ToolDescriptor};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BuiltinHostLane {
    Claude,
    Codex,
    GrokBuild,
    Antigravity,
}

impl BuiltinHostLane {
    pub const ALL: [Self; 4] = [Self::Claude, Self::Codex, Self::GrokBuild, Self::Antigravity];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::GrokBuild => "grok-build",
            Self::Antigravity => "antigravity",
        }
    }

    pub const fn host_id(self) -> &'static str {
        match self {
            Self::Claude => "claude-code",
            Self::Codex => "codex-desktop",
            Self::GrokBuild => "grok-build",
            Self::Antigravity => "antigravity",
        }
    }

    pub const fn macos_watcher_lease(self) -> &'static str {
        match self {
            Self::Claude => "claude-macos",
            Self::Codex => "codex-macos",
            Self::GrokBuild => "grok-build-macos",
            Self::Antigravity => "antigravity-macos",
        }
    }

    pub fn from_lane_str(value: &str) -> Option<Self> {
        match value {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "grok-build" => Some(Self::GrokBuild),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }

    pub fn from_host_id(value: &str) -> Option<Self> {
        match value {
            "claude-code" => Some(Self::Claude),
            "codex-desktop" => Some(Self::Codex),
            "grok-build" => Some(Self::GrokBuild),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaStrategy {
    Network,
    StatusLine,
    CliStatusLine,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderKind {
    None,
    TurnId,
    ExecutionSeq,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuiltinHostSpec {
    pub id: &'static str,
    pub lane: BuiltinHostLane,
    pub display_name: &'static str,
    pub setup_display_name: &'static str,
    pub short_label: &'static str,
    pub rail_label: &'static str,
    pub delegation_label: &'static str,
    pub thread_kind: &'static str,
    pub aliases: &'static [&'static str],
    pub platforms: &'static [EventPlatform],
    pub hook_platforms: &'static [EventPlatform],
    pub unlinked_project_id: &'static str,
    pub desktop_presence_project_id: Option<&'static str>,
    pub hook_task_id_prefix: Option<&'static str>,
    pub reserved_connector_labels: &'static [&'static str],
    pub quota_strategy: Option<QuotaStrategy>,
    pub quota_config_key: Option<&'static str>,
    pub order_kind: OrderKind,
    pub reply_settle_ms: i64,
    pub approval_settle_ms: i64,
    pub requires_completion_id_for_ack: bool,
    pub desktop_read_receipt_via_watcher: bool,
    pub replaces_surface_on_hook: bool,
    pub supports_process_binding: bool,
    pub supports_background_activities: bool,
    pub supports_authoritative_workspace: bool,
    pub supports_cold_boot_watcher_backfill: bool,
    pub allows_authoritative_watcher_backfill: bool,
    pub watcher_running_settle_ms: Option<i64>,
    pub watcher_db_lag_ms: Option<i64>,
    pub supports_sidebar_project: bool,
    pub supports_hook_rate_limit: bool,
    pub hook_requires_open_mode: bool,
    pub hook_unlinked_opens_as_presence: bool,
    pub watcher_end_verifies_surface: bool,
    pub desktop_host_id_requires_desktop_surface: bool,
    pub rejects_unknown_non_delegated_hook_surface: bool,
    pub title_only_presentation: bool,
    pub requires_explicit_host_session_id: bool,
    pub hides_unbound_idle_non_terminal: bool,
}

pub const BUILTIN_HOSTS: [BuiltinHostSpec; 4] = [
    BuiltinHostSpec {
        id: "claude-code",
        lane: BuiltinHostLane::Claude,
        display_name: "Claude Code",
        setup_display_name: "Claude Code",
        short_label: "Claude",
        rail_label: "Claude",
        delegation_label: "Claude",
        thread_kind: "session",
        aliases: &["claude", "claude-desktop"],
        platforms: &[EventPlatform::Macos, EventPlatform::Windows],
        hook_platforms: &[EventPlatform::Macos, EventPlatform::Windows],
        unlinked_project_id: "claude-code-unlinked",
        desktop_presence_project_id: Some("claude-desktop"),
        hook_task_id_prefix: None,
        reserved_connector_labels: &["claude", "claude-code", "claude code", "claude-desktop"],
        quota_strategy: Some(QuotaStrategy::StatusLine),
        quota_config_key: Some("claudeStatusLineQuotaAccessEnabled"),
        order_kind: OrderKind::None,
        reply_settle_ms: 0,
        approval_settle_ms: 0,
        requires_completion_id_for_ack: false,
        desktop_read_receipt_via_watcher: false,
        replaces_surface_on_hook: false,
        supports_process_binding: true,
        supports_background_activities: true,
        supports_authoritative_workspace: false,
        supports_cold_boot_watcher_backfill: false,
        allows_authoritative_watcher_backfill: false,
        watcher_running_settle_ms: None,
        watcher_db_lag_ms: None,
        supports_sidebar_project: false,
        supports_hook_rate_limit: true,
        hook_requires_open_mode: true,
        hook_unlinked_opens_as_presence: false,
        watcher_end_verifies_surface: false,
        desktop_host_id_requires_desktop_surface: true,
        rejects_unknown_non_delegated_hook_surface: false,
        title_only_presentation: false,
        requires_explicit_host_session_id: true,
        hides_unbound_idle_non_terminal: true,
    },
    BuiltinHostSpec {
        id: "codex-desktop",
        lane: BuiltinHostLane::Codex,
        display_name: "Codex",
        setup_display_name: "Codex",
        short_label: "Codex",
        rail_label: "Codex",
        delegation_label: "Codex",
        thread_kind: "thread",
        aliases: &["codex", "codex-cli", "openai-codex"],
        platforms: &[EventPlatform::Macos, EventPlatform::Windows],
        hook_platforms: &[EventPlatform::Macos],
        unlinked_project_id: "codex-desktop-unlinked",
        desktop_presence_project_id: Some("codex-desktop-presence"),
        hook_task_id_prefix: None,
        reserved_connector_labels: &["codex", "codex-desktop", "codex-cli", "openai-codex"],
        quota_strategy: Some(QuotaStrategy::Network),
        quota_config_key: Some("codexQuotaNetworkAccessEnabled"),
        order_kind: OrderKind::TurnId,
        reply_settle_ms: 750,
        approval_settle_ms: 1500,
        requires_completion_id_for_ack: true,
        desktop_read_receipt_via_watcher: true,
        replaces_surface_on_hook: true,
        supports_process_binding: false,
        supports_background_activities: false,
        supports_authoritative_workspace: true,
        supports_cold_boot_watcher_backfill: true,
        allows_authoritative_watcher_backfill: false,
        watcher_running_settle_ms: None,
        watcher_db_lag_ms: None,
        supports_sidebar_project: false,
        supports_hook_rate_limit: false,
        hook_requires_open_mode: false,
        hook_unlinked_opens_as_presence: false,
        watcher_end_verifies_surface: false,
        desktop_host_id_requires_desktop_surface: false,
        rejects_unknown_non_delegated_hook_surface: false,
        title_only_presentation: false,
        requires_explicit_host_session_id: false,
        hides_unbound_idle_non_terminal: false,
    },
    BuiltinHostSpec {
        id: "grok-build",
        lane: BuiltinHostLane::GrokBuild,
        display_name: "Grok Build",
        setup_display_name: "Cursor / Grok Build",
        short_label: "Grok",
        rail_label: "Grok",
        delegation_label: "Grok Build",
        thread_kind: "conversation",
        aliases: &[],
        platforms: &[EventPlatform::Macos, EventPlatform::Windows],
        hook_platforms: &[EventPlatform::Macos, EventPlatform::Windows],
        unlinked_project_id: "grok-build-unlinked",
        desktop_presence_project_id: Some("cursor-application-presence"),
        hook_task_id_prefix: Some("grok-build-hook-"),
        reserved_connector_labels: &["grok", "grok-build", "grok build", "cursor", "cursor / grok build"],
        quota_strategy: None,
        quota_config_key: None,
        order_kind: OrderKind::None,
        reply_settle_ms: 0,
        approval_settle_ms: 0,
        requires_completion_id_for_ack: false,
        desktop_read_receipt_via_watcher: false,
        replaces_surface_on_hook: false,
        supports_process_binding: false,
        supports_background_activities: false,
        supports_authoritative_workspace: false,
        supports_cold_boot_watcher_backfill: false,
        allows_authoritative_watcher_backfill: false,
        watcher_running_settle_ms: None,
        watcher_db_lag_ms: None,
        supports_sidebar_project: false,
        supports_hook_rate_limit: false,
        hook_requires_open_mode: false,
        hook_unlinked_opens_as_presence: false,
        watcher_end_verifies_surface: false,
        desktop_host_id_requires_desktop_surface: false,
        rejects_unknown_non_delegated_hook_surface: true,
        title_only_presentation: false,
        requires_explicit_host_session_id: false,
        hides_unbound_idle_non_terminal: false,
    },
    BuiltinHostSpec {
        id: "antigravity",
        lane: BuiltinHostLane::Antigravity,
        display_name: "Antigravity",
        setup_display_name: "Antigravity",
        short_label: "Antigravity",
        rail_label: "Anti",
        delegation_label: "Antigravity",
        thread_kind: "conversation",
        aliases: &[],
        platforms: &[EventPlatform::Macos],
        hook_platforms: &[EventPlatform::Macos],
        unlinked_project_id: "antigravity-unlinked",
        desktop_presence_project_id: Some("antigravity-app"),
        hook_task_id_prefix: None,
        reserved_connector_labels: &["antigravity", "anti"],
        quota_strategy: Some(QuotaStrategy::CliStatusLine),
        quota_config_key: Some("antigravityCliStatusLineQuotaAccessEnabled"),
        order_kind: OrderKind::ExecutionSeq,
        reply_settle_ms: 0,
        approval_settle_ms: 0,
        requires_completion_id_for_ack: false,
        desktop_read_receipt_via_watcher: false,
        replaces_surface_on_hook: true,
        supports_process_binding: false,
        supports_background_activities: false,
        supports_authoritative_workspace: true,
        supports_cold_boot_watcher_backfill: false,
        allows_authoritative_watcher_backfill: true,
        watcher_running_settle_ms: Some(3000),
        watcher_db_lag_ms: Some(2000),
        supports_sidebar_project: true,
        supports_hook_rate_limit: false,
        hook_requires_open_mode: false,
        hook_unlinked_opens_as_presence: true,
        watcher_end_verifies_surface: true,
        desktop_host_id_requires_desktop_surface: false,
        rejects_unknown_non_delegated_hook_surface: false,
        title_only_presentation: true,
        requires_explicit_host_session_id: false,
        hides_unbound_idle_non_terminal: false,
    },
];

pub fn builtin_host_by_id(id: &str) -> Option<&'static BuiltinHostSpec> {
    BUILTIN_HOSTS.iter().find(|spec| spec.id == id)
}

pub fn builtin_host_by_lane(lane: BuiltinHostLane) -> &'static BuiltinHostSpec {
    BUILTIN_HOSTS.iter().find(|spec| spec.lane == lane).expect("all builtin lanes exist")
}

pub fn is_unlinked_project_id(project_id: &str) -> bool {
    BUILTIN_HOSTS.iter().any(|spec| spec.unlinked_project_id == project_id)
}

pub fn is_reserved_presence_project_id(project_id: &str) -> bool {
    BUILTIN_HOSTS
        .iter()
        .any(|spec| spec.desktop_presence_project_id == Some(project_id))
}

#[derive(Debug, Clone, Default)]
pub struct ToolRegistry {
    extensions: BTreeMap<String, ToolDescriptor>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_extension(&mut self, id: impl Into<String>, display_name: impl Into<String>) {
        let id = id.into();
        let display_name = display_name.into();
        self.extensions.insert(
            id.clone(),
            ToolDescriptor {
                id,
                short_label: display_name.clone(),
                rail_label: display_name.clone(),
                delegation_label: display_name.clone(),
                thread_kind: "session".to_owned(),
                display_name,
                aliases: Vec::new(),
                capabilities: Vec::new(),
            },
        );
    }

    pub fn clear_extensions(&mut self) {
        self.extensions.clear();
    }

    pub fn resolve(&self, agent: &str) -> Option<ToolDescriptor> {
        let trimmed = agent.trim();
        let lower = trimmed.to_ascii_lowercase();
        for spec in &BUILTIN_HOSTS {
            if spec.id == lower || spec.aliases.contains(&lower.as_str()) {
                return Some(ToolDescriptor {
                    id: spec.id.to_owned(),
                    display_name: spec.display_name.to_owned(),
                    short_label: spec.short_label.to_owned(),
                    rail_label: spec.rail_label.to_owned(),
                    delegation_label: spec.delegation_label.to_owned(),
                    thread_kind: spec.thread_kind.to_owned(),
                    aliases: spec.aliases.iter().map(|s| (*s).to_owned()).collect(),
                    capabilities: vec!["delegation".to_owned(), "presentation".to_owned()],
                });
            }
        }
        self.extensions.get(trimmed).cloned()
    }

    pub fn is_builtin(&self, agent: &str) -> bool {
        self.resolve(agent)
            .is_some_and(|desc| builtin_host_by_id(&desc.id).is_some())
    }

    pub fn is_extension(&self, agent: &str) -> bool {
        self.extensions.contains_key(agent)
    }

    pub fn list(&self) -> Vec<ToolDescriptor> {
        let mut out: Vec<ToolDescriptor> = BUILTIN_HOSTS
            .iter()
            .map(|spec| ToolDescriptor {
                id: spec.id.to_owned(),
                display_name: spec.display_name.to_owned(),
                short_label: spec.short_label.to_owned(),
                rail_label: spec.rail_label.to_owned(),
                delegation_label: spec.delegation_label.to_owned(),
                thread_kind: spec.thread_kind.to_owned(),
                aliases: spec.aliases.iter().map(|s| (*s).to_owned()).collect(),
                capabilities: vec!["delegation".to_owned(), "presentation".to_owned()],
            })
            .collect();
        out.extend(self.extensions.values().cloned());
        out
    }
}

pub fn is_hex_lower(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_uuid_lower(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter().enumerate().all(|(i, &c)| {
            matches!(i, 8 | 13 | 18 | 23) || matches!(c, b'0'..=b'9' | b'a'..=b'f')
        })
}

pub fn is_claude_host_id(s: &str) -> bool {
    s.strip_prefix("local_").is_some_and(is_uuid_lower)
}

pub fn is_claude_cli_process_task_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("claude-cli-process-") else {
        return false;
    };
    let Some((pid, token)) = rest.split_once('-') else {
        return false;
    };
    !pid.is_empty()
        && !pid.starts_with('0')
        && pid.bytes().all(|b| b.is_ascii_digit())
        && is_hex_lower(token, 32)
}

pub fn is_claude_desktop_process_task_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("claude-desktop-process-") else {
        return false;
    };
    let Some((pid, token)) = rest.split_once('-') else {
        return false;
    };
    !pid.is_empty()
        && !pid.starts_with('0')
        && pid.bytes().all(|b| b.is_ascii_digit())
        && is_hex_lower(token, 32)
}

pub fn is_claude_windows_process_task_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("claude-windows-process-") else {
        return false;
    };
    let Some((pid, stamp)) = rest.split_once('-') else {
        return false;
    };
    !pid.is_empty()
        && !pid.starts_with('0')
        && pid.bytes().all(|b| b.is_ascii_digit())
        && (14..=21).contains(&stamp.len())
        && stamp.bytes().all(|b| b.is_ascii_digit())
}

pub fn is_antigravity_conversation_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.trim() == s
        && s != "unknown"
        && !s.starts_with("antigravity-app-process-")
        && !s.chars().any(char::is_control)
}

/// Exact match for `ANTIGRAVITY_APP_TASK_ID`:
/// `^antigravity-app-process-[1-9][0-9]*-[A-Za-z]{3} [A-Za-z]{3} [1-9][0-9]? [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$`
pub fn is_valid_antigravity_process_task_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("antigravity-app-process-") else {
        return false;
    };
    let Some((pid, lstart)) = rest.split_once('-') else {
        return false;
    };
    if pid.is_empty() || pid.starts_with('0') || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let parts: Vec<&str> = lstart.split(' ').collect();
    if parts.len() != 5 {
        return false;
    }
    let [wd, mon, day, hms, yr] = [parts[0], parts[1], parts[2], parts[3], parts[4]];
    let is_alpha3 = |v: &str| v.len() == 3 && v.bytes().all(|b| b.is_ascii_alphabetic());
    let day_ok = matches!(day.len(), 1 | 2)
        && !day.starts_with('0')
        && day.bytes().all(|b| b.is_ascii_digit());
    let hb = hms.as_bytes();
    let hms_ok = hb.len() == 8
        && hb[2] == b':'
        && hb[5] == b':'
        && hb[0].is_ascii_digit()
        && hb[1].is_ascii_digit()
        && hb[3].is_ascii_digit()
        && hb[4].is_ascii_digit()
        && hb[6].is_ascii_digit()
        && hb[7].is_ascii_digit();
    let yr_ok = yr.len() == 4 && yr.bytes().all(|b| b.is_ascii_digit());
    is_alpha3(wd) && is_alpha3(mon) && day_ok && hms_ok && yr_ok
}

pub fn valid_host_session_id(spec: &BuiltinHostSpec, value: &str) -> bool {
    match spec.lane {
        BuiltinHostLane::Claude => is_claude_host_id(value),
        BuiltinHostLane::Codex | BuiltinHostLane::GrokBuild => is_uuid_lower(value),
        BuiltinHostLane::Antigravity => is_antigravity_conversation_id(value),
    }
}

/// Bit-for-bit compatible Claude process task ID hash (`claude-process-start-v1:<started_at_ms>`).
pub fn claude_process_task_id(family: &str, pid: u32, started_at_ms: i64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("claude-process-start-v1:{started_at_ms}").as_bytes());
    let digest = hex_lower(&hasher.finalize());
    format!("claude-{family}-process-{pid}-{}", &digest[..32])
}

pub const fn codex_floor_started_at_ms(raw_ms: i64) -> i64 {
    (raw_ms / 1000) * 1000
}

/// Bit-for-bit compatible connector task ID (`sha256(JSON.stringify([id, project_id, session]))`).
pub fn connector_task_id(connector_id: &str, project_id: &str, session: &str) -> String {
    let encoded = serde_json::to_string(&(connector_id, project_id, session)).expect("tuple serializes");
    sha256_hex(encoded.as_bytes())
}

/// Bit-for-bit compatible connector completion ID (`sha256(JSON.stringify([task_id, completion]))`).
pub fn connector_completion_id(task_id: &str, completion: &str) -> String {
    let encoded = serde_json::to_string(&(task_id, completion)).expect("tuple serializes");
    sha256_hex(encoded.as_bytes())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_lower(&hasher.finalize())
}

pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
