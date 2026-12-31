use crate::identity::format_macos_lstart_utc;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub const MACOS_PROCESS_SNAPSHOT_ROW_LIMIT: usize = 4_096;
pub const WINDOWS_PROCESS_SNAPSHOT_LIMIT: usize = 64;
pub const MAX_ORCHESTRATOR_ANCESTORS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProcessSnapshotCoverage {
    Complete,
    /// Enumeration truncated, hit row bound, or timed out — FORBIDS negative session retirement!
    Partial,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessRow {
    pub pid: u32,
    pub parent_pid: u32,
    /// High-precision birth time `(unix_seconds, microseconds)` on macOS; `(unix_seconds, subsec_micros)` on Windows.
    pub birth_us: (u64, u64),
    /// Second-resolution UTC milliseconds (`birth_us.0 * 1000`) matching Claude/Codex compatibility hashes.
    pub started_at_ms: i64,
    /// Canonical start identity (`Mon Jun 1 10:00:00 2026` on macOS, ISO-8601 UTC on Windows).
    pub start_identity: String,
    /// Process state string (`R`/`S`/`T`/`Z`/`X` etc.).
    pub state: String,
    /// Controlling TTY without `/dev/` prefix (empty or `??` when headless).
    pub terminal_tty: String,
    /// Executable path or process image name (never argv / command line).
    pub executable: String,
    /// Optional structured CWD when already known (never fabricated on Windows).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

impl ProcessRow {
    pub fn is_zombie_or_exiting(&self) -> bool {
        self.state
            .as_bytes()
            .first()
            .is_some_and(|b| matches!(b.to_ascii_uppercase(), b'Z' | b'X'))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessSnapshot {
    pub collected_at_ms: i64,
    pub completed_at_ms: i64,
    pub coverage: ProcessSnapshotCoverage,
    pub rows: Vec<ProcessRow>,
}

impl ProcessSnapshot {
    pub fn is_complete(&self) -> bool {
        self.coverage == ProcessSnapshotCoverage::Complete
    }

    pub fn by_pid(&self) -> BTreeMap<u32, &ProcessRow> {
        self.rows.iter().map(|row| (row.pid, row)).collect()
    }
}

/// Non-atomic CWD observation invariant:
/// strictly distinguishes exit, PID reuse, core read failure, optional metadata omission,
/// and honest Windows CWD unavailability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CwdObservation {
    Resolved { path: String },
    ProcessExited,
    PidReused,
    CoreReadFailed,
    OptionalMetadataUnavailable,
    WindowsCwdUnavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalApp {
    Terminal,
    Iterm2,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessOrchestration {
    pub orchestrator_agent: &'static str,
    pub delegation_origin: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalSessionPlan {
    pub pid: u32,
    pub tty: String,
    pub terminal_app: TerminalApp,
    pub cwd: Option<String>,
    pub workspace_fallback: bool,
}

pub trait ProcessEnumerator: Send + Sync {
    fn enumerate_snapshot(&self, now_ms: i64) -> ProcessSnapshot;
    fn observe_cwd(&self, row: &ProcessRow) -> CwdObservation;
    fn is_pid_alive(&self, pid: u32) -> bool;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NativeProcessEnumerator;

impl ProcessEnumerator for NativeProcessEnumerator {
    fn enumerate_snapshot(&self, now_ms: i64) -> ProcessSnapshot {
        #[cfg(target_os = "macos")]
        {
            macos::enumerate_snapshot(now_ms)
        }
        #[cfg(target_os = "windows")]
        {
            windows_native::enumerate_snapshot(now_ms)
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            ProcessSnapshot {
                collected_at_ms: now_ms,
                completed_at_ms: now_ms,
                coverage: ProcessSnapshotCoverage::Partial,
                rows: Vec::new(),
            }
        }
    }

    fn observe_cwd(&self, row: &ProcessRow) -> CwdObservation {
        #[cfg(target_os = "macos")]
        {
            macos::observe_cwd(row)
        }
        #[cfg(target_os = "windows")]
        {
            let _ = row;
            CwdObservation::WindowsCwdUnavailable
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = row;
            CwdObservation::OptionalMetadataUnavailable
        }
    }

    fn is_pid_alive(&self, pid: u32) -> bool {
        #[cfg(unix)]
        {
            if pid == 0 || pid > i32::MAX as u32 {
                return false;
            }
            // SAFETY: signal 0 performs only a kernel liveness/existence check.
            let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
            if res == 0 {
                return true;
            }
            std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
        }
        #[cfg(windows)]
        {
            windows_native::is_pid_alive(pid)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = pid;
            false
        }
    }
}

pub fn sanitize_tty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let tty = trimmed.strip_prefix("/dev/").unwrap_or(trimmed);
    if tty.is_empty() || tty == "??" || tty.len() > 64 {
        return None;
    }
    let valid = tty.split('/').all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    });
    valid.then(|| tty.to_owned())
}

pub fn matches_terminal_host(executable: &str, allow_bare_terminal_name: bool) -> bool {
    let lower = executable.trim().replace('\\', "/").to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or("");
    if lower.is_empty() {
        return false;
    }
    lower.ends_with("/terminal.app/contents/macos/terminal")
        || lower.ends_with("/iterm.app/contents/macos/iterm2")
        || lower.ends_with("/iterm2.app/contents/macos/iterm2")
        || (allow_bare_terminal_name && matches!(base, "terminal" | "iterm2"))
        || base.starts_with("itermserver")
        || lower.contains("ptyhost")
        || lower.contains("helper (pty)")
        || lower.contains("node-pty")
        || lower.contains("cursor helper")
        || lower.contains("grok build helper")
        || lower.contains("antigravity helper")
        || lower.contains("code helper")
        || lower.contains("electron helper")
        || matches!(
            base,
            "warp"
                | "ghostty"
                | "alacritty"
                | "kitty"
                | "wezterm"
                | "wezterm-gui"
                | "tmux"
                | "screen"
        )
}

pub fn is_strict_terminal_host(executable: &str) -> bool {
    matches_terminal_host(executable, false)
}

pub fn is_interactive_terminal_ancestor(executable: &str) -> bool {
    matches_terminal_host(executable, true)
}

pub fn is_versioned_claude_binary(lower: &str, base: &str) -> bool {
    !base.is_empty()
        && base.as_bytes()[0].is_ascii_digit()
        && base
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        && (lower.ends_with(&format!("/claude/versions/{base}"))
            || lower.ends_with(&format!("/claude-code/versions/{base}")))
}

pub fn is_claude_cli(executable: &str) -> bool {
    let lower = executable.trim().replace('\\', "/").to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or("");
    (matches!(base, "claude" | "claude.exe") || is_versioned_claude_binary(&lower, base))
        && !lower.contains("coding_lights")
        && !lower.contains("coding-lights")
        && !lower.contains("/claude.app/")
}

pub fn cli_agent_from_executable(executable: &str) -> Option<&'static str> {
    let lower = executable.trim().replace('\\', "/").to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or("");
    if lower.is_empty() || lower.contains("coding_lights") || lower.contains("coding-lights") {
        return None;
    }
    if base == "agy" {
        return Some("antigravity");
    }
    if (base == "codex" || base == "openai-codex") && !lower.contains("/codex.app/") {
        return Some("codex-desktop");
    }
    if (base == "claude" || is_versioned_claude_binary(&lower, base))
        && !lower.contains("/claude.app/")
    {
        return Some("claude-code");
    }
    if base == "cursor-agent" || base == "grok-build" {
        return Some("grok-build");
    }
    None
}

/// Strict executable classification used by `native-helper` when inferring whether a
/// Hook process is a delegated child of another AI host. Intentionally narrower than
/// `orchestrator_agent_from_executable` (which collectors use for presence/nesting) so
/// generic IDE wrappers (`Cursor.app`, `ChatGPT.app`) never cause Claude Hook approval
/// events to be dropped as delegated tasks, while `Codex.app/Contents/Resources/codex`
/// continues to be recognized as `codex-desktop`.
pub fn hook_delegation_orchestrator_from_executable(executable: &str) -> Option<&'static str> {
    let lower = executable.trim().to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or("");
    if lower.is_empty() || lower.contains("coding_lights") || lower.contains("coding-lights") {
        return None;
    }
    if base == "agy"
        || (lower.contains("/antigravity.app/contents/macos/") && base == "antigravity")
        || (lower.contains("/antigravity.app/") && base.starts_with("language_server"))
        || (lower.contains("antigravity") && base.starts_with("language_server_macos"))
    {
        return Some("antigravity");
    }
    if base == "codex" {
        return Some("codex-desktop");
    }
    if base == "claude" || is_versioned_claude_binary(&lower, base) {
        return Some("claude-code");
    }
    if base == "cursor-agent" || base == "grok-build" {
        return Some("grok-build");
    }
    None
}

pub fn orchestrator_agent_from_executable(executable: &str) -> Option<&'static str> {
    if let Some(cli) = cli_agent_from_executable(executable) {
        return Some(cli);
    }
    let lower = executable.trim().replace('\\', "/").to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or("");
    if lower.is_empty() || lower.contains("coding_lights") || lower.contains("coding-lights") {
        return None;
    }
    if (lower.contains("/antigravity.app/contents/macos/") && base == "antigravity")
        || (lower.contains("/antigravity.app/") && base.starts_with("language_server"))
        || (lower.contains("antigravity") && base.starts_with("language_server_macos"))
    {
        return Some("antigravity");
    }
    if (lower.contains("/codex.app/contents/macos/") && base == "codex")
        || (lower.contains("/chatgpt.app/contents/macos/") && base == "chatgpt")
    {
        return Some("codex-desktop");
    }
    if lower.contains("/claude.app/contents/macos/") && base == "claude" {
        return Some("claude-code");
    }
    if (lower.contains("/cursor.app/contents/macos/")
        || lower.contains("/grok build.app/contents/macos/"))
        && matches!(base, "cursor" | "grok build")
    {
        return Some("grok-build");
    }
    None
}

pub fn is_nested_cli_process(
    rows: &[ProcessRow],
    pid: u32,
    self_agent: &str,
    candidate_pids: Option<&BTreeSet<u32>>,
) -> bool {
    let by_pid: BTreeMap<u32, &ProcessRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let Some(start) = by_pid.get(&pid) else {
        return false;
    };
    let mut visited = BTreeSet::from([pid]);
    let mut current_pid = start.parent_pid;
    for _ in 0..MAX_ORCHESTRATOR_ANCESTORS {
        if current_pid <= 1 || !visited.insert(current_pid) {
            break;
        }
        let Some(ancestor) = by_pid.get(&current_pid) else {
            break;
        };
        if is_interactive_terminal_ancestor(&ancestor.executable) {
            break;
        }
        if cli_agent_from_executable(&ancestor.executable) == Some(self_agent)
            && candidate_pids.is_none_or(|set| set.contains(&current_pid))
        {
            return true;
        }
        current_pid = ancestor.parent_pid;
    }
    false
}

pub fn resolve_process_orchestration(
    rows: &[ProcessRow],
    pid: u32,
    self_agent: &str,
) -> Option<ProcessOrchestration> {
    let by_pid: BTreeMap<u32, &ProcessRow> = rows.iter().map(|r| (r.pid, r)).collect();
    let start = by_pid.get(&pid)?;
    let mut visited = BTreeSet::from([pid]);
    let mut current_pid = start.parent_pid;
    let mut outermost: Option<&'static str> = None;
    for _ in 0..MAX_ORCHESTRATOR_ANCESTORS {
        if current_pid <= 1 || !visited.insert(current_pid) {
            break;
        }
        let Some(ancestor) = by_pid.get(&current_pid) else {
            break;
        };
        if is_interactive_terminal_ancestor(&ancestor.executable) {
            break;
        }
        if let Some(matched) = orchestrator_agent_from_executable(&ancestor.executable)
            && matched != self_agent
        {
            outermost = Some(matched);
        }
        current_pid = ancestor.parent_pid;
    }
    outermost.map(|orchestrator_agent| ProcessOrchestration {
        orchestrator_agent,
        delegation_origin: "agent_executor",
    })
}

/// Identifies the owning macOS terminal application (`Terminal.app` or `iTerm2`) by walking
/// process ancestors on macOS.
pub fn terminal_app_for_pid(
    pid: u32,
    by_pid: &BTreeMap<u32, &ProcessRow>,
    strict_executable: bool,
) -> Option<TerminalApp> {
    let mut visited = BTreeSet::new();
    let mut current = by_pid.get(&pid).copied();
    while let Some(row) = current {
        if !visited.insert(row.pid) || row.is_zombie_or_exiting() {
            return None;
        }
        if strict_executable {
            let exe = row.executable.as_str();
            if exe.starts_with('/') {
                if exe.ends_with("/Terminal.app/Contents/MacOS/Terminal") {
                    return Some(TerminalApp::Terminal);
                }
                if is_iterm_strict_path(exe) {
                    return Some(TerminalApp::Iterm2);
                }
            }
        } else {
            let lower = row.executable.to_ascii_lowercase();
            if lower.ends_with("/terminal.app/contents/macos/terminal") || lower.trim() == "terminal"
            {
                return Some(TerminalApp::Terminal);
            }
            if lower.ends_with("/iterm.app/contents/macos/iterm2")
                || lower.ends_with("/iterm2.app/contents/macos/iterm2")
                || is_iterm_strict_path(&lower)
                || lower.trim() == "iterm2"
            {
                return Some(TerminalApp::Iterm2);
            }
        }
        current = by_pid.get(&row.parent_pid).copied();
    }
    None
}

fn is_iterm_strict_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with("/iterm.app/contents/macos/iterm2")
        || lower.ends_with("/iterm2.app/contents/macos/iterm2")
    {
        return true;
    }
    for prefix in ["/iterm.app/contents/", "/iterm2.app/contents/"] {
        if let Some((_, rest)) = lower.split_once(prefix) {
            let parts: Vec<&str> = rest.split('/').collect();
            if parts.len() == 2 && parts[1].starts_with("itermserver") {
                return true;
            }
        }
    }
    false
}

