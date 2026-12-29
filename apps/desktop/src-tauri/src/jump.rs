use coding_lights_core::hosts::{
    is_antigravity_conversation_id, is_uuid_lower, BuiltinHostLane,
};
use coding_lights_core::types::{
    is_completion_status, ClientSurface, ANTIGRAVITY_APP_PROJECT_ID,
};
use coding_lights_engine::ResolvedJumpTarget as EngineJumpTarget;
use coding_lights_os_lite::process::{
    plan_terminal_session, terminal_app_for_pid, NativeProcessEnumerator, ProcessEnumerator,
    TerminalApp as OsTerminalApp,
};
use serde::{Deserialize, Serialize};
use tauri::Manager;
#[cfg(any(target_os = "macos", test))]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(target_os = "macos")]
use std::sync::Mutex;
use std::path::Path;
#[cfg(any(target_os = "macos", test))]
use std::{thread, time::Duration};
#[cfg(target_os = "macos")]
use std::{
    process::{Command, Output, Stdio},
    time::Instant,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeepLinkWakeLane {
    Codex,
    Claude,
    GrokBuild,
    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    Antigravity,
}

#[cfg(any(target_os = "macos", test))]
impl DeepLinkWakeLane {
    fn lane_name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::GrokBuild => "grok-build",
            Self::Antigravity => "antigravity",
        }
    }

    #[cfg(target_os = "macos")]
    fn builtin_lane(self) -> BuiltinHostLane {
        match self {
            Self::Codex => BuiltinHostLane::Codex,
            Self::Claude => BuiltinHostLane::Claude,
            Self::GrokBuild => BuiltinHostLane::GrokBuild,
            Self::Antigravity => BuiltinHostLane::Antigravity,
        }
    }

    #[cfg(target_os = "macos")]
    fn index(self) -> usize {
        match self {
            Self::Codex => 0,
            Self::Claude => 1,
            Self::GrokBuild => 2,
            Self::Antigravity => 3,
        }
    }
}

#[cfg(any(target_os = "macos", test))]
const DEEP_LINK_WAKE_DELAYS_MS: [u64; 2] = [500, 1_500];

#[cfg(target_os = "macos")]
static WAKE_EPOCH: AtomicU64 = AtomicU64::new(0);
#[cfg(target_os = "macos")]
static DEEP_LINK_WAKE_SEQS: [AtomicU64; 4] = [const { AtomicU64::new(0) }; 4];
#[cfg(target_os = "macos")]
#[derive(Default)]
struct CoalescedWakeState {
    active_epoch: Option<u64>,
    pending_again: bool,
}

#[cfg(target_os = "macos")]
static COMPLETION_WAKES: [Mutex<CoalescedWakeState>; 4] = [const {
    Mutex::new(CoalescedWakeState {
        active_epoch: None,
        pending_again: false,
    })
}; 4];

#[cfg(target_os = "macos")]
pub(crate) fn cancel_pending_wakes() {
    WAKE_EPOCH.fetch_add(1, Ordering::SeqCst);
    for seq in &DEEP_LINK_WAKE_SEQS {
        seq.fetch_add(1, Ordering::SeqCst);
    }
    for slot in &COMPLETION_WAKES {
        let mut state = slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.active_epoch = None;
        state.pending_again = false;
    }
}

#[cfg(target_os = "macos")]
fn setup_allows_lane(app: &tauri::AppHandle, lane: &str) -> bool {
    app.try_state::<std::sync::Mutex<crate::setup::SetupStatus>>()
        .and_then(|state| state.lock().ok().map(|s| s.allows_lane(lane)))
        .unwrap_or(false)
}

#[cfg(any(target_os = "macos", test))]
fn run_deep_link_wake_schedule<F>(
    counter: &AtomicU64,
    seq: u64,
    delays_ms: &[u64],
    mut wake: F,
) where
    F: FnMut(),
{
    for &delay_ms in delays_ms {
        if delay_ms > 0 {
            thread::sleep(Duration::from_millis(delay_ms));
        }
        if counter.load(Ordering::Relaxed) != seq {
            break;
        }
        wake();
    }
}

