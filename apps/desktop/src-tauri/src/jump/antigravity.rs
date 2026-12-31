use super::*;

pub(super) fn validated_antigravity_conversation_id(value: Option<&str>) -> Result<&str, JumpError> {
    let id = value.unwrap_or_default();
    if id.is_empty()
        || id.len() > 256
        || matches!(id, "." | "unknown" | "antigravity-app")
        || id.contains("..")
        || id.starts_with("antigravity-app-process-")
        || !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err(JumpError::InvalidSessionId);
    }
    Ok(id)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn project_label_rank(label: &str, projects: &[&str], normalize: bool) -> u8 {
    let label = label.trim();
    let bare = ["folder ", "cloud "].iter().find_map(|prefix| label.strip_prefix(prefix))
        .unwrap_or(label).trim_start();
    let name = ["keyboard_arrow_down", "chevron_right"].iter()
        .find_map(|suffix| bare.strip_suffix(suffix)).unwrap_or(bare).trim_end();
    if projects.iter().any(|p| [label, bare, name].contains(p)) { return 2; }
    fn key(value: &str) -> String {
        value.split([' ', '-', '_']).filter(|part| !part.is_empty())
            .map(str::to_ascii_lowercase).collect::<Vec<_>>().join(" ")
    }
    let folded = key(name);
    u8::from(normalize && !folded.is_empty() && projects.iter().any(|p| key(p) == folded))
}