/// Plans a native terminal jump using the live `ProcessSnapshot` and `ProcessEnumerator`
/// Plans terminal navigation metadata for a resolved host process.
pub fn plan_terminal_session(
    enumerator: &dyn ProcessEnumerator,
    snapshot: &ProcessSnapshot,
    tool: &str,
    cwd: Option<&str>,
    project_name: &str,
    stored_tty: Option<&str>,
) -> Option<TerminalSessionPlan> {
    let normalized_stored = match stored_tty {
        Some(raw) => {
            let stripped = raw.strip_prefix("/dev/").unwrap_or(raw);
            if !is_darwin_tty_name(stripped) {
                return None;
            }
            Some(stripped.to_owned())
        }
        None => None,
    };

    let by_pid = snapshot.by_pid();
    let mut matches: Vec<TerminalSessionPlan> = Vec::new();
    for row in &snapshot.rows {
        if row.is_zombie_or_exiting() || !is_darwin_tty_name(&row.terminal_tty) {
            continue;
        }
        if let Some(ref expected_tty) = normalized_stored
            && row.terminal_tty != *expected_tty
        {
            continue;
        }
        let lower = row.executable.to_ascii_lowercase();
        let base = lower.rsplit('/').next().unwrap_or("");
        let tool_matches = match tool {
            "claude" | "claude-code" => {
                (base == "claude"
                    || base == "claude-code"
                    || is_versioned_claude_binary(&lower, base))
                    && !lower.contains("/claude.app/")
            }
            "codex" | "codex-desktop" => {
                (base == "codex" || base == "openai-codex") && !lower.contains("/codex.app/")
            }
            other => base == other && !lower.contains("/claude.app/") && !lower.contains("/codex.app/"),
        };
        if !tool_matches {
            continue;
        }
        let Some(terminal_app) = terminal_app_for_pid(row.pid, &by_pid, false) else {
            continue;
        };
        let resolved_cwd = if normalized_stored.is_some() {
            None
        } else if let Some(ref c) = row.cwd {
            Some(c.clone())
        } else {
            match enumerator.observe_cwd(row) {
                CwdObservation::Resolved { path } => Some(path),
                _ => None,
            }
        };
        matches.push(TerminalSessionPlan {
            pid: row.pid,
            tty: row.terminal_tty.clone(),
            terminal_app,
            cwd: resolved_cwd,
            workspace_fallback: normalized_stored.is_none(),
        });
    }

    if normalized_stored.is_some() {
        return unique_terminal_plan(matches);
    }

    if let Some(target_cwd) = cwd.filter(|s| !s.trim().is_empty()) {
        let exact: Vec<TerminalSessionPlan> = matches
            .iter()
            .filter(|m| m.cwd.as_deref().is_some_and(|c| same_fs_path(c, target_cwd)))
            .cloned()
            .collect();
        if let Some(plan) = unique_terminal_plan(exact) {
            return Some(plan);
        }
    }

    let target_label = normalize_project_label(project_name);
    if target_label.is_empty() {
        return None;
    }
    let by_name: Vec<TerminalSessionPlan> = matches
        .into_iter()
        .filter(|m| {
            m.cwd.as_deref().is_some_and(|c| {
                Path::new(c)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|b| normalize_project_label(b) == target_label)
            })
        })
        .collect();
    unique_terminal_plan(by_name)
}