#[cfg(target_os = "macos")]
fn schedule_deep_link_wake(app: &tauri::AppHandle, lane: DeepLinkWakeLane) {
    if !setup_allows_lane(app, lane.lane_name()) {
        return;
    }
    let counter = &DEEP_LINK_WAKE_SEQS[lane.index()];
    let epoch = WAKE_EPOCH.load(Ordering::SeqCst);
    let seq = counter.fetch_add(1, Ordering::Relaxed) + 1;
    let wake_app = app.clone();
    thread::spawn(move || {
        run_deep_link_wake_schedule(counter, seq, &DEEP_LINK_WAKE_DELAYS_MS, || {
            if WAKE_EPOCH.load(Ordering::SeqCst) != epoch {
                return;
            }
            if !setup_allows_lane(&wake_app, lane.lane_name()) {
                return;
            }
            if let Some(rt) = wake_app.try_state::<crate::embedded_runtime::EmbeddedRuntime>() {
                rt.wake_lane(lane.builtin_lane());
            }
        });
    });
}

#[cfg(target_os = "macos")]
fn schedule_coalesced_completion_wake(app: &tauri::AppHandle, lane: DeepLinkWakeLane) -> bool {
    if !setup_allows_lane(app, lane.lane_name()) {
        return false;
    }
    let delivered = app
        .try_state::<crate::embedded_runtime::EmbeddedRuntime>()
        .is_some_and(|rt| rt.wake_lane(lane.builtin_lane()));
    if !delivered {
        return false;
    }
    let slot = &COMPLETION_WAKES[lane.index()];
    let epoch = {
        let mut state = slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let epoch = WAKE_EPOCH.load(Ordering::SeqCst);
        if state.active_epoch == Some(epoch) {
            state.pending_again = true;
            return true;
        }
        state.active_epoch = Some(epoch);
        state.pending_again = false;
        epoch
    };
    let wake_app = app.clone();
    thread::spawn(move || {
        loop {
            for &delay_ms in &DEEP_LINK_WAKE_DELAYS_MS {
                thread::sleep(Duration::from_millis(delay_ms));
                if WAKE_EPOCH.load(Ordering::SeqCst) != epoch
                    || !setup_allows_lane(&wake_app, lane.lane_name())
                {
                    let mut state = slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if state.active_epoch == Some(epoch) {
                        state.active_epoch = None;
                        state.pending_again = false;
                    }
                    return;
                }
                let delivered = wake_app
                    .try_state::<crate::embedded_runtime::EmbeddedRuntime>()
                    .is_some_and(|rt| rt.wake_lane(lane.builtin_lane()));
                if !delivered {
                    let mut state = slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if state.active_epoch == Some(epoch) {
                        state.active_epoch = None;
                        state.pending_again = false;
                    }
                    return;
                }
            }
            let mut state = slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.active_epoch != Some(epoch) {
                return;
            }
            if state.pending_again {
                state.pending_again = false;
            } else {
                state.active_epoch = None;
                return;
            }
        }
    });
    true
}

fn deep_link_follow_up(action: &JumpAction) -> Option<DeepLinkWakeLane> {
    match action {
        JumpAction::DeepLinkUri { uri } if uri.starts_with("codex://threads/") => {
            Some(DeepLinkWakeLane::Codex)
        }
        JumpAction::DeepLinkUri { uri } if uri.starts_with("claude://code/continue?session=") => {
            Some(DeepLinkWakeLane::Claude)
        }
        JumpAction::DeepLinkUri { uri }
            if uri.starts_with("cursor://anysphere.cursor-deeplink/agent?id=") =>
        {
            uri.strip_prefix("cursor://anysphere.cursor-deeplink/agent?id=")
                .and_then(|id| validated_thread_id(Some(id)).ok())
                .map(|_| DeepLinkWakeLane::GrokBuild)
        }
        _ => None,
    }
}

