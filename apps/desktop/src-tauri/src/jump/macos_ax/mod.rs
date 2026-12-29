use super::{thread, Duration, Instant, ANTIGRAVITY_BUNDLE_ID};
use objc2_app_kit::NSWorkspace;
use std::ffi::{c_char, c_void, CStr};
use std::ptr::{self, NonNull};

const SEARCH_TIMEOUT: Duration = Duration::from_millis(6000);
const MAX_VISITED: usize = 48000;
const MAX_DEPTH: u8 = 64;
const MAX_WINDOWS: usize = 8;
const FIRST_PASS_NODES: usize = 8000;
const POST_SIDEBAR_NODES: usize = 400;
const SIDEBAR_SCAN_NODES: usize = 1500;
const MAX_EDGE_PROBES: usize = 6;
const ANTIGRAVITY_MAX_PRESS_ATTEMPTS: usize = 2;
const ANTIGRAVITY_ROUTE_VERIFY_TIMEOUT: Duration = Duration::from_millis(1000);
const ANTIGRAVITY_FRONTMOST_SETTLE_TIMEOUT: Duration = Duration::from_millis(250);
const ANTIGRAVITY_EXPAND_SETTLE_TIMEOUT: Duration = Duration::from_millis(1000);
const ANTIGRAVITY_SCROLL_SETTLE: Duration = Duration::from_millis(45);
const AX_SUCCESS: i32 = 0;
const AX_ILLEGAL_ARGUMENT: i32 = -25201;
const AX_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
const AX_NO_VALUE: i32 = -25212;
const AX_VALUE_CGSIZE_TYPE: u32 = 2;
const CF_NUMBER_DOUBLE_TYPE: isize = 13;
const UTF8: u32 = 0x08000100;

type CfRef = *const c_void;

#[repr(C)]
struct CfRange {
    location: isize,
    length: isize,
}

#[repr(C)]
struct AxSize {
    width: f64,
    height: f64,
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    static kAXTrustedCheckOptionPrompt: CfRef;
    fn AXIsProcessTrustedWithOptions(options: CfRef) -> u8;
    fn AXUIElementCreateApplication(pid: i32) -> CfRef;
    fn AXUIElementGetTypeID() -> usize;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetValue(value: CfRef, value_type: u32, value_ptr: *mut c_void) -> u8;
    fn AXUIElementSetMessagingTimeout(element: CfRef, seconds: f32) -> i32;
    fn AXUIElementCopyAttributeNames(element: CfRef, names: *mut CfRef) -> i32;
    fn AXUIElementCopyAttributeValue(element: CfRef, attribute: CfRef, value: *mut CfRef) -> i32;
    fn AXUIElementGetAttributeValueCount(element: CfRef, attribute: CfRef, count: *mut isize) -> i32;
    fn AXUIElementCopyAttributeValues(element: CfRef, attribute: CfRef, index: isize,
        limit: isize, values: *mut CfRef) -> i32;
    fn AXUIElementSetAttributeValue(element: CfRef, attribute: CfRef, value: CfRef) -> i32;
    fn AXUIElementPerformAction(element: CfRef, action: CfRef) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFBooleanTrue: CfRef;
    static kCFBooleanFalse: CfRef;
    fn CFRetain(value: CfRef) -> CfRef;
    fn CFRelease(value: CfRef);
    fn CFEqual(left: CfRef, right: CfRef) -> u8;
    fn CFGetTypeID(value: CfRef) -> usize;
    fn CFArrayGetTypeID() -> usize;
    fn CFArrayGetCount(array: CfRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CfRef, index: isize) -> CfRef;
    fn CFNumberGetTypeID() -> usize;
    fn CFNumberGetValue(number: CfRef, number_type: isize, value: *mut c_void) -> u8;
    #[cfg(test)]
    fn CFNumberCreate(allocator: CfRef, number_type: isize, value: CfRef) -> CfRef;
    fn CFDictionaryCreate(allocator: CfRef, keys: *mut CfRef, values: *mut CfRef,
        count: isize, key_callbacks: CfRef, value_callbacks: CfRef) -> CfRef;
    fn CFStringGetTypeID() -> usize;
    fn CFStringCreateWithCString(allocator: CfRef, value: *const c_char, encoding: u32) -> CfRef;
    fn CFStringGetLength(value: CfRef) -> isize;
    fn CFStringGetBytes(value: CfRef, range: CfRange, encoding: u32, loss_byte: u8,
        external: u8, buffer: *mut u8, capacity: isize, used: *mut isize) -> isize;
    fn CFURLGetTypeID() -> usize;
    fn CFURLCopyAbsoluteURL(value: CfRef) -> CfRef;
    fn CFURLGetString(value: CfRef) -> CfRef;
    #[cfg(test)]
    fn CFURLCreateWithString(allocator: CfRef, value: CfRef, base: CfRef) -> CfRef;
}

