use serde::{Deserialize, Serialize};
use tauri::Emitter;
#[cfg(target_os = "macos")]
use tauri::Manager;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicU64, Ordering};
use std::{
    path::Path,
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "macos")]
static CLAUDE_WAKE_SEQ: AtomicU64 = AtomicU64::new(0);

const ANTIGRAVITY_BUNDLE_ID: &str = "com.google.antigravity";
const CURSOR_BUNDLE_ID: &str = "com.todesktop.230313mzl4w4u92";
mod antigravity;
mod grok_build;
use antigravity::*;
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const APPLE_SCRIPT_TIMEOUT: Duration = Duration::from_secs(15);
const APP_ACTIVATION_TIMEOUT: Duration = Duration::from_secs(3);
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
const TERMINAL_VISIBLE_TTY_SCRIPT: &str = r#"tell application id "com.apple.Terminal"
  if (count of windows) is 0 then return ""
  return tty of selected tab of front window
end tell"#;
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

impl TerminalApp {
    fn script(self) -> &'static str {
        match self {
            Self::Terminal => TERMINAL_FOCUS_SCRIPT,
            Self::Iterm2 => ITERM_FOCUS_SCRIPT,
        }
    }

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
        #[serde(rename = "conversationTitle")] conversation_title: Option<String>,
        #[serde(default)] unlinked: bool,
    },
    AppWindow { bundle_id: String, #[serde(rename = "workspaceName")] workspace_name: Option<String> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ActualPrecision {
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

#[tauri::command]
pub async fn perform_jump(app: tauri::AppHandle, target: ResolvedJumpTarget) -> Result<NativeJumpResult, String> {
    let deep_link_kind = match &target.action {
        JumpAction::DeepLinkUri { uri } if uri.starts_with("codex://threads/") => {
            uri.strip_prefix("codex://threads/").map(|id| ("codex", id.to_ascii_lowercase()))
        }
        JumpAction::DeepLinkUri { uri } if uri.starts_with("claude://code/continue?session=") => {
            Some(("claude", String::new()))
        }
        _ => None,
    };
    let result = tauri::async_runtime::spawn_blocking(move || perform_jump_sync(target))
        .await
        .map_err(|_| "桌面跳转任务意外停止".to_string())??;
    if result.outcome.action == "requested_deep_link" {
        match deep_link_kind {
            Some(("codex", thread_id)) => {
                let _ = app.emit_to(crate::SIGNAL_LABEL, "foreground-view-nudge", thread_id);
            }
            Some(("claude", _)) => {
                #[cfg(target_os = "macos")]
                {
                    let seq = CLAUDE_WAKE_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
                    let wake_app = app.clone();
                    thread::spawn(move || {
                        for delay_ms in [500_u64, 1_500_u64] {
                            thread::sleep(Duration::from_millis(delay_ms));
                            if CLAUDE_WAKE_SEQ.load(Ordering::Relaxed) != seq {
                                break;
                            }
                            if let Some(supervisor) = wake_app.try_state::<crate::backend_supervisor::Supervisor>() {
                                supervisor.wake_lane("claude");
                            }
                        }
                    });
                }
            }
            _ => {}
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn visible_terminal_session() -> Result<Option<JumpOutcome>, String> {
    tauri::async_runtime::spawn_blocking(visible_terminal_session_sync)
        .await
        .map_err(|_| "终端前台识别任务意外停止".to_string())?
}

mod foreground;
use foreground::{DesktopEvidence, DesktopTargets};

#[tauri::command]
pub async fn visible_desktop_session(window: tauri::WebviewWindow, targets: DesktopTargets) -> Option<DesktopEvidence> {
    if window.label() != crate::SIGNAL_LABEL { return None; }
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || targets.observe()).await.ok().flatten();
    #[cfg(not(target_os = "macos"))]
    {
        let _ = targets;
        None
    }
}

fn visible_terminal_session_sync() -> Result<Option<JumpOutcome>, String> {
    #[cfg(not(target_os = "macos"))]
    {
        Ok(None)
    }

    #[cfg(target_os = "macos")]
    {
        let Some(terminal_app) = frontmost_terminal_app() else {
            return Ok(None);
        };
        let value = run_terminal_query_script(
            terminal_app.visible_tty_script(),
            terminal_app.display_name(),
        )?;
        if frontmost_terminal_app() != Some(terminal_app) {
            return Ok(None);
        }
        if value.is_empty() {
            return Ok(None);
        }
        let tty = validated_tty(Some(&value))?;
        Ok(Some(JumpOutcome {
            actual_precision: ActualPrecision::ExactSession,
            action: "observed_terminal_session".to_string(),
            detail: Some(tty),
        }))
    }
}

fn perform_jump_sync(target: ResolvedJumpTarget) -> Result<NativeJumpResult, String> {
    if target.handle.len() != 64 || !target.handle.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || target.target_label.is_empty() || target.target_label.chars().count() > 128
        || target.target_label.chars().any(char::is_control)
        || (target.planned_precision == PlannedPrecision::Window && !matches!(&target.action, JumpAction::AppWindow { .. })) {
        return Err("跳转目标无效".to_string());
    }
    let outcome = match target.action {
        JumpAction::TerminalTty { detail, terminal_app, workspace_fallback } => {
            let tty = validated_tty(Some(&detail))?;
            focus_terminal_tty(&tty, terminal_app)?;
            let verified_exact = !workspace_fallback
                && matches!(
                    visible_terminal_session_sync(),
                    Ok(Some(observed)) if observed.detail.as_deref() == Some(tty.as_str())
                );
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
            } else {
                return Err("会话链接无效".to_string());
            }
            JumpOutcome { actual_precision: ActualPrecision::Requested, action: "requested_deep_link".into(), detail: None }
        }
        JumpAction::AxFocus { bundle_id, detail, project_name, workspace_name, sidebar_project_id, conversation_title, unlinked } => {
            match bundle_id.as_str() {
                ANTIGRAVITY_BUNDLE_ID => jump_to_antigravity_conversation(
                    Some(&detail), project_name.as_deref(), workspace_name.as_deref(),
                    sidebar_project_id.as_deref(), unlinked,
                )?,
                CURSOR_BUNDLE_ID => grok_build::open_cursor_conversation(Some(&detail), conversation_title.as_deref(), workspace_name.as_deref())?,
                _ => return Err("不支持的应用".into()),
            }
        }
        JumpAction::AppWindow { bundle_id, workspace_name } => match bundle_id.as_str() {
            ANTIGRAVITY_BUNDLE_ID => {
                run_open(&["-b", ANTIGRAVITY_BUNDLE_ID])?;
                activate_running_app(ANTIGRAVITY_BUNDLE_ID, "Antigravity")?;
                JumpOutcome { actual_precision: ActualPrecision::Window, action: "focused_app_window".into(), detail: None }
            }
            CURSOR_BUNDLE_ID => grok_build::open_cursor(workspace_name.as_deref())?,
            _ => return Err("不支持的应用".into()),
        },
    };
    Ok(NativeJumpResult { handle: target.handle, outcome })
}

fn claude_session_uri(detail: Option<&str>) -> Result<(String, String), String> {
    let id = detail.unwrap_or_default();
    let uuid = id.strip_prefix("local_").unwrap_or_default();
    if id.len() != 42
        || validated_thread_id(Some(uuid)).is_err()
        || !uuid.bytes().all(|byte| {
            byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-'
        })
    {
        return Err("Claude 桌面会话标识无效".to_string());
    }
    Ok((id.to_string(), format!("claude://code/continue?session={id}")))
}

fn focus_terminal_tty(tty: &str, terminal_app: TerminalApp) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (tty, terminal_app);
        return Err("精确终端跳转目前只支持 macOS".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        match run_terminal_script(terminal_app.script(), tty, terminal_app.display_name()) {
            Ok(value) if value == "focused" => activate_terminal_app(terminal_app),
            Ok(_) => Err(format!(
                "未找到对应的 {} 标签页",
                terminal_app.display_name()
            )),
            Err(error) => Err(error),
        }
    }
}

#[cfg(target_os = "macos")]
fn activate_terminal_app(terminal_app: TerminalApp) -> Result<(), String> {
    activate_running_app(terminal_app.bundle_id(), terminal_app.display_name())
}

#[cfg(target_os = "macos")]
fn activate_running_app(bundle: &str, display: &str) -> Result<(), String> {
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
    use objc2_foundation::NSString;

    let bundle_id = NSString::from_str(bundle);
    let applications = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle_id);
    let Some(application) = applications.firstObject() else {
        return Err(format!("未找到对应的 {} 应用", display));
    };

    if application.isHidden() {
        let _ = application.unhide();
    }
    if !application.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows) {
        return Err(format!(
            "{} 没有响应前台激活请求",
            display
        ));
    }

    let started = Instant::now();
    while started.elapsed() < APP_ACTIVATION_TIMEOUT {
        if application.isActive() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(25));
    }
    Err(format!("{} 没有成为前台应用", display))
}

