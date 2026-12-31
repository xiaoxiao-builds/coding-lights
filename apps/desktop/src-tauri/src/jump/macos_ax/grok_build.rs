use super::*;
use crate::jump::validated_thread_id;

const CURSOR_WINDOW_SCAN_LIMIT: usize = 4000;

fn ax_value_is_one(value: &OwnedCf) -> bool {
    // SAFETY: value is retained and its CF type is checked before conversion.
    unsafe {
        if value.raw() == kCFBooleanTrue {
            return true;
        }
        let mut number = 0.0f64;
        CFGetTypeID(value.raw()) == CFNumberGetTypeID()
            && CFNumberGetValue(value.raw(), CF_NUMBER_DOUBLE_TYPE, (&mut number as *mut f64).cast()) != 0
            && number == 1.0
    }
}

// Only the chat tab carries a session identity. The pane number is local to this window.
fn chat_tab_session(identifier: &str) -> Option<String> {
    let (pane, id) = identifier.strip_prefix("tab-chat-title-pane-")?.split_once('-')?;
    if pane.is_empty() || !pane.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    validated_thread_id(Some(id)).ok()
}

fn tab_session(budget: &SearchBudget, node: &OwnedCf, names: &AxNames) -> Option<String> {
    budget
        .read(node, &names.dom_identifier)
        .and_then(|value| cf_string(value.raw(), 128))
        .and_then(|identifier| chat_tab_session(&identifier))
}

#[derive(Default)]
struct SelectedChatTabScan {
    selected_tabs: usize,
    selected_session: Option<String>,
}

impl SelectedChatTabScan {
    fn visible_session(self) -> Option<String> {
        if self.selected_tabs != 1 {
            return None;
        }
        self.selected_session
    }
}

fn scan_selected_chat_tab(
    window: &OwnedCf,
    names: &AxNames,
    value_name: &OwnedCf,
    budget: &mut SearchBudget,
) -> Option<SelectedChatTabScan> {
    let mut scan = SelectedChatTabScan::default();
    let mut stack = vec![(window.retain(), 0u8)];
    let mut visited = 0usize;

    while let Some((node, depth)) = stack.pop() {
        if budget.remaining == 0 || budget.time_left().is_zero() || visited >= CURSOR_WINDOW_SCAN_LIMIT {
            return None;
        }
        budget.remaining -= 1;
        visited += 1;
        let elem_role = role(budget, &node, names)?;
        match elem_role.as_str() {
            "AXTabPanel" | "AXStaticText" | "AXTextArea" | "AXTextField" | "AXImage" | "AXScrollBar"
            | "AXButton" | "AXCheckBox" => continue,
            "AXGroup" => {
                if subrole(budget, &node, names).as_deref() == Some("AXTabPanel") {
                    continue;
                }
            }
            "AXRadioButton" => {
                if subrole(budget, &node, names).as_deref() == Some("AXTabButton")
                    && budget.read(&node, value_name).is_some_and(|value| ax_value_is_one(&value))
                {
                    scan.selected_tabs += 1;
                    scan.selected_session = tab_session(budget, &node, names);
                }
                continue;
            }
            _ => {}
        }

        let limit = if depth >= 40 { 0 } else { 256 };
        let (children, complete) = element_list(budget, &node, &names.children, limit);
        if !complete {
            return None;
        }
        stack.extend(children.into_iter().rev().map(|child| (child, depth + 1)));
    }

    (!budget.time_left().is_zero()).then_some(scan)
}

pub(in crate::jump) fn visible_grok_conversation(pid: i32) -> Option<String> {
    if !crate::runtime_config::load_runtime_config().grok_build_conversation_metadata_access_enabled {
        return None;
    }
    // SAFETY: a null dictionary checks existing access without prompting.
    if unsafe { AXIsProcessTrustedWithOptions(ptr::null()) } == 0 { return None; }
    // SAFETY: the OS identified this process as the foreground Grok application.
    let app = OwnedCf::from_owned(unsafe { AXUIElementCreateApplication(pid) })?;
    let names = AxNames::new()?;
    let value = OwnedCf::string(c"AXValue")?;
    let mut budget = SearchBudget {
        deadline: Instant::now() + Duration::from_millis(400),
        remaining: CURSOR_WINDOW_SCAN_LIMIT,
    };
    let window = focused_window(budget.deadline, &app, &names)?;
    let session = scan_selected_chat_tab(&window, &names, &value, &mut budget)?.visible_session()?;
    let current = focused_window(budget.deadline, &app, &names)?;
    same_element(&window, &current).then_some(session)
}

#[test]
fn only_a_unique_selected_chat_tab_proves_the_conversation() {
    let id = "aaaa0006-0000-4000-8000-000000000006";
    let identifier = format!("tab-chat-title-pane-12-{id}");
    assert_eq!(chat_tab_session(&identifier).as_deref(), Some(id));
    for other in [
        format!("tabpanel-chat-title-pane-12-{id}"),
        format!("tab-file-title-pane-12-{id}"),
        format!("tab-chat-title-pane--{id}"),
        format!("tab-chat-title-pane-x-{id}"),
        format!("{identifier}-extra"),
        id.to_string(),
    ] {
        assert_eq!(chat_tab_session(&other), None);
    }
    for selected_tabs in [0, 1, 2] {
        let scan = SelectedChatTabScan {
            selected_tabs,
            selected_session: chat_tab_session(&identifier),
        };
        assert_eq!(scan.visible_session().as_deref(), (selected_tabs == 1).then_some(id));
    }
    assert_eq!(
        SelectedChatTabScan { selected_tabs: 1, selected_session: None }.visible_session(),
        None,
    );
}

#[test]
fn ax_value_is_one_requires_boolean_true_or_exact_numeric_one() {
    fn number(value: f64) -> OwnedCf {
        // SAFETY: CFNumberCreate copies the f64 from the live pointer.
        OwnedCf::from_owned(unsafe {
            CFNumberCreate(ptr::null(), CF_NUMBER_DOUBLE_TYPE, (&value as *const f64).cast())
        })
        .unwrap()
    }

    // SAFETY: the boolean constants are live CF objects.
    let selected = OwnedCf::from_owned(unsafe { CFRetain(kCFBooleanTrue) }).unwrap();
    let unselected = OwnedCf::from_owned(unsafe { CFRetain(kCFBooleanFalse) }).unwrap();
    assert!(ax_value_is_one(&selected));
    assert!(ax_value_is_one(&number(1.0)));
    assert!(!ax_value_is_one(&unselected));
    assert!(!ax_value_is_one(&number(0.0)));
    assert!(!ax_value_is_one(&number(1.25)));
    assert!(!ax_value_is_one(&OwnedCf::string(c"1").unwrap()));
}