struct OwnedCf(NonNull<c_void>);

impl OwnedCf {
    // All callers transfer a reference from a Create, Copy, or Retain call.
    fn from_owned(value: CfRef) -> Option<Self> {
        NonNull::new(value.cast_mut()).map(Self)
    }

    fn raw(&self) -> CfRef { self.0.as_ptr() }

    fn retain(&self) -> Self {
        // SAFETY: self owns the reference until this additional retain succeeds.
        let retained = unsafe { CFRetain(self.raw()) };
        Self::from_owned(retained).expect("CFRetain returns its non-null argument")
    }

    fn string(value: &CStr) -> Option<Self> {
        // SAFETY: value is a live NUL-terminated string. Null selects the default allocator.
        Self::from_owned(unsafe { CFStringCreateWithCString(ptr::null(), value.as_ptr(), UTF8) })
    }
}

impl Drop for OwnedCf {
    fn drop(&mut self) {
        // SAFETY: the wrapper owns exactly one reference.
        unsafe { CFRelease(self.raw()) };
    }
}

struct AxNames {
    focused_window: OwnedCf,
    windows: OwnedCf,
    role: OwnedCf,
    subrole: OwnedCf,
    dom_identifier: OwnedCf,
    dom_class_list: OwnedCf,
    parent: OwnedCf,
    children: OwnedCf,
    url: OwnedCf,
    size: OwnedCf,
    expanded: OwnedCf,
    title: OwnedCf,
    description: OwnedCf,
    raise: OwnedCf,
    main: OwnedCf,
    press: OwnedCf,
    scroll_to_visible: OwnedCf,
}

impl AxNames {
    fn new() -> Option<Self> {
        Some(Self {
            focused_window: OwnedCf::string(c"AXFocusedWindow")?,
            windows: OwnedCf::string(c"AXWindows")?,
            role: OwnedCf::string(c"AXRole")?,
            subrole: OwnedCf::string(c"AXSubrole")?,
            dom_identifier: OwnedCf::string(c"AXDOMIdentifier")?,
            dom_class_list: OwnedCf::string(c"AXDOMClassList")?,
            parent: OwnedCf::string(c"AXParent")?,
            children: OwnedCf::string(c"AXChildren")?,
            url: OwnedCf::string(c"AXURL")?,
            size: OwnedCf::string(c"AXSize")?,
            expanded: OwnedCf::string(c"AXExpanded")?,
            title: OwnedCf::string(c"AXTitle")?,
            description: OwnedCf::string(c"AXDescription")?,
            raise: OwnedCf::string(c"AXRaise")?,
            main: OwnedCf::string(c"AXMain")?,
            press: OwnedCf::string(c"AXPress")?,
            scroll_to_visible: OwnedCf::string(c"AXScrollToVisible")?,
        })
    }
}

pub(super) fn trusted_or_prompt() -> bool {
    // SAFETY: a null dictionary performs a non-prompting permission check.
    if unsafe { AXIsProcessTrustedWithOptions(ptr::null()) } != 0 {
        return true;
    }
    // SAFETY: both entries are permanent framework constants, so the dictionary
    // can use null callbacks. CFDictionaryCreate copies these one-entry arrays.
    let options = unsafe {
        let mut key = kAXTrustedCheckOptionPrompt;
        let mut value = kCFBooleanTrue;
        OwnedCf::from_owned(CFDictionaryCreate(ptr::null(), &mut key, &mut value,
            1, ptr::null(), ptr::null()))
    };
    // SAFETY: options is a live CFDictionary throughout the synchronous call.
    options.is_some_and(|options| unsafe { AXIsProcessTrustedWithOptions(options.raw()) } != 0)
}

fn frontmost_app_pid(bundle_id: &str) -> Option<i32> {
    let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    if app.bundleIdentifier()?.to_string() != bundle_id {
        return None;
    }
    let pid = app.processIdentifier();
    (pid > 0).then_some(pid)
}

pub(super) fn frontmost_antigravity_pid() -> Option<i32> {
    frontmost_app_pid(ANTIGRAVITY_BUNDLE_ID)
}

