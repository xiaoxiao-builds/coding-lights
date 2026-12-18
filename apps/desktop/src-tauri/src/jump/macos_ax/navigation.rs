use super::*;

pub(super) fn wait_for_frontmost_pid(bundle_id: &str, timeout: Duration) -> Option<i32> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(pid) = frontmost_app_pid(bundle_id) {
            return Some(pid);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        thread::sleep(left.min(Duration::from_millis(20)));
    }
}

pub(super) fn window_is_focused(app: &OwnedCf, window: &OwnedCf, names: &AxNames, deadline: Instant) -> bool {
    match focused_window(deadline, app, names) {
        Some(current) => same_element(window, &current),
        // Some Electron versions only expose AXMain when AXFocusedWindow is absent.
        None => SearchBudget::read_until(window, &names.main, deadline)
            .is_some_and(|main| main.raw() == unsafe { kCFBooleanTrue }),
    }
}

pub(super) fn ensure_window_focused(
    app: &OwnedCf,
    window: &OwnedCf,
    names: &AxNames,
    budget: &SearchBudget,
    bundle_id: &str,
    pid: i32,
) -> bool {
    if frontmost_app_pid(bundle_id) != Some(pid) {
        return false;
    }
    if !focused_window(budget.deadline, app, names).is_some_and(|current| same_element(window, &current)) {
        if !budget.timeout_for(window) {
            return false;
        }
        // SAFETY: window was obtained from this application's AXWindows.
        let raised = unsafe { AXUIElementPerformAction(window.raw(), names.raise.raw()) } == AX_SUCCESS;
        if !raised && bundle_id == ANTIGRAVITY_BUNDLE_ID {
            return false;
        }
        if budget.timeout_for(window) {
            let _ = unsafe { AXUIElementSetAttributeValue(window.raw(), names.main.raw(), kCFBooleanTrue) };
        }
        let settle_deadline = budget.deadline.min(Instant::now() + Duration::from_millis(250));
        while !window_is_focused(app, window, names, settle_deadline) {
            let left = settle_deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || frontmost_app_pid(bundle_id) != Some(pid) {
                return false;
            }
            thread::sleep(left.min(Duration::from_millis(20)));
        }
    }
    window_is_focused(app, window, names, budget.deadline)
        && frontmost_app_pid(bundle_id) == Some(pid)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn perform_for_bundle(
    bundle_id: &str,
    budget: &SearchBudget,
    app: &OwnedCf,
    window: &OwnedCf,
    element: &OwnedCf,
    action: &OwnedCf,
    names: &AxNames,
    pid: i32,
    validate: impl FnOnce() -> bool,
) -> bool {
    if !ensure_window_focused(app, window, names, budget, bundle_id, pid) {
        return false;
    }
    if frontmost_app_pid(bundle_id) != Some(pid)
        || !validate()
        || !window_is_focused(app, window, names, budget.deadline)
        || frontmost_app_pid(bundle_id) != Some(pid)
        || !budget.timeout_for(element)
    {
        return false;
    }
    // SAFETY: element is a live AX object and action is an AX action CFString.
    unsafe { AXUIElementPerformAction(element.raw(), action.raw()) == AX_SUCCESS }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn press_for_bundle(
    bundle_id: &str,
    budget: &SearchBudget,
    app: &OwnedCf,
    window: &OwnedCf,
    element: &OwnedCf,
    names: &AxNames,
    pid: i32,
    validate: impl FnOnce() -> bool,
) -> bool {
    perform_for_bundle(bundle_id, budget, app, window, element, &names.press, names, pid, validate)
}

pub(super) fn scroll_into_view_for_bundle(
    bundle_id: &str,
    budget: &SearchBudget,
    element: &OwnedCf,
    names: &AxNames,
    pid: i32,
    force: bool,
) -> bool {
    if !force && !element_is_clipped_offscreen(budget, element, names) {
        return true;
    }
    if frontmost_app_pid(bundle_id) != Some(pid) || !budget.timeout_for(element) {
        return false;
    }
    // SAFETY: element is a live AX object belonging to the focused host window.
    let _ = unsafe { AXUIElementPerformAction(element.raw(), names.scroll_to_visible.raw()) };
    budget.pause(ANTIGRAVITY_SCROLL_SETTLE)
}

pub(super) fn wait_until_settled(
    budget: &SearchBudget,
    timeout: Duration,
    interval: Duration,
    mut check: impl FnMut() -> bool,
) -> bool {
    let deadline = budget.deadline.min(Instant::now() + timeout);
    loop {
        if check() {
            return true;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        thread::sleep(left.min(interval));
    }
}
