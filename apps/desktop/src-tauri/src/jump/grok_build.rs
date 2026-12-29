use super::*;

const CURSOR_GLASS_DEEPLINK: &str = "cursor://anysphere.cursor-deeplink/glass";

fn open_cursor_app(cwd: Option<&str>) -> Result<(), JumpError> {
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

pub(super) fn open_cursor(detail: Option<&str>) -> Result<JumpOutcome, JumpError> {
    if run_open(&["-g", CURSOR_GLASS_DEEPLINK]).is_ok() && open_cursor_app(None).is_ok() {
        return Ok(JumpOutcome {
            actual_precision: ActualPrecision::Window,
            action: "requested_grok_build_agents_window".to_string(),
            detail: Some(detail.unwrap_or("Grok Build").to_string()),
        });
    }

    open_cursor_project(detail)
}

fn open_cursor_project(detail: Option<&str>) -> Result<JumpOutcome, JumpError> {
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

pub(super) fn open_cursor_agent_deeplink(detail: &str) -> Result<(), JumpError> {
    let id = validated_thread_id(Some(detail))?;
    let uri = format!("cursor://anysphere.cursor-deeplink/agent?id={id}");
    open_cursor_app(Some(&uri))
}
