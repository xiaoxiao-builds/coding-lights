use super::*;

const CURSOR_GLASS_DEEPLINK: &str = "cursor://anysphere.cursor-deeplink/glass";

fn open_cursor_app(cwd: Option<&str>) -> Result<(), String> {
    let mut bundle_args = vec!["-b", CURSOR_BUNDLE_ID];
    if let Some(path) = cwd {
        bundle_args.push(path);
    }
    if run_open(&bundle_args).is_ok() {
        return Ok(());
    }
    let mut grok_args = vec!["-a", "Grok Build"];
    if let Some(path) = cwd {
        grok_args.push(path);
    }
    if run_open(&grok_args).is_ok() {
        return Ok(());
    }
    let mut cursor_args = vec!["-a", "Cursor"];
    if let Some(path) = cwd {
        cursor_args.push(path);
    }
    run_open(&cursor_args)
}

pub(super) fn open_cursor(detail: Option<&str>) -> Result<JumpOutcome, String> {
    if run_open(&["-g", CURSOR_GLASS_DEEPLINK]).is_ok() && open_cursor_app(None).is_ok() {
        return Ok(JumpOutcome {
            actual_precision: ActualPrecision::Window,
            action: "requested_grok_build_agents_window".to_string(),
            detail: Some(detail.unwrap_or("Grok Build").to_string()),
        });
    }

    open_cursor_project(detail)
}

fn open_cursor_project(detail: Option<&str>) -> Result<JumpOutcome, String> {
    if let Some(cwd) = detail.filter(|value| *value != "Cursor" && *value != "Grok Build") {
        let path = Path::new(cwd);
        if path.is_absolute() && path.is_dir() {
            open_cursor_app(Some(cwd))?;
            return Ok(JumpOutcome {
                actual_precision: ActualPrecision::Window,
                action: "opened_grok_build_project".to_string(),
                detail: Some(cwd.to_string()),
            });
        }
    }

    open_cursor_app(None)?;
    Ok(JumpOutcome {
        actual_precision: ActualPrecision::Window,
        action: "opened_grok_build_project".to_string(),
        detail: Some("Grok Build".to_string()),
    })
}

pub(super) fn validated_cursor_conversation_title(title: Option<&str>) -> Option<&str> {
    let title = title.filter(|value| !value.chars().any(char::is_control))?.trim();
    (!title.is_empty() && title.encode_utf16().take(257).count() <= 256).then_some(title)
}

pub(super) fn open_cursor_conversation(
    detail: Option<&str>,
    conversation_title: Option<&str>,
    workspace_name: Option<&str>,
) -> Result<JumpOutcome, String> {
    let id = validated_thread_id(detail).map_err(|_| "Grok Build 对话标识无效".to_string())?;
    let title = validated_cursor_conversation_title(conversation_title);
    #[cfg(target_os = "macos")]
    let reuse_agents_window = {
        if !macos_ax::trusted_or_prompt() {
            return Ok(JumpOutcome {
                actual_precision: ActualPrecision::AccessibilityRequired,
                action: "grok_build_accessibility_required".to_string(),
                detail: Some(id),
            });
        }
        macos_ax::grok_build::has_visible_cursor_agents_window()
    };
    #[cfg(not(target_os = "macos"))]
    let reuse_agents_window = false;
    let opened_glass = (reuse_agents_window || run_open(&["-g", CURSOR_GLASS_DEEPLINK]).is_ok())
        && open_cursor_app(None).is_ok();
    if opened_glass {
        let _ = activate_running_app(CURSOR_BUNDLE_ID, "Grok Build");
        #[cfg(target_os = "macos")]
        if macos_ax::grok_build::press_cursor_conversation(title, workspace_name, &id) {
            let verified = macos_ax::grok_build::visible_grok_conversation().as_deref() == Some(id.as_str());
            return Ok(JumpOutcome {
                actual_precision: if verified { ActualPrecision::ExactSession } else { ActualPrecision::Requested },
                action: "focused_grok_build_conversation".to_string(),
                detail: verified.then_some(id),
            });
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (id, title);
        return Ok(JumpOutcome {
            actual_precision: ActualPrecision::Window,
            action: "requested_grok_build_agents_window".to_string(),
            detail: Some(workspace_name.unwrap_or("Grok Build").to_string()),
        });
    }
    open_cursor_project(workspace_name)
}