const ANTIGRAVITY_BUNDLE_ID: &str = "com.google.antigravity";
const CURSOR_BUNDLE_ID: &str = "com.todesktop.230313mzl4w4u92";
mod antigravity;
mod grok_build;
use antigravity::*;
#[cfg(target_os = "macos")]
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(target_os = "macos")]
const APPLE_SCRIPT_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(target_os = "macos")]
const APP_ACTIVATION_TIMEOUT: Duration = Duration::from_secs(3);
#[cfg(any(target_os = "macos", test))]
const TERMINAL_FOCUS_SCRIPT: &str = r#"on run argv
set targetTty to item 1 of argv
tell application id "com.apple.Terminal"
  repeat with w in windows
    repeat with t in tabs of w
      if (tty of t) is ("/dev/" & targetTty) then
        set selected tab of w to t
        try
          set miniaturized of w to false
        end try
        set index of w to 1
        activate
        return "focused"
      end if
    end repeat
  end repeat
end tell
return "not_found"
end run"#;
#[cfg(any(target_os = "macos", test))]
const ITERM_FOCUS_SCRIPT: &str = r#"on run argv
set targetTty to item 1 of argv
tell application id "com.googlecode.iterm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if (tty of s) is ("/dev/" & targetTty) then
          select s
          select t
          try
            set miniaturized of w to false
          end try
          set index of w to 1
          activate
          return "focused"
        end if
      end repeat
    end repeat
  end repeat
end tell
return "not_found"
end run"#;
#[cfg(any(target_os = "macos", test))]
const TERMINAL_VISIBLE_TTY_SCRIPT: &str = r#"tell application id "com.apple.Terminal"
  if (count of windows) is 0 then return ""
  return tty of selected tab of front window
end tell"#;
#[cfg(any(target_os = "macos", test))]
const ITERM_VISIBLE_TTY_SCRIPT: &str = r#"tell application id "com.googlecode.iterm2"
  if (count of windows) is 0 then return ""
  return tty of current session of current window
end tell"#;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TerminalApp {
    Terminal,
    Iterm2,
}