pub(super) fn wait_for_frontmost_antigravity_pid() -> Option<i32> {
    navigation::wait_for_frontmost_pid(ANTIGRAVITY_BUNDLE_ID, ANTIGRAVITY_FRONTMOST_SETTLE_TIMEOUT)
}

enum AxRead {
    Value(OwnedCf),
    Absent,
    Error,
}

struct SearchBudget {
    deadline: Instant,
    remaining: usize,
}

impl SearchBudget {
    fn time_left(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    fn timeout_for(&self, element: &OwnedCf) -> bool {
        Self::timeout_until(element, self.deadline)
    }

    fn timeout_until(element: &OwnedCf, deadline: Instant) -> bool {
        let time_left = deadline.saturating_duration_since(Instant::now());
        // SAFETY: element is a live AX object. The timeout is per object.
        !time_left.is_zero() && unsafe { AXUIElementSetMessagingTimeout(element.raw(), time_left.as_secs_f32()) } == AX_SUCCESS
    }

    fn pause(&self, delay: Duration) -> bool {
        if self.time_left() <= delay { return false; }
        thread::sleep(delay);
        true
    }

    fn read(&self, element: &OwnedCf, attribute: &OwnedCf) -> Option<OwnedCf> {
        Self::read_until(element, attribute, self.deadline)
    }

    fn read_status(&self, element: &OwnedCf, attribute: &OwnedCf) -> AxRead {
        Self::read_status_until(element, attribute, self.deadline)
    }

    fn read_status_until(element: &OwnedCf, attribute: &OwnedCf, deadline: Instant) -> AxRead {
        if !Self::timeout_until(element, deadline) { return AxRead::Error; }
        let mut value = ptr::null();
        // SAFETY: both objects are live, and value is writable storage for a retained output.
        let result = unsafe { AXUIElementCopyAttributeValue(element.raw(), attribute.raw(), &mut value) };
        let value = OwnedCf::from_owned(value);
        match result {
            AX_SUCCESS => value.map_or(AxRead::Absent, AxRead::Value),
            AX_ATTRIBUTE_UNSUPPORTED | AX_NO_VALUE => AxRead::Absent,
            _ => AxRead::Error,
        }
    }

    fn read_until(element: &OwnedCf, attribute: &OwnedCf, deadline: Instant) -> Option<OwnedCf> {
        match Self::read_status_until(element, attribute, deadline) {
            AxRead::Value(value) => Some(value),
            AxRead::Absent | AxRead::Error => None,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn perform(&self, app: &OwnedCf, window: &OwnedCf, element: &OwnedCf, action: &OwnedCf,
        names: &AxNames, pid: i32, validate: impl FnOnce() -> bool) -> bool {
        navigation::perform_for_bundle(ANTIGRAVITY_BUNDLE_ID, self, app, window, element, action, names, pid, validate)
    }

    fn press(&self, app: &OwnedCf, window: &OwnedCf, element: &OwnedCf, names: &AxNames, pid: i32,
        validate: impl FnOnce() -> bool) -> bool {
        self.perform(app, window, element, &names.press, names, pid, validate)
    }
}

fn cf_string(value: CfRef, max_bytes: usize) -> Option<String> {
    // SAFETY: callers keep the owning object alive. Verify the CF type before reading.
    unsafe {
        if value.is_null() || CFGetTypeID(value) != CFStringGetTypeID() { return None; }
        let length = CFStringGetLength(value);
        if length < 0 || length as usize > max_bytes { return None; }
        let mut buffer = vec![0; max_bytes.min(length as usize * 3)];
        let mut used = 0;
        let converted = CFStringGetBytes(value, CfRange { location: 0, length }, UTF8, 0, 0,
            buffer.as_mut_ptr(), buffer.len() as isize, &mut used);
        if converted != length || used < 0 || used as usize > buffer.len() { return None; }
        buffer.truncate(used as usize);
        String::from_utf8(buffer).ok()
    }
}

fn same_element(left: &OwnedCf, right: &OwnedCf) -> bool {
    // SAFETY: both CF references are retained for the comparison.
    unsafe { CFEqual(left.raw(), right.raw()) != 0 }
}

fn element_is_clipped_offscreen(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> bool {
    let Some(value) = budget.read(element, &names.size) else { return false; };
    // SAFETY: value is retained and its CF type is checked before reading CGSize.
    unsafe {
        if CFGetTypeID(value.raw()) != AXValueGetTypeID() { return false; }
        let mut size = AxSize { width: 0.0, height: 0.0 };
        AXValueGetValue(value.raw(), AX_VALUE_CGSIZE_TYPE, (&mut size as *mut AxSize).cast()) != 0
            && (size.height < 8.0 || size.width <= 0.0)
    }
}

fn scroll_into_view_if_needed(
    budget: &SearchBudget,
    element: &OwnedCf,
    names: &AxNames,
    pid: i32,
    force: bool,
) -> bool {
    navigation::scroll_into_view_for_bundle(ANTIGRAVITY_BUNDLE_ID, budget, element, names, pid, force)
}

fn role(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> Option<String> {
    budget.read(element, &names.role).and_then(|value| cf_string(value.raw(), 64))
}

fn subrole(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> Option<String> {
    budget.read(element, &names.subrole).and_then(|value| cf_string(value.raw(), 64))
}

fn dom_classes(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> Vec<String> {
    let Some(value) = budget.read(element, &names.dom_class_list) else {
        return Vec::new();
    };
    // SAFETY: value is retained and its CF type is verified as CFArray before indexing.
    unsafe {
        if CFGetTypeID(value.raw()) != CFArrayGetTypeID() {
            return Vec::new();
        }
        let count = (CFArrayGetCount(value.raw()) as usize).min(32);
        (0..count)
            .filter_map(|index| cf_string(CFArrayGetValueAtIndex(value.raw(), index as isize), 128))
            .collect()
    }
}

fn is_sidebar_landmark(budget: &SearchBudget, element: &OwnedCf, elem_role: Option<&str>, names: &AxNames) -> bool {
    if elem_role != Some("AXGroup") {
        return false;
    }
    // Language-agnostic structural landmark match (works across all UI locales without matching breadcrumbs).
    if subrole(budget, element, names).as_deref() == Some("AXLandmarkNavigation")
        && dom_classes(budget, element, names).iter().any(|c| c == "bg-sidebar")
    {
        return true;
    }
    budget
        .read(element, &names.description)
        .and_then(|value| cf_string(value.raw(), 64))
        .is_some_and(|value| value == "Sidebar")
}

fn is_section_heading_element(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> bool {
    dom_classes(budget, element, names)
        .iter()
        .any(|c| c == "text-foreground/50")
}

fn expanded_state(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> Option<bool> {
    budget.read(element, &names.expanded).and_then(|value| {
        // SAFETY: kCFBooleanTrue and kCFBooleanFalse are immutable singletons.
        if value.raw() == unsafe { kCFBooleanTrue } {
            Some(true)
        } else if value.raw() == unsafe { kCFBooleanFalse } {
            Some(false)
        } else {
            None
        }
    })
}

fn button_labels(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> Vec<String> {
    [&names.title, &names.description].iter().filter_map(|attribute| {
        budget.read(element, attribute).and_then(|value| cf_string(value.raw(), 1024))
            .map(|value| value.trim().to_owned()).filter(|value| !value.is_empty())
    }).collect()
}

fn declares_attribute(budget: &SearchBudget, element: &OwnedCf, target: &OwnedCf) -> bool {
    if !budget.timeout_for(element) {
        return false;
    }
    let mut array = ptr::null();
    // SAFETY: element is live and array is writable storage for a retained CFArray output.
    let status = unsafe { AXUIElementCopyAttributeNames(element.raw(), &mut array) };
    let Some(array) = OwnedCf::from_owned(array).filter(|_| status == AX_SUCCESS) else {
        return false;
    };
    // SAFETY: array is retained and verified as CFArray before reading items.
    unsafe {
        if CFGetTypeID(array.raw()) != CFArrayGetTypeID() {
            return false;
        }
        let count = (CFArrayGetCount(array.raw()) as usize).min(128);
        (0..count).any(|index| {
            let item = CFArrayGetValueAtIndex(array.raw(), index as isize);
            !item.is_null() && CFEqual(item, target.raw()) != 0
        })
    }
}

fn is_collapsed_sidebar_toggle(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> bool {
    if expanded_state(budget, element, names) != Some(false) {
        return false;
    }
    let has_legacy_english_label = [&names.description, &names.title].iter().any(|attribute| {
        budget
            .read(element, attribute)
            .and_then(|value| cf_string(value.raw(), 128))
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("toggle sidebar"))
    });
    if has_legacy_english_label {
        return true;
    }
    // Language-agnostic structural match: top-left titlebar toolbar container (`absolute left-0 top-0`)
    // where this button is the unique child declaring `aria-expanded` (`AXExpanded` in attribute names).
    if !declares_attribute(budget, element, &names.expanded) {
        return false;
    }
    let Some(parent) = budget.read(element, &names.parent) else {
        return false;
    };
    // SAFETY: parent is retained and its CF type is verified as AXUIElement before inspecting it.
    if unsafe { CFGetTypeID(parent.raw()) != AXUIElementGetTypeID() } {
        return false;
    }
    if role(budget, &parent, names).as_deref() != Some("AXGroup") {
        return false;
    }
    if !super::is_structural_sidebar_toggle(
        &dom_classes(budget, element, names),
        &dom_classes(budget, &parent, names),
    ) {
        return false;
    }
    let (siblings, complete) = element_list(budget, &parent, &names.children, 16);
    if !complete {
        return false;
    }
    let mut expanded_buttons = 0usize;
    let mut contains_self = false;
    for sibling in &siblings {
        if role(budget, sibling, names).as_deref() == Some("AXButton")
            && declares_attribute(budget, sibling, &names.expanded)
        {
            expanded_buttons += 1;
            if same_element(sibling, element) {
                contains_self = true;
            }
        }
    }
    contains_self && expanded_buttons == 1
}

// The count is bounded in the AX call, before data is materialized in this process.
fn element_list(budget: &SearchBudget, element: &OwnedCf, attribute: &OwnedCf, limit: usize) -> (Vec<OwnedCf>, bool) {
    if !budget.timeout_for(element) { return (Vec::new(), false); }
    let mut array = ptr::null();
    // SAFETY: element and attribute are live. The call writes a retained CFArray.
    let result = unsafe { AXUIElementCopyAttributeValues(element.raw(), attribute.raw(), 0,
        (limit + 1) as isize, &mut array) };
    let array = OwnedCf::from_owned(array);
    if matches!(result, AX_ATTRIBUTE_UNSUPPORTED | AX_NO_VALUE) {
        return (Vec::new(), true);
    }
    if result == AX_ILLEGAL_ARGUMENT && budget.timeout_for(element) {
        let mut count = -1;
        // SAFETY: the element and attribute are live, and count is a writable CFIndex.
        let count_status = unsafe { AXUIElementGetAttributeValueCount(element.raw(), attribute.raw(), &mut count) };
        return (Vec::new(), count_status == AX_SUCCESS && count == 0);
    }
    let Some(array) = array.filter(|array| result == AX_SUCCESS
        && unsafe { CFGetTypeID(array.raw()) == CFArrayGetTypeID() }) else {
        return (Vec::new(), false);
    };
    // SAFETY: array is a live CFArray, and each retained AX child is type-checked.
    unsafe {
        let count = CFArrayGetCount(array.raw()) as usize;
        let objects: Vec<_> = (0..count.min(limit)).filter_map(|index| {
            let child = CFArrayGetValueAtIndex(array.raw(), index as isize);
            (!child.is_null() && CFGetTypeID(child) == AXUIElementGetTypeID())
                .then(|| OwnedCf::from_owned(CFRetain(child))).flatten()
        }).collect();
        let complete = objects.len() == count;
        (objects, complete)
    }
}

fn focused_window(deadline: Instant, app: &OwnedCf, names: &AxNames) -> Option<OwnedCf> {
    if let Some(window) = SearchBudget::read_until(app, &names.focused_window, deadline) {
        // SAFETY: window owns a live CF value, which may be tested against the AX type ID.
        if unsafe { CFGetTypeID(window.raw()) == AXUIElementGetTypeID() } {
            return Some(window);
        }
    }
    None
}

fn search_windows(budget: &SearchBudget, app: &OwnedCf, names: &AxNames) -> (Vec<OwnedCf>, bool) {
    let mut windows: Vec<_> = focused_window(budget.deadline, app, names).into_iter().collect();
    let (others, mut complete) = element_list(budget, app, &names.windows, MAX_WINDOWS);
    for window in others {
        if windows.iter().any(|prior| same_element(prior, &window)) { continue; }
        if windows.len() == MAX_WINDOWS { complete = false; break; }
        windows.push(window);
    }
    (windows, complete)
}


mod navigation;
use self::navigation::{ensure_window_focused, window_is_focused};
mod sidebar;
pub(super) use self::sidebar::press_conversation;

pub(super) mod grok_build;
mod antigravity;
use self::antigravity::{ax_web_area_url_allowed, press_antigravity_link, project_url, url_conversation_id};
#[cfg(test)]
use self::antigravity::{AxUrl, wait_for_antigravity_route};