#[cfg(any(target_os = "macos", test))]
fn is_positive_ascii_count(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 6
        && trimmed.bytes().all(|c| c.is_ascii_digit())
        && trimmed.bytes().any(|c| c != b'0')
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn see_all_label(label: &str) -> bool {
    let digits = label
        .strip_prefix("See all (")
        .and_then(|rest| rest.strip_suffix(')'))
        .or_else(|| label.strip_prefix("Show ").and_then(|rest| rest.strip_suffix(" More")));
    digits.is_some_and(is_positive_ascii_count)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_structural_more_button(classes: &[String], labels: &[String]) -> bool {
    let has_chrome_classes = classes.iter().any(|c| c == "w-full")
        && classes.iter().any(|c| c == "text-muted-foreground")
        && !classes.iter().any(|c| c.contains("group-hover"));
    if !has_chrome_classes {
        return false;
    }
    labels.iter().any(|label| {
        let mut digits = label
            .split(|c: char| !c.is_ascii_digit())
            .filter(|part| !part.is_empty());
        matches!((digits.next(), digits.next()), (Some(num), None) if is_positive_ascii_count(num))
    })
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_structural_sidebar_toggle(
    button_classes: &[String],
    parent_classes: &[String],
) -> bool {
    button_classes.iter().any(|c| c == "agy-button-icon-lg")
        && parent_classes.iter().any(|c| c == "absolute")
        && parent_classes.iter().any(|c| c == "left-0")
        && parent_classes.iter().any(|c| c == "top-0")
}

#[cfg(target_os = "macos")]
pub(super) fn sidebar_project_uuid(url: &str) -> Option<&str> {
    let (base, id) = url.split_once("?project=")?;
    if !base.is_empty() && !matches!(antigravity_local_path(base)?, "" | "new") { return None; }
    validated_thread_id(Some(id)).ok().map(|_| id)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn antigravity_conversation_from_url(url: &str) -> Option<&str> {
    if url.len() > 4096
        || url.bytes().any(|byte| byte.is_ascii_control() || matches!(byte, b' ' | b'\\' | b'#'))
    {
        return None;
    }
    let (base, query) = match url.split_once('?') {
        Some((base, query)) => (base, Some(query)),
        None => (url, None),
    };
    if let Some(query) = query {
        const ALLOWED_QUERY_KEYS: &[&str] = &[
            "workspaceUri", "project", "tab", "focused",
            "skipBattleRedirect", "citcUsername", "citcAlias", "citcId",
        ];
        if query.is_empty()
            || !query.split('&').all(|pair| {
                pair.split_once('=').is_some_and(|(key, _)| ALLOWED_QUERY_KEYS.contains(&key))
            })
        {
            return None;
        }
    }
    let id = antigravity_local_path(base)?.strip_prefix("c/")?;
    validated_antigravity_conversation_id(Some(id)).ok()
}

#[cfg(any(target_os = "macos", test))]
fn antigravity_local_path(base: &str) -> Option<&str> {
    if let Some(path) = base.strip_prefix('/') { return Some(path); }
    // These are AX attributes of the running application, never URLs to open.
    let http = base.strip_prefix("http://");
    let route = http.or_else(|| base.strip_prefix("https://"))?;
    let (authority, path) = route.split_once('/').unwrap_or((route, ""));
    let port = ["127.0.0.1", "[::1]"].iter().find_map(|host| authority.strip_prefix(host))?;
    if http.is_some() && port.is_empty() { return None; }
    if !port.is_empty() && !port.strip_prefix(':').is_some_and(|v|
        !v.is_empty() && v.len() <= 5 && v.bytes().all(|b| b.is_ascii_digit()) && v.parse::<u16>().is_ok_and(|n| n > 0)) {
        return None;
    }
    Some(path)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn antigravity_page_origin(url: &str) -> Option<&str> {
    if url.len() > 4096 || url.bytes().any(|byte| byte.is_ascii_control() || matches!(byte, b' ' | b'\\')) {
        return None;
    }
    let base = url.split_once(['?', '#']).map_or(url, |(base, _)| base);
    if base.starts_with('/') { return None; }
    antigravity_local_path(base)?;
    let (scheme, route) = base.split_once("://")?;
    let authority = route.split('/').next()?;
    Some(&base[..scheme.len() + 3 + authority.len()])
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn antigravity_web_area_conversation_from_url(url: &str) -> Option<&str> {
    antigravity_page_origin(url)?;
    let base = url.split_once(['?', '#']).map_or(url, |(base, _)| base);
    let id = antigravity_local_path(base)?.strip_prefix("c/")?;
    validated_antigravity_conversation_id(Some(id)).ok()
}

#[cfg(test)]
pub(super) fn antigravity_link_matches(url: &str, id: &str) -> bool {
    antigravity_conversation_from_url(url) == Some(id)
}

fn ensure_antigravity_frontmost() -> Result<(), JumpError> {
    run_open(&["-b", ANTIGRAVITY_BUNDLE_ID])?;
    activate_running_app(ANTIGRAVITY_BUNDLE_ID, "Antigravity")?;
    #[cfg(target_os = "macos")]
    if macos_ax::wait_for_frontmost_antigravity_pid().is_none() {
        run_open(&["-b", ANTIGRAVITY_BUNDLE_ID])?;
        activate_running_app(ANTIGRAVITY_BUNDLE_ID, "Antigravity")?;
    }
    Ok(())
}

pub(super) fn jump_to_antigravity_conversation(
    detail: Option<&str>,
    project_name: Option<&str>,
    workspace_name: Option<&str>,
    sidebar_project_id: Option<&str>,
    unlinked: bool,
) -> Result<JumpOutcome, JumpError> {
    let id = validated_antigravity_conversation_id(detail)?;
    let sidebar_project_id = sidebar_project_id
        .map(|value| validated_thread_id(Some(value)).map_err(|_| JumpError::InvalidProjectId))
        .transpose()?;
    ensure_antigravity_frontmost()?;

    #[cfg(target_os = "macos")]
    {
        if !macos_ax::trusted_or_prompt() {
            return Ok(JumpOutcome {
                actual_precision: ActualPrecision::AccessibilityRequired,
                action: "focused_antigravity_app".to_string(),
                detail: Some("accessibility_required".to_string()),
            });
        }
        if macos_ax::press_conversation(id, project_name, workspace_name, sidebar_project_id.as_deref(), unlinked)
            || (macos_ax::frontmost_antigravity_pid().is_none()
                && ensure_antigravity_frontmost().is_ok()
                && macos_ax::press_conversation(id, project_name, workspace_name, sidebar_project_id.as_deref(), unlinked))
        {
            return Ok(JumpOutcome {
                actual_precision: ActualPrecision::ExactSession,
                action: "focused_antigravity_conversation".to_string(),
                detail: Some(id.to_string()),
            });
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (id, project_name, workspace_name, sidebar_project_id, unlinked);

    Ok(JumpOutcome {
        actual_precision: ActualPrecision::Window,
        action: "focused_antigravity_app".to_string(),
        detail: Some("Antigravity".to_string()),
    })
}