#[cfg(any(target_os = "macos", test))]
impl TerminalApp {
    #[cfg(target_os = "macos")]
    fn script(self) -> &'static str {
        match self {
            Self::Terminal => TERMINAL_FOCUS_SCRIPT,
            Self::Iterm2 => ITERM_FOCUS_SCRIPT,
        }
    }

    #[cfg(target_os = "macos")]
    fn visible_tty_script(self) -> &'static str {
        match self {
            Self::Terminal => TERMINAL_VISIBLE_TTY_SCRIPT,
            Self::Iterm2 => ITERM_VISIBLE_TTY_SCRIPT,
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Terminal => "Terminal",
            Self::Iterm2 => "iTerm2",
        }
    }

    fn bundle_id(self) -> &'static str {
        match self {
            Self::Terminal => "com.apple.Terminal",
            Self::Iterm2 => "com.googlecode.iterm2",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResolvedJumpTarget {
    handle: String,
    target_label: String,
    planned_precision: PlannedPrecision,
    #[serde(flatten)]
    action: JumpAction,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum PlannedPrecision { ExactSession, Window }

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum JumpAction {
    TerminalTty {
        detail: String,
        #[serde(rename = "terminalApp")]
        terminal_app: TerminalApp,
        #[serde(default)]
        workspace_fallback: bool,
    },
    DeepLinkUri { uri: String },
    AxFocus {
        bundle_id: String, detail: String,
        #[serde(rename = "projectName")] project_name: Option<String>,
        #[serde(rename = "workspaceName")] workspace_name: Option<String>,
        #[serde(rename = "sidebarProjectId")] sidebar_project_id: Option<String>,
        #[serde(default)] unlinked: bool,
    },
    AppWindow { bundle_id: String, #[serde(rename = "workspaceName")] workspace_name: Option<String> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActualPrecision {
    ExactSession,
    Window,
    AccessibilityRequired,
    Requested,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct JumpOutcome {
    actual_precision: ActualPrecision,
    action: String,
    detail: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct NativeJumpResult {
    handle: String,
    #[serde(flatten)]
    outcome: JumpOutcome,
}

// Only static application names can cross IPC. Never return process output or target details.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum JumpError {
    #[cfg(not(target_os = "macos"))]
    UnsupportedOs,
    InvalidTarget,
    InvalidTty,
    InvalidSessionId,
    InvalidProjectId,
    UnsupportedApp,
    JumpTaskAborted,
    #[cfg(target_os = "macos")]
    AutomationPermissionRequired { target: &'static str },
    #[cfg(target_os = "macos")]
    TerminalUnresponsive { target: &'static str },
    #[cfg(target_os = "macos")]
    TerminalTabNotFound { target: &'static str },
    #[cfg(target_os = "macos")]
    AppNotFound { target: &'static str },
    #[cfg(target_os = "macos")]
    AppUnresponsive { target: &'static str },
    #[cfg(target_os = "macos")]
    AppActivationFailed { target: &'static str },
    #[cfg(target_os = "macos")]
    OpenFailed,
    #[cfg(target_os = "macos")]
    Timeout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenSessionOutcome {
    Focused,
    Stale,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpenSessionResult {
    pub outcome: OpenSessionOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_precision: Option<ActualPrecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    pub marked_seen: bool,
}

fn map_os_terminal_app(app: OsTerminalApp) -> TerminalApp {
    match app {
        OsTerminalApp::Terminal => TerminalApp::Terminal,
        OsTerminalApp::Iterm2 => TerminalApp::Iterm2,
    }
}

fn plan_terminal_jump(
    tool: &str,
    resolved: &EngineJumpTarget,
    handle: &str,
) -> Option<ResolvedJumpTarget> {
    let enumerator = NativeProcessEnumerator;
    let now_ms = coding_lights_engine::system_now_ms();
    let snap = enumerator.enumerate_snapshot(now_ms);
    let plan = plan_terminal_session(
        &enumerator,
        &snap,
        tool,
        resolved.cwd.as_deref(),
        &resolved.project_name,
        resolved.tty.as_deref(),
    )?;
    Some(ResolvedJumpTarget {
        handle: handle.to_owned(),
        target_label: resolved.target_label.clone(),
        planned_precision: PlannedPrecision::ExactSession,
        action: JumpAction::TerminalTty {
            detail: plan.tty,
            terminal_app: map_os_terminal_app(plan.terminal_app),
            workspace_fallback: plan.workspace_fallback,
        },
    })
}

fn plan_antigravity_terminal_app(tty: &str) -> Option<TerminalApp> {
    let enumerator = NativeProcessEnumerator;
    let snap = enumerator.enumerate_snapshot(coding_lights_engine::system_now_ms());
    let by_pid = snap.by_pid();
    let mut found: Option<TerminalApp> = None;
    for row in &snap.rows {
        if row.is_zombie_or_exiting()
            || row.terminal_tty != tty
            || !row.executable.starts_with('/')
            || row.executable.rsplit('/').next() != Some("agy")
        {
            continue;
        }
        if let Some(app) = terminal_app_for_pid(row.parent_pid, &by_pid, true) {
            let mapped = map_os_terminal_app(app);
            if let Some(prev) = found {
                if prev != mapped {
                    return None;
                }
            } else {
                found = Some(mapped);
            }
        }
    }
    found
}

fn plan_native_jump_target(
    resolved: &EngineJumpTarget,
    handle: &str,
) -> Option<ResolvedJumpTarget> {
    let exact = |action: JumpAction| ResolvedJumpTarget {
        handle: handle.to_owned(),
        target_label: resolved.target_label.clone(),
        planned_precision: PlannedPrecision::ExactSession,
        action,
    };
    let window = |action: JumpAction| ResolvedJumpTarget {
        handle: handle.to_owned(),
        target_label: resolved.target_label.clone(),
        planned_precision: PlannedPrecision::Window,
        action,
    };

    match resolved.agent.as_str() {
        "claude-code" => {
            if resolved.surface == Some(ClientSurface::Desktop) {
                let id = resolved.host_session_id.as_deref()?;
                let (_, uri) = claude_session_uri(Some(id)).ok()?;
                return Some(exact(JumpAction::DeepLinkUri { uri }));
            }
            if resolved.surface != Some(ClientSurface::Terminal) || resolved.tty.is_none() {
                return None;
            }
            plan_terminal_jump("claude", resolved, handle)
        }
        "codex-desktop" => {
            if resolved.surface == Some(ClientSurface::Unknown) {
                return None;
            }
            if resolved.tty.is_none()
                && resolved.surface != Some(ClientSurface::Terminal)
                && validated_thread_id(Some(&resolved.task_id)).is_ok()
            {
                return Some(exact(JumpAction::DeepLinkUri {
                    uri: format!("codex://threads/{}", resolved.task_id.trim()),
                }));
            }
            plan_terminal_jump("codex", resolved, handle)
        }
        "grok-build" => {
            let direct_host_id = resolved
                .tty
                .is_none()
                .then_some(resolved.host_session_id.as_deref())
                .flatten()
                .filter(|id| is_uuid_lower(id));
            let hook_id = resolved
                .tty
                .is_none()
                .then(|| resolved.task_id.strip_prefix("grok-build-hook-"))
                .flatten()
                .filter(|id| is_uuid_lower(id));
            if let Some(conv_id) = direct_host_id.or(hook_id) {
                return Some(exact(JumpAction::DeepLinkUri {
                    uri: format!("cursor://anysphere.cursor-deeplink/agent?id={conv_id}"),
                }));
            }
            let workspace_name = resolved
                .cwd
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let act = JumpAction::AppWindow {
                bundle_id: CURSOR_BUNDLE_ID.to_owned(),
                workspace_name,
            };
            Some(if resolved.tty.is_some() {
                exact(act)
            } else {
                window(act)
            })
        }
        "antigravity" => {
            if resolved.tty.is_none() && resolved.surface == Some(ClientSurface::Desktop) {
                if antigravity::validated_antigravity_conversation_id(Some(&resolved.task_id))
                    .is_ok()
                {
                    let unlinked = resolved.project_id == "antigravity-unlinked";
                    let workspace_name = (!unlinked)
                        .then_some(resolved.cwd.as_deref())
                        .flatten()
                        .filter(|p| p.starts_with('/'))
                        .and_then(|p| Path::new(p).file_name())
                        .and_then(|n| n.to_str())
                        .filter(|w| {
                            !w.is_empty()
                                && *w != resolved.project_name
                                && *w != "Antigravity"
                                && *w != "Unlinked project"
                        })
                        .map(str::to_owned);
                    return Some(exact(JumpAction::AxFocus {
                        bundle_id: ANTIGRAVITY_BUNDLE_ID.to_owned(),
                        detail: resolved.task_id.clone(),
                        project_name: (!unlinked && !resolved.project_name.is_empty())
                            .then(|| resolved.project_name.clone()),
                        workspace_name,
                        sidebar_project_id: resolved.sidebar_project_id.clone(),
                        unlinked,
                    }));
                }
                if resolved.task_id == ANTIGRAVITY_APP_PROJECT_ID
                    || resolved.task_id.starts_with("antigravity-app-")
                    || is_antigravity_conversation_id(&resolved.task_id)
                {
                    let act = JumpAction::AppWindow {
                        bundle_id: ANTIGRAVITY_BUNDLE_ID.to_owned(),
                        workspace_name: None,
                    };
                    let is_conv = is_antigravity_conversation_id(&resolved.task_id)
                        && resolved.task_id != ANTIGRAVITY_APP_PROJECT_ID;
                    return Some(if is_conv { exact(act) } else { window(act) });
                }
                return None;
            }
            let tty = resolved.tty.as_deref()?;
            let clean = validated_tty(Some(tty)).ok()?;
            let terminal_app = plan_antigravity_terminal_app(&clean)?;
            Some(exact(JumpAction::TerminalTty {
                detail: clean,
                terminal_app,
                workspace_fallback: false,
            }))
        }
        other => {
            if resolved.tty.is_some() {
                plan_terminal_jump(other, resolved, handle)
            } else {
                None
            }
        }
    }
}

/// Single-intent Rust jump & acknowledgement boundary:
/// Frontend supplies ONLY the opaque handle + confirm intent; never raw paths, TTYs, or JumpActions.
#[tauri::command]
pub async fn open_session(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    opaque_jump_handle: String,
    confirm_completion: bool,
) -> Result<OpenSessionResult, JumpError> {
    if window.label() != crate::PANEL_LABEL {
        return Err(JumpError::InvalidTarget);
    }
    if opaque_jump_handle.len() != 64
        || !opaque_jump_handle
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(JumpError::InvalidTarget);
    }
    let Some(engine) = app
        .try_state::<crate::embedded_runtime::EmbeddedRuntime>()
        .and_then(|rt| rt.engine())
    else {
        return Ok(OpenSessionResult {
            outcome: OpenSessionOutcome::Unavailable,
            target_label: None,
            actual_precision: None,
            action: None,
            marked_seen: false,
        });
    };
    let Some(resolved) = engine.resolve_jump_handle(&opaque_jump_handle) else {
        return Ok(OpenSessionResult {
            outcome: OpenSessionOutcome::Stale,
            target_label: None,
            actual_precision: None,
            action: None,
            marked_seen: false,
        });
    };

    let resolved_for_plan = resolved.clone();
    let handle_for_plan = opaque_jump_handle.clone();
    let native_target =
        tauri::async_runtime::spawn_blocking(move || plan_native_jump_target(&resolved_for_plan, &handle_for_plan))
            .await
            .map_err(|_| JumpError::JumpTaskAborted)?;
    let Some(target) = native_target else {
        return Ok(OpenSessionResult {
            outcome: OpenSessionOutcome::Unavailable,
            target_label: Some(resolved.target_label),
            actual_precision: None,
            action: None,
            marked_seen: false,
        });
    };

    // Re-verify right before executing native jump that runtime, engine epoch, host
    // authorization, and jump handle were NOT revoked or dismissed while planning!
    let still_valid = app
        .try_state::<crate::embedded_runtime::EmbeddedRuntime>()
        .and_then(|rt| rt.engine())
        .is_some_and(|current| {
            current.engine_epoch() == resolved.engine_epoch
                && current.verify_jump_context(&opaque_jump_handle, &resolved)
        });
    if !still_valid {
        return Ok(OpenSessionResult {
            outcome: OpenSessionOutcome::Stale,
            target_label: None,
            actual_precision: None,
            action: None,
            marked_seen: false,
        });
    }

    let is_terminal_action = matches!(target.action, JumpAction::TerminalTty { .. });
    let follow_up = deep_link_follow_up(&target.action);
    let antigravity_jump = matches!(
        &target.action,
        JumpAction::AxFocus { bundle_id, .. } | JumpAction::AppWindow { bundle_id, .. }
            if bundle_id == ANTIGRAVITY_BUNDLE_ID
    );
    let result = tauri::async_runtime::spawn_blocking(move || perform_jump_sync(target))
        .await
        .map_err(|_| JumpError::JumpTaskAborted)??;

    if result.outcome.action == "requested_deep_link" {
        if let Some(lane) = follow_up {
            #[cfg(target_os = "macos")]
            {
                if let Some(rt) = app.try_state::<crate::embedded_runtime::EmbeddedRuntime>() {
                    rt.wake_foreground_observer();
                }
                schedule_deep_link_wake(&app, lane);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = lane;
        }
    } else if antigravity_jump && result.outcome.actual_precision != ActualPrecision::ExactSession {
        #[cfg(target_os = "macos")]
        {
            let wake_app = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                schedule_coalesced_completion_wake(&wake_app, DeepLinkWakeLane::Antigravity)
            })
            .await;
        }
    }

    let can_ack = confirm_completion
        && is_completion_status(&resolved.current_status)
        && result.outcome.actual_precision == ActualPrecision::ExactSession
        && (!is_terminal_action || !engine.has_competing_terminal_task(&resolved))
        && app
            .try_state::<crate::embedded_runtime::EmbeddedRuntime>()
            .and_then(|rt| rt.engine())
            .is_some_and(|current| current.verify_jump_context(&opaque_jump_handle, &resolved));
    let marked_seen = if can_ack {
        let surface = if is_terminal_action { "terminal" } else { "desktop" };
        engine.acknowledge_desktop_view(&resolved, surface, result.outcome.detail.as_deref())
    } else {
        false
    };

    Ok(OpenSessionResult {
        outcome: OpenSessionOutcome::Focused,
        target_label: Some(resolved.target_label),
        actual_precision: Some(result.outcome.actual_precision),
        action: Some(result.outcome.action),
        marked_seen,
    })
}

mod foreground;
#[cfg(target_os = "macos")]
pub(crate) use foreground::ForegroundEvidence;
use foreground::ForegroundTargets;

#[cfg(test)]
fn completion_wake_lane(agent: &str) -> Option<DeepLinkWakeLane> {
    match agent {
        "codex-desktop" => Some(DeepLinkWakeLane::Codex),
        "claude-code" => Some(DeepLinkWakeLane::Claude),
        "grok-build" => Some(DeepLinkWakeLane::GrokBuild),
        "antigravity" => Some(DeepLinkWakeLane::Antigravity),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn observe_foreground_targets(
    terminal: bool,
    chat_tabs: Vec<String>,
) -> Option<ForegroundEvidence> {
    ForegroundTargets::from_engine(terminal, chat_tabs).observe()
}

fn terminal_is_visible(tty: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        matches!(ForegroundTargets::terminal_only().observe(),
            Some(ForegroundEvidence::Terminal { tty: current }) if current == tty)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = tty;
        false
    }
}

fn perform_jump_sync(target: ResolvedJumpTarget) -> Result<NativeJumpResult, JumpError> {
    if target.handle.len() != 64 || !target.handle.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || target.target_label.is_empty() || target.target_label.chars().count() > 128
        || target.target_label.chars().any(char::is_control)
        || (target.planned_precision == PlannedPrecision::Window && !matches!(&target.action, JumpAction::AppWindow { .. })) {
        return Err(JumpError::InvalidTarget);
    }
    let outcome = match target.action {
        JumpAction::TerminalTty { detail, terminal_app, workspace_fallback } => {
            let tty = validated_tty(Some(&detail))?;
            focus_terminal_tty(&tty, terminal_app)?;
            let verified_exact = !workspace_fallback && terminal_is_visible(&tty);
            JumpOutcome {
                actual_precision: if verified_exact { ActualPrecision::ExactSession } else { ActualPrecision::Window },
                action: "focused_terminal_session".into(),
                detail: Some(tty),
            }
        }
        JumpAction::DeepLinkUri { uri } => {
            if let Some(id) = uri.strip_prefix("codex://threads/") {
                let thread = validated_thread_id(Some(id))?;
                run_open(&[&format!("codex://threads/{thread}")])?;
            } else if let Some(id) = uri.strip_prefix("claude://code/continue?session=") {
                let (_, trusted_uri) = claude_session_uri(Some(id))?;
                run_open(&["-b", "com.anthropic.claudefordesktop", &trusted_uri])?;
            } else if let Some(id) = uri.strip_prefix("cursor://anysphere.cursor-deeplink/agent?id=") {
                grok_build::open_cursor_agent_deeplink(id)?;
            } else {
                return Err(JumpError::InvalidSessionId);
            }
            JumpOutcome { actual_precision: ActualPrecision::Requested, action: "requested_deep_link".into(), detail: None }
        }
        JumpAction::AxFocus { bundle_id, detail, project_name, workspace_name, sidebar_project_id, unlinked } => {
            match bundle_id.as_str() {
                ANTIGRAVITY_BUNDLE_ID => jump_to_antigravity_conversation(
                    Some(&detail), project_name.as_deref(), workspace_name.as_deref(),
                    sidebar_project_id.as_deref(), unlinked,
                )?,
                _ => return Err(JumpError::UnsupportedApp),
            }
        }
        JumpAction::AppWindow { bundle_id, workspace_name } => match bundle_id.as_str() {
            ANTIGRAVITY_BUNDLE_ID => {
                run_open(&["-b", ANTIGRAVITY_BUNDLE_ID])?;
                activate_running_app(ANTIGRAVITY_BUNDLE_ID, "Antigravity")?;
                JumpOutcome { actual_precision: ActualPrecision::Window, action: "focused_app_window".into(), detail: None }
            }
            CURSOR_BUNDLE_ID => grok_build::open_cursor(workspace_name.as_deref())?,
            _ => return Err(JumpError::UnsupportedApp),
        },
    };
    Ok(NativeJumpResult { handle: target.handle, outcome })
}

fn claude_session_uri(detail: Option<&str>) -> Result<(String, String), JumpError> {
    let id = detail.unwrap_or_default();
    let uuid = id.strip_prefix("local_").unwrap_or_default();
    if id.len() != 42
        || validated_thread_id(Some(uuid)).is_err()
        || !uuid.bytes().all(|byte| {
            byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-'
        })
    {
        return Err(JumpError::InvalidSessionId);
    }
    Ok((id.to_string(), format!("claude://code/continue?session={id}")))
}

fn focus_terminal_tty(tty: &str, terminal_app: TerminalApp) -> Result<(), JumpError> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (tty, terminal_app);
        Err(JumpError::UnsupportedOs)
    }

    #[cfg(target_os = "macos")]
    {
        let target = terminal_app.display_name();
        if run_terminal_script(terminal_app.script(), Some(tty), target)? != "focused" {
            return Err(JumpError::TerminalTabNotFound { target });
        }
        activate_running_app(terminal_app.bundle_id(), target)
    }
}

#[cfg(target_os = "macos")]
fn activate_running_app(bundle: &str, target: &'static str) -> Result<(), JumpError> {
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
    use objc2_foundation::NSString;

    let bundle_id = NSString::from_str(bundle);
    let applications = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle_id);
    let Some(application) = applications.firstObject() else {
        return Err(JumpError::AppNotFound { target });
    };

    if application.isHidden() {
        let _ = application.unhide();
    }
    if !application.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows) {
        return Err(JumpError::AppUnresponsive { target });
    }

    let started = Instant::now();
    while started.elapsed() < APP_ACTIVATION_TIMEOUT {
        if application.isActive() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(25));
    }
    Err(JumpError::AppActivationFailed { target })
}

#[cfg(not(target_os = "macos"))]
fn activate_running_app(_bundle: &str, _display: &str) -> Result<(), JumpError> {
    Err(JumpError::UnsupportedOs)
}

#[cfg(target_os = "macos")]
fn visible_tty(terminal: TerminalApp) -> Option<String> {
    let value = run_terminal_script(terminal.visible_tty_script(), None, terminal.display_name()).ok()?;
    validated_tty(Some(&value)).ok()
}

#[cfg(target_os = "macos")]
fn run_terminal_script(script: &str, tty: Option<&str>, target: &'static str) -> Result<String, JumpError> {
    let mut command = Command::new("/usr/bin/osascript");
    command.arg("-e").arg(script).args(tty);
    let failure = JumpError::TerminalUnresponsive { target };
    let output = run_bounded(&mut command, APPLE_SCRIPT_TIMEOUT, failure)?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }
    let error = String::from_utf8_lossy(&output.stderr);
    if error.contains("-1743") || error.to_ascii_lowercase().contains("not authorized") {
        return Err(JumpError::AutomationPermissionRequired { target });
    }
    Err(failure)
}

fn run_open(args: &[&str]) -> Result<(), JumpError> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = args;
        Err(JumpError::UnsupportedOs)
    }

    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("/usr/bin/open");
        command.args(args);
        let output = run_bounded(&mut command, OPEN_TIMEOUT, JumpError::OpenFailed)?;
        if output.status.success() {
            Ok(())
        } else {
            Err(JumpError::OpenFailed)
        }
    }
}

#[cfg(target_os = "macos")]
fn run_bounded(command: &mut Command, timeout: Duration, failure: JumpError) -> Result<Output, JumpError> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|_| failure)?;
    let started = Instant::now();
    loop {
        match child.try_wait().map_err(|_| failure)? {
            Some(_) => return child.wait_with_output().map_err(|_| failure),
            None if started.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(JumpError::Timeout);
            }
            None => thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn validated_tty(value: Option<&str>) -> Result<String, JumpError> {
    let value = value
        .map(|value| value.strip_prefix("/dev/").unwrap_or(value))
        .unwrap_or("");
    let safe = value.len() <= 64 && value.strip_prefix("tty")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_alphanumeric()));
    if safe {
        Ok(value.to_string())
    } else {
        Err(JumpError::InvalidTty)
    }
}

fn validated_thread_id(value: Option<&str>) -> Result<String, JumpError> {
    let value = value.unwrap_or("");
    let groups = [8, 4, 4, 4, 12];
    let valid = value.split('-').map(|part| part.len()).eq(groups)
        && value
            .chars()
            .all(|character| character == '-' || character.is_ascii_hexdigit());
    if valid {
        Ok(value.to_ascii_lowercase())
    } else {
        Err(JumpError::InvalidSessionId)
    }
}

#[cfg(target_os = "macos")]
mod macos_ax;

#[cfg(test)]
mod tests;