fn unique_terminal_plan(plans: Vec<TerminalSessionPlan>) -> Option<TerminalSessionPlan> {
    let mut unique: BTreeMap<(u8, String), TerminalSessionPlan> = BTreeMap::new();
    for p in plans {
        let app_key = match p.terminal_app {
            TerminalApp::Terminal => 0,
            TerminalApp::Iterm2 => 1,
        };
        unique.entry((app_key, p.tty.clone())).or_insert(p);
    }
    if unique.len() == 1 {
        unique.into_values().next()
    } else {
        None
    }
}

fn same_fs_path(a: &str, b: &str) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(pa), Ok(pb)) => pa == pb,
        _ => Path::new(a) == Path::new(b),
    }
}

fn normalize_project_label(value: &str) -> String {
    value
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .collect()
}

fn is_darwin_tty_name(tty: &str) -> bool {
    tty.strip_prefix("tty")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowsProcessKind {
    Claude,
    Codex,
    GrokBuildDesktopOrCli,
    GrokBuildAgent,
}

impl WindowsProcessKind {
    pub const fn canonical_agent(self) -> &'static str {
        match self {
            Self::Claude => "claude-code",
            Self::Codex => "codex-desktop",
            Self::GrokBuildDesktopOrCli | Self::GrokBuildAgent => "grok-build",
        }
    }
}

