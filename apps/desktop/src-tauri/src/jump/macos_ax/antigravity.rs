use super::*;
use crate::jump::antigravity::{
    antigravity_conversation_from_url, antigravity_page_origin,
    antigravity_web_area_conversation_from_url, sidebar_project_uuid,
};

// Validate both representations. A relative CFURL may name a different
// origin through its base, and resolution may normalize a malformed path.
pub(super) struct AxUrl {
    raw: String,
    resolved: Option<String>,
}

impl AxUrl {
    pub(super) fn read(value: &OwnedCf) -> Option<Self> {
        // SAFETY: value and the retained absolute URL live through the conversions.
        unsafe {
            if CFGetTypeID(value.raw()) == CFURLGetTypeID() {
                let raw = cf_string(CFURLGetString(value.raw()), 4096)?;
                let absolute = OwnedCf::from_owned(CFURLCopyAbsoluteURL(value.raw()))?;
                let resolved = cf_string(CFURLGetString(absolute.raw()), 4096)?;
                return Some(Self { raw, resolved: Some(resolved) });
            }
        }
        Some(Self { raw: cf_string(value.raw(), 4096)?, resolved: None })
    }

    fn both(&self, check: impl Fn(&str) -> bool) -> bool {
        check(&self.raw) && self.resolved.as_deref().is_none_or(check)
    }

    fn page_origin(&self) -> Option<&str> {
        let origin = antigravity_page_origin(&self.raw)?;
        self.resolved.as_deref().is_none_or(|url| antigravity_page_origin(url) == Some(origin))
            .then_some(origin)
    }

    pub(super) fn matches_link(&self, origin: &str, id: &str) -> bool {
        self.both(|url| antigravity_conversation_from_url(url) == Some(id)
            && (url.starts_with('/') || antigravity_page_origin(url) == Some(origin)))
    }

    pub(super) fn arrived(&self, origin: &str, id: &str) -> bool {
        self.page_origin() == Some(origin)
            && self.both(|url| antigravity_web_area_conversation_from_url(url) == Some(id))
    }
}

pub(super) fn url_conversation_id(value: &OwnedCf) -> Option<String> {
    let link = AxUrl::read(value)?;
    let id = antigravity_conversation_from_url(&link.raw)?;
    link.both(|url| antigravity_conversation_from_url(url) == Some(id)).then(|| id.to_owned())
}

pub(super) fn ax_web_area_url_allowed(value: &OwnedCf) -> bool {
    AxUrl::read(value).is_some_and(|page| page.page_origin().is_some())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn wait_for_antigravity_route(
    budget: &SearchBudget,
    app: &OwnedCf,
    window: &OwnedCf,
    web_area: Option<&OwnedCf>,
    names: &AxNames,
    pid: i32,
    id: &str,
    origin: &str,
) -> bool {
    // Fail closed when no verified loopback AXWebArea is attached, or on timeout/AX/focus failure,
    // so an unverified or background-window match can never claim ExactSession and clear a reminder.
    let Some(web_area) = web_area else { return false; };
    let verify_deadline = budget.deadline.min(Instant::now() + ANTIGRAVITY_ROUTE_VERIFY_TIMEOUT);
    loop {
        if frontmost_antigravity_pid() != Some(pid) {
            return false;
        }
        if SearchBudget::read_until(web_area, &names.url, verify_deadline)
            .and_then(|url| AxUrl::read(&url))
            .is_some_and(|page| page.arrived(origin, id))
        {
            return frontmost_antigravity_pid() == Some(pid)
                && window_is_focused(app, window, names, verify_deadline);
        }
        let left = verify_deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        thread::sleep(left.min(Duration::from_millis(25)));
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn press_antigravity_link(
    budget: &SearchBudget,
    app: &OwnedCf,
    window: &OwnedCf,
    link: &OwnedCf,
    web_area: Option<&OwnedCf>,
    names: &AxNames,
    pid: i32,
    id: &str,
) -> bool {
    let Some(verified_web_area) = web_area else {
        return false;
    };
    if !ensure_window_focused(app, window, names, budget, ANTIGRAVITY_BUNDLE_ID, pid) {
        return false;
    }
    let read_page = || budget.read(verified_web_area, &names.url).and_then(|url| AxUrl::read(&url));
    let Some(page) = read_page() else { return false; };
    let Some(origin) = page.page_origin() else { return false; };
    if page.arrived(origin, id)
        && frontmost_antigravity_pid() == Some(pid)
        && window_is_focused(app, window, names, budget.deadline)
    {
        return true;
    }
    for attempt in 0..ANTIGRAVITY_MAX_PRESS_ATTEMPTS {
        if !scroll_into_view_if_needed(budget, link, names, pid, attempt > 0) {
            return false;
        }
        let pressed = budget.press(app, window, link, names, pid, || {
            role(budget, link, names).as_deref() == Some("AXLink")
                && read_page().is_some_and(|current| current.page_origin() == Some(origin))
                && budget.read(link, &names.url).and_then(|url| AxUrl::read(&url))
                    .is_some_and(|candidate| candidate.matches_link(origin, id))
        });
        if !pressed {
            return false;
        }
        if wait_for_antigravity_route(budget, app, window, Some(verified_web_area), names, pid, id, origin) {
            return true;
        }
    }
    false
}

pub(super) fn project_url(value: &OwnedCf) -> Option<String> {
    let link = AxUrl::read(value)?;
    let id = sidebar_project_uuid(&link.raw)?;
    link.both(|url| sidebar_project_uuid(url) == Some(id)).then(|| id.to_owned())
}