#[cfg(target_os = "macos")]
fn frontmost_terminal_app() -> Option<TerminalApp> {
    use objc2_app_kit::NSWorkspace;

    let workspace = NSWorkspace::sharedWorkspace();
    let application = workspace.frontmostApplication()?;
    let bundle_id = application.bundleIdentifier()?.to_string();
    terminal_app_from_bundle_id(&bundle_id)
}

#[cfg(not(target_os = "macos"))]
fn activate_running_app(_bundle: &str, _display: &str) -> Result<(), String> {
    Err("应用激活目前只支持 macOS".to_string())
}

fn terminal_app_from_bundle_id(bundle_id: &str) -> Option<TerminalApp> {
    match bundle_id {
        "com.apple.Terminal" => Some(TerminalApp::Terminal),
        "com.googlecode.iterm2" => Some(TerminalApp::Iterm2),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn run_terminal_script(script: &str, tty: &str, terminal_name: &str) -> Result<String, String> {
    let mut command = Command::new("/usr/bin/osascript");
    command.arg("-e").arg(script).arg(tty);
    let output = run_bounded(&mut command, APPLE_SCRIPT_TIMEOUT)?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }
    let error = String::from_utf8_lossy(&output.stderr);
    if error.contains("-1743") || error.to_ascii_lowercase().contains("not authorized") {
        return Err(format!(
            "请在“系统设置 → 隐私与安全性 → 自动化”中允许 Coding Lights 控制 {terminal_name}"
        ));
    }
    Err(format!("{terminal_name} 没有响应跳转请求"))
}

#[cfg(target_os = "macos")]
fn run_terminal_query_script(script: &str, terminal_name: &str) -> Result<String, String> {
    let mut command = Command::new("/usr/bin/osascript");
    command.arg("-e").arg(script);
    let output = run_bounded(&mut command, APPLE_SCRIPT_TIMEOUT)?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }
    let error = String::from_utf8_lossy(&output.stderr);
    if error.contains("-1743") || error.to_ascii_lowercase().contains("not authorized") {
        return Err(format!(
            "请在“系统设置 → 隐私与安全性 → 自动化”中允许 Coding Lights 读取 {terminal_name} 当前标签页"
        ));
    }
    Err(format!("{terminal_name} 当前标签页不可识别"))
}