/// Classifies a Windows process strictly by its image filename and executable path.
pub fn classify_windows_process(name: &str, executable_path: Option<&str>) -> Option<WindowsProcessKind> {
    let base = windows_basename(name).to_ascii_lowercase();
    if base.is_empty() {
        return None;
    }
    let direct = if base.ends_with(".exe") {
        base
    } else {
        format!("{base}.exe")
    };
    if let Some(path) = executable_path.filter(|p| !p.trim().is_empty()) {
        let path_base = windows_basename(path).to_ascii_lowercase();
        if !path_base.is_empty() && path_base != direct {
            return None;
        }
    }
    match direct.as_str() {
        "codex.exe" => Some(WindowsProcessKind::Codex),
        "claude.exe" => Some(WindowsProcessKind::Claude),
        "cursor.exe" => Some(WindowsProcessKind::GrokBuildDesktopOrCli),
        "cursor-agent.exe" => Some(WindowsProcessKind::GrokBuildAgent),
        _ => None,
    }
}

fn windows_basename(raw: &str) -> &str {
    raw.trim().rsplit(['\\', '/']).next().unwrap_or("")
}

pub fn format_lstart_for_birth_sec(birth_sec: u64) -> Option<String> {
    i64::try_from(birth_sec).ok().and_then(format_macos_lstart_utc)
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BsdProcessIdentity {
    pub pid: u32,
    pub ppid: u32,
    pub uid: libc::uid_t,
    pub tty_device: Option<u32>,
    pub foreground: bool,
    pub birth: (u64, u64),
}

#[cfg(target_os = "macos")]
pub use macos::{
    read_executable as read_process_executable,
    read_owned_identity as read_owned_process_identity,
    resolve_tty_name as resolve_tty_device_name,
    tty_node as tty_device_node,
};

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::ffi::CStr;
    use std::mem::{size_of, MaybeUninit};
    use std::os::unix::fs::{FileTypeExt, MetadataExt};

    const PROC_UID_ONLY: u32 = 4;
    const PROC_PIDTBSDINFO: libc::c_int = 3;
    const PROC_PIDVNODEPATHINFO: libc::c_int = 9;
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;
    const NO_DEVICE: u32 = u32::MAX;
    const PROCESS_IN_EXIT: u32 = 4;

    unsafe extern "C" {
        fn devname_r(
            device: libc::dev_t,
            mode: libc::mode_t,
            buffer: *mut libc::c_char,
            length: libc::c_int,
        ) -> *mut libc::c_char;
        fn proc_listpids(
            kind: u32,
            typeinfo: u32,
            buffer: *mut libc::c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
    }

    enum BsdInfoLookup {
        Found(Box<libc::proc_bsdinfo>),
        Exited,
        PermissionDenied,
        ReadFailed,
    }

    fn read_bsd_info(pid: u32) -> BsdInfoLookup {
        let Ok(native_pid) = libc::pid_t::try_from(pid) else {
            return BsdInfoLookup::ReadFailed;
        };
        let mut buffer = MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let capacity = size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: PROC_PIDTBSDINFO writes one fixed-size proc_bsdinfo record.
        let len = unsafe {
            libc::proc_pidinfo(
                native_pid,
                PROC_PIDTBSDINFO,
                0,
                buffer.as_mut_ptr().cast(),
                capacity,
            )
        };
        if len <= 0 {
            let err = std::io::Error::last_os_error().raw_os_error();
            if err == Some(libc::ESRCH) {
                return BsdInfoLookup::Exited;
            }
            // On macOS, `proc_pidinfo` may return 0 without setting ESRCH on a non-existent PID;
            // corroborate with `kill(pid, 0)` to distinguish true exit from an alive unreadable process.
            let alive_check = unsafe { libc::kill(native_pid, 0) };
            let kill_err = std::io::Error::last_os_error().raw_os_error();
            if alive_check != 0 && kill_err == Some(libc::ESRCH) {
                return BsdInfoLookup::Exited;
            }
            return if err == Some(libc::EPERM) || kill_err == Some(libc::EPERM) {
                BsdInfoLookup::PermissionDenied
            } else {
                BsdInfoLookup::ReadFailed
            };
        }
        if len != capacity {
            return BsdInfoLookup::ReadFailed;
        }
        // SAFETY: proc_pidinfo wrote the full proc_bsdinfo record.
        let info = unsafe { buffer.assume_init() };
        if info.pbi_pid != pid || info.pbi_start_tvusec >= 1_000_000 {
            return BsdInfoLookup::ReadFailed;
        }
        BsdInfoLookup::Found(Box::new(info))
    }

    pub fn read_owned_identity(pid: u32, uid: libc::uid_t) -> Option<BsdProcessIdentity> {
        let BsdInfoLookup::Found(row) = read_bsd_info(pid) else {
            return None;
        };
        if row.pbi_ppid == pid
            || row.pbi_uid != uid
            || row.pbi_ruid != uid
            || !matches!(row.pbi_status, 2..=4)
            || row.pbi_flags & PROCESS_IN_EXIT != 0
            || row.pbi_start_tvsec == 0
        {
            return None;
        }
        Some(BsdProcessIdentity {
            pid,
            ppid: row.pbi_ppid,
            uid,
            tty_device: (row.e_tdev != NO_DEVICE).then_some(row.e_tdev),
            foreground: row.pbi_pgid != 0 && row.pbi_pgid == row.e_tpgid,
            birth: (row.pbi_start_tvsec, row.pbi_start_tvusec),
        })
    }

    pub fn read_executable(pid: u32) -> Option<String> {
        let native_pid = libc::pid_t::try_from(pid).ok()?;
        let mut buffer = [0u8; PROC_PIDPATHINFO_MAXSIZE];
        // SAFETY: proc_pidpath writes up to buffer.len() bytes into buffer.
        let len = unsafe {
            libc::proc_pidpath(native_pid, buffer.as_mut_ptr().cast(), buffer.len() as u32)
        };
        if len <= 0 || len as usize >= buffer.len() {
            return None;
        }
        let path = CStr::from_bytes_until_nul(&buffer).ok()?.to_str().ok()?;
        (path.starts_with('/') && path.len() == len as usize).then(|| path.to_owned())
    }

    fn read_vnode_cwd(pid: u32) -> Option<String> {
        let native_pid = libc::pid_t::try_from(pid).ok()?;
        let mut info = MaybeUninit::<libc::proc_vnodepathinfo>::uninit();
        let capacity = size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        // SAFETY: PROC_PIDVNODEPATHINFO writes one proc_vnodepathinfo struct.
        let len = unsafe {
            libc::proc_pidinfo(
                native_pid,
                PROC_PIDVNODEPATHINFO,
                0,
                info.as_mut_ptr().cast(),
                capacity,
            )
        };
        if len != capacity {
            return None;
        }
        // SAFETY: proc_pidinfo wrote the full proc_vnodepathinfo struct.
        let info = unsafe { info.assume_init() };
        let bytes: &[u8] = unsafe {
            std::slice::from_raw_parts(
                info.pvi_cdir.vip_path.as_ptr().cast::<u8>(),
                std::mem::size_of_val(&info.pvi_cdir.vip_path),
            )
        };
        let path = CStr::from_bytes_until_nul(bytes).ok()?.to_str().ok()?;
        if path.starts_with('/') && !path.chars().any(char::is_control) && path.len() <= 4096 {
            Some(path.to_owned())
        } else {
            None
        }
    }

    pub fn tty_node(tty: &str) -> Option<std::fs::Metadata> {
        if let Some(pts) = tty.strip_prefix("pts/") {
            if pts.is_empty() || !pts.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            if !std::fs::symlink_metadata("/dev/pts").ok()?.is_dir() {
                return None;
            }
        } else if tty != "console"
            && !(tty.starts_with("tty") && tty.len() > 3 && !tty.contains('/'))
        {
            return None;
        }
        let meta = std::fs::symlink_metadata(Path::new("/dev").join(tty)).ok()?;
        meta.file_type().is_char_device().then_some(meta)
    }

    pub fn resolve_tty_name(device: u32) -> Option<String> {
        if device == NO_DEVICE {
            return None;
        }
        let mut buffer = [0u8; 128];
        // SAFETY: devname_r writes NUL-terminated char device name into buffer.
        let ptr = unsafe {
            devname_r(
                device as libc::dev_t,
                libc::S_IFCHR,
                buffer.as_mut_ptr().cast(),
                buffer.len() as libc::c_int,
            )
        };
        if ptr.is_null() {
            return None;
        }
        let raw = CStr::from_bytes_until_nul(&buffer).ok()?.to_str().ok()?;
        let tty = sanitize_tty(raw)?;
        (tty_node(&tty)?.rdev() == u64::from(device)).then_some(tty)
    }

    fn state_string(info: &libc::proc_bsdinfo) -> String {
        if info.pbi_status == 5 {
            "Z".to_owned()
        } else if info.pbi_flags & PROCESS_IN_EXIT != 0 {
            "X".to_owned()
        } else if info.pbi_status == 4 {
            "T".to_owned()
        } else if info.pbi_status == 2 {
            "R".to_owned()
        } else {
            "S".to_owned()
        }
    }

    fn fallback_comm(info: &libc::proc_bsdinfo) -> String {
        let name_bytes: &[u8] = unsafe {
            std::slice::from_raw_parts(
                info.pbi_name.as_ptr().cast::<u8>(),
                std::mem::size_of_val(&info.pbi_name),
            )
        };
        if let Some(s) = CStr::from_bytes_until_nul(name_bytes)
            .ok()
            .and_then(|c| c.to_str().ok())
        {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
        let comm_bytes: &[u8] = unsafe {
            std::slice::from_raw_parts(
                info.pbi_comm.as_ptr().cast::<u8>(),
                std::mem::size_of_val(&info.pbi_comm),
            )
        };
        CStr::from_bytes_until_nul(comm_bytes)
            .ok()
            .and_then(|c| c.to_str().ok())
            .map(|s| s.trim().to_owned())
            .unwrap_or_default()
    }

    pub fn enumerate_snapshot(collected_at_ms: i64) -> ProcessSnapshot {
        // SAFETY: geteuid has no preconditions.
        let uid = unsafe { libc::geteuid() };
        // Enumerate ONLY PIDs owned by current `uid` so system/root EPERM never masks
        // unreadable owned processes! `proc_listpids` returns bytes required/written.
        // SAFETY: null pointer queries the byte size required for current-user PIDs.
        let est_bytes = unsafe { proc_listpids(PROC_UID_ONLY, uid, std::ptr::null_mut(), 0) };
        if est_bytes <= 0 {
            return ProcessSnapshot {
                collected_at_ms,
                completed_at_ms: now_utc_ms(collected_at_ms),
                coverage: ProcessSnapshotCoverage::Partial,
                rows: Vec::new(),
            };
        }
        let est_pids = ((est_bytes as usize) / size_of::<libc::pid_t>())
            .saturating_add(128)
            .min(MACOS_PROCESS_SNAPSHOT_ROW_LIMIT * 4);
        let mut pids = vec![0 as libc::pid_t; est_pids];
        let buf_bytes = (pids.len() * size_of::<libc::pid_t>()) as libc::c_int;
        // SAFETY: pids is valid for buf_bytes.
        let written_bytes =
            unsafe { proc_listpids(PROC_UID_ONLY, uid, pids.as_mut_ptr().cast(), buf_bytes) };
        if written_bytes <= 0 {
            return ProcessSnapshot {
                collected_at_ms,
                completed_at_ms: now_utc_ms(collected_at_ms),
                coverage: ProcessSnapshotCoverage::Partial,
                rows: Vec::new(),
            };
        }
        let count = (written_bytes as usize) / size_of::<libc::pid_t>();
        let mut coverage = if count >= pids.len() {
            ProcessSnapshotCoverage::Partial
        } else {
            ProcessSnapshotCoverage::Complete
        };
        pids.truncate(count);

        let mut rows = Vec::new();
        let mut seen = BTreeSet::new();
        for raw_pid in pids {
            if raw_pid <= 0 {
                continue;
            }
            let pid = raw_pid as u32;
            if !seen.insert(pid) {
                continue;
            }
            let info = match read_bsd_info(pid) {
                BsdInfoLookup::Found(info) => info,
                // SIP/entitlement-hardened macOS system daemons owned by current UID legitimately
                // return EPERM; genuine exits return ESRCH. Non-EPERM/ESRCH errors mark Partial.
                BsdInfoLookup::Exited | BsdInfoLookup::PermissionDenied => continue,
                BsdInfoLookup::ReadFailed => {
                    coverage = ProcessSnapshotCoverage::Partial;
                    continue;
                }
            };
            if info.pbi_uid != uid && info.pbi_ruid != uid {
                continue;
            }
            if info.pbi_start_tvsec == 0 {
                continue;
            }
            let Some(start_identity) = format_lstart_for_birth_sec(info.pbi_start_tvsec) else {
                continue;
            };
            let Some(started_at_ms) = i64::try_from(info.pbi_start_tvsec)
                .ok()
                .and_then(|s| s.checked_mul(1000))
            else {
                continue;
            };
            let executable = read_executable(pid).unwrap_or_else(|| fallback_comm(&info));
            if executable.is_empty() {
                continue;
            }
            if rows.len() >= MACOS_PROCESS_SNAPSHOT_ROW_LIMIT {
                coverage = ProcessSnapshotCoverage::Partial;
                break;
            }
            let terminal_tty = resolve_tty_name(info.e_tdev).unwrap_or_else(|| "??".to_owned());
            rows.push(ProcessRow {
                pid,
                parent_pid: info.pbi_ppid,
                birth_us: (info.pbi_start_tvsec, info.pbi_start_tvusec),
                started_at_ms,
                start_identity,
                state: state_string(&info),
                terminal_tty,
                executable,
                cwd: None,
            });
        }
        if rows.is_empty() {
            coverage = ProcessSnapshotCoverage::Partial;
        }
        ProcessSnapshot {
            collected_at_ms,
            completed_at_ms: now_utc_ms(collected_at_ms),
            coverage,
            rows,
        }
    }

    pub fn observe_cwd(row: &ProcessRow) -> CwdObservation {
        let before = match read_bsd_info(row.pid) {
            BsdInfoLookup::Found(info) => info,
            BsdInfoLookup::Exited => return CwdObservation::ProcessExited,
            BsdInfoLookup::PermissionDenied | BsdInfoLookup::ReadFailed => {
                return CwdObservation::CoreReadFailed
            }
        };
        if (before.pbi_start_tvsec, before.pbi_start_tvusec) != row.birth_us {
            return CwdObservation::PidReused;
        }
        if before.pbi_status == 5 || before.pbi_flags & PROCESS_IN_EXIT != 0 {
            return CwdObservation::ProcessExited;
        }
        let cwd = read_vnode_cwd(row.pid);
        // Re-verify process identity after reading CWD to catch concurrent exit / PID reuse.
        let after = match read_bsd_info(row.pid) {
            BsdInfoLookup::Found(info) => info,
            BsdInfoLookup::Exited => return CwdObservation::ProcessExited,
            BsdInfoLookup::PermissionDenied | BsdInfoLookup::ReadFailed => {
                return CwdObservation::CoreReadFailed
            }
        };
        if (after.pbi_start_tvsec, after.pbi_start_tvusec) != row.birth_us {
            return CwdObservation::PidReused;
        }
        match cwd {
            Some(path) => CwdObservation::Resolved { path },
            None => CwdObservation::CoreReadFailed,
        }
    }

    fn now_utc_ms(fallback: i64) -> i64 {
        let ts = (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
        ts.max(fallback)
    }
}

#[cfg(target_os = "windows")]
mod windows_native {
    use super::*;
    use crate::identity::format_windows_filetime_utc;
    use std::ffi::OsString;
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_NO_MORE_FILES, FILETIME,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const STILL_ACTIVE: u32 = 259;

    pub fn enumerate_snapshot(collected_at_ms: i64) -> ProcessSnapshot {
        // SAFETY: CreateToolhelp32Snapshot takes fixed flags and returns a handle or INVALID_HANDLE_VALUE.
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return ProcessSnapshot {
                collected_at_ms,
                completed_at_ms: now_utc_ms(collected_at_ms),
                coverage: ProcessSnapshotCoverage::Partial,
                rows: Vec::new(),
            };
        }
        let mut rows = Vec::new();
        let mut coverage = ProcessSnapshotCoverage::Complete;
        let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;

        // SAFETY: entry.dwSize is initialized and snap is a live ToolHelp snapshot handle.
        let mut ok = unsafe { Process32FirstW(snap, &mut entry) } != 0;
        if !ok {
            let err = unsafe { GetLastError() };
            if err != ERROR_NO_MORE_FILES {
                coverage = ProcessSnapshotCoverage::Partial;
            }
        }
        while ok {
            let pid = entry.th32ProcessID;
            let name_len = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let exe_name = OsString::from_wide(&entry.szExeFile[..name_len])
                .to_string_lossy()
                .into_owned();
            if pid > 0 && classify_windows_process(&exe_name, None).is_some() {
                if rows.len() >= WINDOWS_PROCESS_SNAPSHOT_LIMIT {
                    coverage = ProcessSnapshotCoverage::Partial;
                    break;
                }
                match query_process_identity(pid) {
                    IdentityResult::Found(full_path, creation_100ns) => {
                        if let Some(start_identity) = format_windows_filetime_utc(creation_100ns) {
                            const WINDOWS_TO_UNIX_100NS: u64 = 116_444_736_000_000_000;
                            let unix_100ns = creation_100ns.saturating_sub(WINDOWS_TO_UNIX_100NS);
                            let birth_sec = unix_100ns / 10_000_000;
                            let birth_usec = (unix_100ns % 10_000_000) / 10;
                            rows.push(ProcessRow {
                                pid,
                                parent_pid: entry.th32ParentProcessID,
                                birth_us: (birth_sec, birth_usec),
                                started_at_ms: (birth_sec as i64).saturating_mul(1000),
                                start_identity,
                                state: "R".to_owned(),
                                terminal_tty: String::new(),
                                executable: full_path.unwrap_or(exe_name),
                                cwd: None,
                            });
                        } else {
                            coverage = ProcessSnapshotCoverage::Partial;
                        }
                    }
                    IdentityResult::Exited => {}
                    IdentityResult::ReadFailed => {
                        coverage = ProcessSnapshotCoverage::Partial;
                    }
                }
            }
            // SAFETY: entry remains valid for Process32NextW.
            ok = unsafe { Process32NextW(snap, &mut entry) } != 0;
            if !ok {
                let err = unsafe { GetLastError() };
                if err != ERROR_NO_MORE_FILES {
                    coverage = ProcessSnapshotCoverage::Partial;
                }
            }
        }
        // SAFETY: snap is owned by this function.
        unsafe { CloseHandle(snap) };
        ProcessSnapshot {
            collected_at_ms,
            completed_at_ms: now_utc_ms(collected_at_ms),
            coverage,
            rows,
        }
    }

    enum IdentityResult {
        Found(Option<String>, u64),
        Exited,
        ReadFailed,
    }

    fn query_process_identity(pid: u32) -> IdentityResult {
        // SAFETY: OpenProcess with PROCESS_QUERY_LIMITED_INFORMATION is read-only.
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            let err = unsafe { GetLastError() };
            return if err == ERROR_ACCESS_DENIED {
                IdentityResult::ReadFailed
            } else {
                IdentityResult::Exited
            };
        }
        let mut creation: FILETIME = unsafe { zeroed() };
        let mut exit: FILETIME = unsafe { zeroed() };
        let mut kernel: FILETIME = unsafe { zeroed() };
        let mut user: FILETIME = unsafe { zeroed() };
        let times_ok = unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) } != 0;
        let full_path = if times_ok {
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            if unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) } != 0
                && len > 0
            {
                Some(OsString::from_wide(&buf[..len as usize]).to_string_lossy().into_owned())
            } else {
                None
            }
        } else {
            None
        };
        unsafe { CloseHandle(handle) };
        if !times_ok {
            return IdentityResult::ReadFailed;
        }
        let ticks = (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
        IdentityResult::Found(full_path, ticks)
    }

    pub fn is_pid_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let alive = unsafe { GetExitCodeProcess(handle, &mut code) } != 0 && code == STILL_ACTIVE;
        unsafe { CloseHandle(handle) };
        alive
    }

    fn now_utc_ms(fallback: i64) -> i64 {
        let ts = (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
        ts.max(fallback)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_libproc_enumerates_self_and_observes_cwd_and_detects_pid_reuse() {
        let enumerator = NativeProcessEnumerator;
        let now_ms = (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
        let snap = enumerator.enumerate_snapshot(now_ms);
        assert_eq!(snap.coverage, ProcessSnapshotCoverage::Complete);
        assert!(snap.completed_at_ms >= snap.collected_at_ms);

        let my_pid = std::process::id();
        let self_row = snap
            .rows
            .iter()
            .find(|r| r.pid == my_pid)
            .expect("current test process must be enumerated via libproc");
        assert!(self_row.executable.starts_with('/'));
        assert!(self_row.started_at_ms > 0);
        assert_eq!(self_row.started_at_ms % 1000, 0);
        assert!(enumerator.is_pid_alive(my_pid));

        let cwd_obs = enumerator.observe_cwd(self_row);
        match cwd_obs {
            CwdObservation::Resolved { path } => {
                let expected = std::fs::canonicalize(std::env::current_dir().unwrap()).unwrap();
                let observed = std::fs::canonicalize(&path).unwrap();
                assert_eq!(observed, expected);
            }
            other => panic!("expected Resolved CWD for self process, got {other:?}"),
        }

        // Simulate PID reuse: same PID, different birth timestamp -> MUST report PidReused.
        let mut reused = self_row.clone();
        reused.birth_us = (reused.birth_us.0.saturating_sub(10), reused.birth_us.1);
        assert_eq!(enumerator.observe_cwd(&reused), CwdObservation::PidReused);

        // Non-existent positive PID -> ProcessExited.
        let mut dead = self_row.clone();
        dead.pid = 99_999_999;
        assert_eq!(enumerator.observe_cwd(&dead), CwdObservation::ProcessExited);

        // Alive unreadable PID (root launchd, PID 1 -> EPERM) -> MUST be CoreReadFailed, NEVER ProcessExited!
        let mut unreadable = self_row.clone();
        unreadable.pid = 1;
        assert_eq!(
            enumerator.observe_cwd(&unreadable),
            CwdObservation::CoreReadFailed
        );
    }

    #[test]
    fn orchestration_stops_at_interactive_terminal_and_detects_nested_cli() {
        let rows = vec![
            ProcessRow {
                pid: 10,
                parent_pid: 1,
                birth_us: (1780308000, 0),
                started_at_ms: 1780308000000,
                start_identity: "Mon Jun 1 10:00:00 2026".to_owned(),
                state: "S".to_owned(),
                terminal_tty: "??".to_owned(),
                executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
                cwd: None,
            },
            ProcessRow {
                pid: 20,
                parent_pid: 10,
                birth_us: (1780308001, 0),
                started_at_ms: 1780308001000,
                start_identity: "Mon Jun 1 10:00:01 2026".to_owned(),
                state: "S".to_owned(),
                terminal_tty: "ttys001".to_owned(),
                executable: "/usr/local/bin/codex".to_owned(),
                cwd: None,
            },
            ProcessRow {
                pid: 30,
                parent_pid: 20,
                birth_us: (1780308002, 0),
                started_at_ms: 1780308002000,
                start_identity: "Mon Jun 1 10:00:02 2026".to_owned(),
                state: "S".to_owned(),
                terminal_tty: "ttys001".to_owned(),
                executable: "/usr/local/bin/codex".to_owned(),
                cwd: None,
            },
            ProcessRow {
                pid: 40,
                parent_pid: 10,
                birth_us: (1780308003, 0),
                started_at_ms: 1780308003000,
                start_identity: "Mon Jun 1 10:00:03 2026".to_owned(),
                state: "S".to_owned(),
                terminal_tty: "??".to_owned(),
                executable: "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (PTY).app/Contents/MacOS/Antigravity Helper (PTY)".to_owned(),
                cwd: None,
            },
            ProcessRow {
                pid: 50,
                parent_pid: 40,
                birth_us: (1780308004, 0),
                started_at_ms: 1780308004000,
                start_identity: "Mon Jun 1 10:00:04 2026".to_owned(),
                state: "S".to_owned(),
                terminal_tty: "ttys002".to_owned(),
                executable: "/usr/local/bin/claude".to_owned(),
                cwd: None,
            },
        ];

        let orch = resolve_process_orchestration(&rows, 20, "codex-desktop").unwrap();
        assert_eq!(orch.orchestrator_agent, "antigravity");
        assert!(is_nested_cli_process(&rows, 30, "codex-desktop", None));
        assert!(!is_nested_cli_process(&rows, 20, "codex-desktop", None));
        // Interactive IDE PTY helper barrier stops delegation attribution!
        assert!(resolve_process_orchestration(&rows, 50, "claude-code").is_none());
    }

    #[test]
    fn windows_classifier_validates_image_name_and_matching_path() {
        assert_eq!(
            classify_windows_process("codex.exe", Some(r"C:\Users\example\bin\codex.exe")),
            Some(WindowsProcessKind::Codex)
        );
        assert_eq!(
            classify_windows_process("claude", Some(r"C:\Tools\claude.exe")),
            Some(WindowsProcessKind::Claude)
        );
        assert_eq!(
            classify_windows_process("cursor-agent.exe", None),
            Some(WindowsProcessKind::GrokBuildAgent)
        );
        // Mismatched executable path basename is rejected.
        assert_eq!(
            classify_windows_process("codex.exe", Some(r"C:\Tools\other.exe")),
            None
        );
    }
}