fn run_open(args: &[&str]) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = args;
        return Err("桌面跳转目前只支持 macOS".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("/usr/bin/open");
        command.args(args);
        let output = run_bounded(&mut command, OPEN_TIMEOUT)?;
        if output.status.success() {
            Ok(())
        } else {
            Err("目标桌面应用无法打开".to_string())
        }
    }
}

fn run_bounded(command: &mut Command, timeout: Duration) -> Result<Output, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let started = Instant::now();
    loop {
        match child.try_wait().map_err(|error| error.to_string())? {
            Some(_) => return child.wait_with_output().map_err(|error| error.to_string()),
            None if started.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("桌面跳转等待超时".to_string());
            }
            None => thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn validated_tty(value: Option<&str>) -> Result<String, String> {
    let value = value
        .map(|value| value.strip_prefix("/dev/").unwrap_or(value))
        .unwrap_or("");
    let safe = value.len() <= 64 && value.strip_prefix("tty")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_alphanumeric()));
    if safe {
        Ok(value.to_string())
    } else {
        Err("终端标识无效".to_string())
    }
}

fn validated_thread_id(value: Option<&str>) -> Result<String, String> {
    let value = value.unwrap_or("");
    let groups = [8, 4, 4, 4, 12];
    let valid = value.split('-').map(|part| part.len()).eq(groups)
        && value
            .chars()
            .all(|character| character == '-' || character.is_ascii_hexdigit());
    if valid {
        Ok(value.to_ascii_lowercase())
    } else {
        Err("Codex 对话标识无效".to_string())
    }
}

#[cfg(target_os = "macos")]
mod macos_ax;

#[cfg(test)]
mod tests;
