use super::*;
use crate::jump::validated_thread_id;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const CURSOR_AGENTS_TITLES: [&str; 3] = ["Grok Build Agents", "Cursor Agents", "Grok Build"];
const CURSOR_WINDOW_LIST_LIMIT: usize = 64;
const CURSOR_WINDOW_SCAN_LIMIT: usize = 4000;
const CURSOR_MAX_AGENTS_WINDOWS: usize = 2;
const CURSOR_MAX_PRESS_ATTEMPTS: usize = 3;
const CURSOR_MAX_MORE_CLICKS: usize = 5;
const CURSOR_MAX_WORKTREE_EXPANDS: usize = 2;
const CURSOR_ROW_VALIDATE_SCAN_LIMIT: usize = 64;
const CURSOR_FRONTMOST_SETTLE_TIMEOUT: Duration = Duration::from_millis(800);
const CURSOR_EXPAND_SETTLE_TIMEOUT: Duration = Duration::from_millis(600);
const CURSOR_TAB_VERIFY_TIMEOUT: Duration = Duration::from_millis(600);
const REPO_DOM_PREFIX: &str = "repository%3a";

pub(in crate::jump) fn is_cursor_agents_title_text(title: &str) -> bool {
    if CURSOR_AGENTS_TITLES.contains(&title) {
        return true;
    }
    let Some(version) = title.strip_prefix("Grok Build ") else {
        return false;
    };
    let parts: Vec<&str> = version.split('.').collect();
    (2..=4).contains(&parts.len())
        && parts.iter().all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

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

fn ax_trimmed_text(
    budget: &SearchBudget,
    element: &OwnedCf,
    attribute: &OwnedCf,
    max_bytes: usize,
) -> Option<String> {
    budget.read(element, attribute)
        .and_then(|value| cf_string(value.raw(), max_bytes))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn ax_text_matches(
    budget: &SearchBudget,
    element: &OwnedCf,
    attribute: &OwnedCf,
    expected: &str,
) -> bool {
    budget.read(element, attribute)
        .and_then(|value| cf_string(value.raw(), 1024))
        .is_some_and(|value| value.trim() == expected)
}

fn dom_identifier(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> Option<String> {
    budget.read(element, &names.dom_identifier)
        .and_then(|value| cf_string(value.raw(), 2048))
}

fn ax_parent(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> Option<OwnedCf> {
    let parent = budget.read(element, &names.parent)?;
    // SAFETY: parent is a retained CF object; verify AXUIElement type before returning.
    (unsafe { CFGetTypeID(parent.raw()) == AXUIElementGetTypeID() }).then_some(parent)
}

fn ax_is_cursor_agents_window(
    budget: &SearchBudget,
    window: &OwnedCf,
    names: &AxNames,
) -> bool {
    budget.read(window, &names.title)
        .and_then(|value| cf_string(value.raw(), 1024))
        .is_some_and(|value| is_cursor_agents_title_text(value.trim()))
}

pub(in crate::jump) fn has_visible_cursor_agents_window() -> bool {
    let bundle_id = NSString::from_str(CURSOR_BUNDLE_ID);
    let applications = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle_id);
    let (Some(application), Some(names), Some(minimized)) = (
        applications.firstObject(),
        AxNames::new(),
        OwnedCf::string(c"AXMinimized"),
    ) else {
        return false;
    };
    let Some(pid) = running_app_pid(&application) else { return false; };
    // SAFETY: the PID came from the running Cursor application.
    let Some(app) = OwnedCf::from_owned(unsafe { AXUIElementCreateApplication(pid) }) else {
        return false;
    };
    let budget = SearchBudget { deadline: Instant::now() + Duration::from_millis(250), remaining: 0 };
    let (windows, _) = element_list(&budget, &app, &names.windows, CURSOR_WINDOW_LIST_LIMIT);
    windows.iter().any(|window| {
        ax_is_cursor_agents_window(&budget, window, &names)
            && !budget.read(window, &minimized).is_some_and(|value| ax_value_is_one(&value))
            && !budget.time_left().is_zero()
    })
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            let decoded = (hi << 4) | lo;
            if decoded == 0 {
                return None;
            }
            out.push(decoded);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return None;
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn find_ascii_case_insensitive(haystack: &str, needle_lower: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    h.windows(n.len()).position(|window| {
        window.iter().zip(n.iter()).all(|(a, b)| a.to_ascii_lowercase() == *b)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum GrokDomKind {
    Head { repo_path: String },
    List { repo_path: String },
    More { repo_path: String },
    Empty { repo_path: String },
    Row { repo_path: Option<String>, uuid: String },
}

fn parse_grok_dom_id(dom_id: &str) -> Option<GrokDomKind> {
    if let Some(pos) = find_ascii_case_insensitive(dom_id, REPO_DOM_PREFIX) {
        let after = &dom_id[pos + REPO_DOM_PREFIX.len()..];
        let (encoded_repo, suffix) = after.split_once('/')?;
        let repo_path = percent_decode_utf8(encoded_repo)?;
        return match suffix {
            "head" => Some(GrokDomKind::Head { repo_path }),
            "list" => Some(GrokDomKind::List { repo_path }),
            "more" => Some(GrokDomKind::More { repo_path }),
            "empty" => Some(GrokDomKind::Empty { repo_path }),
            rest if rest.starts_with("row/") => {
                let uuid = validated_thread_id(Some(&rest["row/".len()..])).ok()?;
                Some(GrokDomKind::Row { repo_path: Some(repo_path), uuid })
            }
            _ => None,
        };
    }
    if let Some((_, raw_uuid)) = dom_id.rsplit_once("/row/") {
        let uuid = validated_thread_id(Some(raw_uuid)).ok()?;
        return Some(GrokDomKind::Row { repo_path: None, uuid });
    }
    None
}

fn trim_trailing_slashes(path: &str) -> &str {
    if path == "/" {
        return "/";
    }
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() && path.starts_with('/') { "/" } else { trimmed }
}

fn normalized_target_workspace(workspace_name: Option<&str>) -> Option<&str> {
    let trimmed = workspace_name?.trim();
    if trimmed.is_empty() || trimmed == "Cursor" || trimmed == "Grok Build" {
        return None;
    }
    Some(trim_trailing_slashes(trimmed))
}

fn is_direct_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir())
}

fn read_direct_git_pointer(dir: &Path, name: &str) -> Option<String> {
    const MAX_POINTER_BYTES: u64 = 4096;
    let file_path = dir.join(name);
    let meta = fs::symlink_metadata(&file_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_POINTER_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(&file_path).ok()?.take(MAX_POINTER_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_POINTER_BYTES {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    let line = text.strip_suffix('\n').unwrap_or(text);
    let line = line.strip_suffix('\r').unwrap_or(line).trim();
    if line.is_empty() || line.encode_utf16().count() > 4096 || line.chars().any(char::is_control) {
        return None;
    }
    Some(line.to_string())
}

fn resolve_git_relative(base: &Path, target: &str) -> PathBuf {
    let candidate = Path::new(target);
    if candidate.is_absolute() { candidate.to_path_buf() } else { base.join(candidate) }
}

/// Two-way structural verification for a linked Git worktree (`worktree/.git` -> `gitdir` ->
/// `commondir` + back-pointer `gitdir`). Never reads `.git/config`.
fn resolve_git_worktree_main_repo(worktree: &Path) -> Option<PathBuf> {
    let worktree_physical = fs::canonicalize(worktree).ok()?;
    if !is_direct_directory(&worktree_physical) {
        return None;
    }
    let raw_gitdir = read_direct_git_pointer(&worktree_physical, ".git")?
        .strip_prefix("gitdir:")?
        .trim()
        .to_string();
    if raw_gitdir.is_empty() || raw_gitdir.starts_with("//") {
        return None;
    }
    let raw_gitdir_path = resolve_git_relative(&worktree_physical, &raw_gitdir);
    if !is_direct_directory(&raw_gitdir_path) {
        return None;
    }
    let gitdir = fs::canonicalize(&raw_gitdir_path).ok()?;
    if !is_direct_directory(&gitdir) {
        return None;
    }
    let raw_common = read_direct_git_pointer(&gitdir, "commondir")?;
    if raw_common.starts_with("//") {
        return None;
    }
    let common_git_dir = fs::canonicalize(resolve_git_relative(&gitdir, &raw_common)).ok()?;
    if !is_direct_directory(&common_git_dir)
        || common_git_dir.file_name().and_then(|n| n.to_str()) != Some(".git")
    {
        return None;
    }
    let main_repo = fs::canonicalize(common_git_dir.parent()?).ok()?;
    if !is_direct_directory(&main_repo) || main_repo == worktree_physical {
        return None;
    }
    let direct_dot_git = main_repo.join(".git");
    if !is_direct_directory(&direct_dot_git) || fs::canonicalize(&direct_dot_git).ok().as_ref() != Some(&common_git_dir) {
        return None;
    }
    let direct_worktrees = common_git_dir.join("worktrees");
    let gitdir_leaf = gitdir.file_name()?;
    let direct_gitdir = direct_worktrees.join(gitdir_leaf);
    if !is_direct_directory(&direct_worktrees)
        || !is_direct_directory(&direct_gitdir)
        || gitdir.parent() != Some(direct_worktrees.as_path())
        || fs::canonicalize(&direct_gitdir).ok().as_ref() != Some(&gitdir)
    {
        return None;
    }
    let raw_back = read_direct_git_pointer(&gitdir, "gitdir")?;
    if raw_back.starts_with("//") {
        return None;
    }
    let back_path = resolve_git_relative(&gitdir, &raw_back);
    if back_path.file_name().and_then(|n| n.to_str()) != Some(".git") {
        return None;
    }
    let back_parent = fs::canonicalize(back_path.parent()?).ok()?;
    (back_parent == worktree_physical).then_some(main_repo)
}

const REPO_MATCH_NONE: u8 = 0;
const REPO_MATCH_WORKTREE: u8 = 1;
const REPO_MATCH_EXACT: u8 = 2;

fn grok_repo_match_rank(actual_repo: &str, target_workspace: Option<&str>) -> u8 {
    let norm_actual = trim_trailing_slashes(actual_repo.trim());
    let Some(target) = normalized_target_workspace(target_workspace) else {
        return if norm_actual.is_empty() { REPO_MATCH_EXACT } else { REPO_MATCH_NONE };
    };
    if norm_actual.is_empty() || !target.starts_with('/') {
        return REPO_MATCH_NONE;
    }
    if norm_actual == target {
        return REPO_MATCH_EXACT;
    }
    let target_canon = fs::canonicalize(target).ok();
    if let (Ok(left), Some(right)) = (fs::canonicalize(norm_actual), target_canon.as_ref()) {
        if &left == right {
            return REPO_MATCH_EXACT;
        }
    }
    if let Some(target_physical) = target_canon {
        if resolve_git_worktree_main_repo(Path::new(norm_actual)).as_ref() == Some(&target_physical) {
            return REPO_MATCH_WORKTREE;
        }
    }
    REPO_MATCH_NONE
}

fn is_show_sidebar_label(label: &str) -> bool {
    matches!(label, "Show Sidebar" | "显示侧边栏")
}

fn is_show_sidebar_button(budget: &SearchBudget, element: &OwnedCf, names: &AxNames) -> bool {
    [&names.description, &names.title].iter().any(|attr| {
        ax_trimmed_text(budget, element, attr, 128)
            .is_some_and(|label| is_show_sidebar_label(&label))
    })
}

fn is_outer_repos_section_label(label: &str) -> bool {
    matches!(label, "Repositories" | "仓库" | "Projects" | "项目" | "Workspaces" | "工作区")
}

fn is_outer_pinned_section_label(label: &str) -> bool {
    matches!(label, "Pinned" | "已置顶")
}

fn is_mirror_section_label(label: &str) -> bool {
    matches!(label, "Pinned" | "已置顶" | "Unread" | "未读" | "Recent" | "最近")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RowButtonCandidate {
    has_desc: bool,
    has_title: bool,
    matches_title: bool,
}

fn select_primary_row_button(candidates: &[RowButtonCandidate]) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
    let title_matches: Vec<usize> = candidates.iter().enumerate()
        .filter(|(_, c)| c.matches_title)
        .map(|(i, _)| i)
        .collect();
    if title_matches.len() == 1 {
        return Some(title_matches[0]);
    }
    if title_matches.len() > 1 {
        return None;
    }
    if candidates.len() == 1 {
        return Some(0);
    }
    let primary: Vec<usize> = candidates.iter().enumerate()
        .filter(|(_, c)| c.has_desc && !c.has_title)
        .map(|(i, _)| i)
        .collect();
    (primary.len() == 1).then(|| primary[0])
}

fn select_grok_uuid_row<T>(
    candidates: &[T],
    target_workspace: Option<&str>,
    window_index_of: impl Fn(&T) -> usize,
    repo_path_of: impl Fn(&T) -> Option<&str>,
) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
    let first_window = window_index_of(&candidates[0]);
    if candidates.iter().any(|item| window_index_of(item) != first_window) {
        return None;
    }
    if candidates.len() == 1 {
        return Some(0);
    }
    for wanted_rank in [REPO_MATCH_EXACT, REPO_MATCH_WORKTREE] {
        if let Some((idx, _)) = candidates.iter().enumerate().find(|(_, item)| {
            repo_path_of(item).is_some_and(|repo| grok_repo_match_rank(repo, target_workspace) == wanted_rank)
        }) {
            return Some(idx);
        }
    }
    if let Some((idx, _)) = candidates.iter().enumerate().find(|(_, item)| repo_path_of(item).is_some()) {
        return Some(idx);
    }
    Some(0)
}

#[derive(Clone, Copy)]
struct CursorTarget<'a> {
    id: &'a str,
    title: Option<&'a str>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CursorControlKind {
    SidebarToggle,
    SidebarListButton,
    TabButton,
    IdentifiedTab,
}

struct CursorControlTarget {
    element: OwnedCf,
    kind: CursorControlKind,
    list_id: Option<usize>,
    section_title: Option<String>,
}

struct GrokRowGroup {
    serial: usize,
    repo_path: Option<String>,
    direct_button: Option<OwnedCf>,
    buttons: Vec<(OwnedCf, RowButtonCandidate)>,
}

struct GrokUuidRow {
    repo_path: Option<String>,
    element: OwnedCf,
}

struct GrokRepoHeader {
    repo_path: String,
    expanded: bool,
    element: OwnedCf,
}

struct GrokRepoMore {
    serial: usize,
    repo_path: String,
    element: OwnedCf,
}

fn cursor_workspace_label(workspace_name: Option<&str>) -> Option<&str> {
    let trimmed = normalized_target_workspace(workspace_name)?;
    std::path::Path::new(trimmed)
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .or(Some(trimmed))
}

fn select_unique_sidebar_index<T>(
    candidates: &[T],
    workspace_label: Option<&str>,
    list_id_of: impl Fn(&T) -> Option<usize>,
    section_title_of: impl Fn(&T) -> Option<&str>,
    window_index_of: impl Fn(&T) -> usize,
    is_list_button: impl Fn(&T) -> bool,
) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
    if let Some(expected_ws) = workspace_label {
        let mut ws_matches = candidates.iter().enumerate().filter(|(_, item)| {
            section_title_of(item).is_some_and(|section| section.eq_ignore_ascii_case(expected_ws))
        });
        if let Some((index, _)) = ws_matches.next() {
            return ws_matches.next().is_none().then_some(index);
        }
        // Only fall back to a single match if its section title isn't a conflicting project.
        if candidates.len() == 1 {
            let section = section_title_of(&candidates[0]);
            if section.is_none() || section.is_some_and(is_mirror_section_label) {
                return Some(0);
            }
        }
        return None;
    }
    if candidates.len() == 1 {
        return Some(0);
    }
    // Grok Build mirrors an unread/pinned conversation in both a top mirror section and its project list.
    if candidates.len() == 2
        && window_index_of(&candidates[0]) == window_index_of(&candidates[1])
        && is_list_button(&candidates[0])
        && is_list_button(&candidates[1])
    {
        if let (Some(a), Some(b)) = (list_id_of(&candidates[0]), list_id_of(&candidates[1])) {
            if a != b {
                let first_mirror = section_title_of(&candidates[0]).is_some_and(is_mirror_section_label);
                let second_mirror = section_title_of(&candidates[1]).is_some_and(is_mirror_section_label);
                if first_mirror != second_mirror {
                    return Some(if first_mirror { 1 } else { 0 });
                }
            }
        }
    }
    None
}

#[derive(Default)]
struct CursorWindowScan {
    uuid_rows: Vec<GrokUuidRow>,
    ambiguous_uuid_row: bool,
    repo_headers: Vec<GrokRepoHeader>,
    repo_more_buttons: Vec<GrokRepoMore>,
    repo_row_counts: HashMap<String, usize>,
    repo_empty_repos: HashSet<String>,
    outer_repos_sections: Vec<OwnedCf>,
    outer_pinned_sections: Vec<OwnedCf>,
    legacy_collapsed_headers: Vec<(String, OwnedCf)>,
    sidebar: Vec<CursorControlTarget>,
    tabs: Vec<CursorControlTarget>,
    selected_tabs: usize,
    selected_session: Option<String>,
    show_sidebar: Vec<OwnedCf>,
    has_web_area: bool,
    has_conversation_controls: bool,
}

impl CursorWindowScan {
    fn target_tab_is_selected(&self) -> bool {
        self.tabs.len() == 1 && self.selected_tabs == 1
    }

    fn visible_session(self) -> Option<String> {
        if self.selected_tabs != 1 { return None; }
        self.selected_session
    }
}

// Only the chat tab carries a session identity. The pane number is local to this window.
fn chat_tab_session(identifier: &str) -> Option<String> {
    let (pane, id) = identifier.strip_prefix("tab-chat-title-pane-")?.split_once('-')?;
    if pane.is_empty() || !pane.bytes().all(|b| b.is_ascii_digit()) { return None; }
    validated_thread_id(Some(id)).ok()
}

fn tab_session(budget: &SearchBudget, node: &OwnedCf, names: &AxNames) -> Option<String> {
    budget.read(node, &names.dom_identifier)
        .and_then(|value| cf_string(value.raw(), 128))
        .and_then(|identifier| chat_tab_session(&identifier))
}

pub(in crate::jump) fn visible_grok_conversation() -> Option<String> {
    let pid = frontmost_app_pid(CURSOR_BUNDLE_ID)?;
    // SAFETY: a null dictionary checks existing access without prompting.
    if unsafe { AXIsProcessTrustedWithOptions(ptr::null()) } == 0
        || !crate::runtime_config::load_runtime_config().grok_build_conversation_metadata_access_enabled {
        return None;
    }
    // SAFETY: the OS identified this process as the foreground Grok application.
    let app = OwnedCf::from_owned(unsafe { AXUIElementCreateApplication(pid) })?;
    let names = AxNames::new()?;
    let value = OwnedCf::string(c"AXValue")?;
    let mut budget = SearchBudget {
        deadline: Instant::now() + Duration::from_millis(400), remaining: CURSOR_WINDOW_SCAN_LIMIT,
    };
    let window = focused_window(budget.deadline, &app, &names)?;
    let session = scan_cursor_window(&window, &names, &value, &mut budget, None)?.visible_session()?;
    let current = focused_window(budget.deadline, &app, &names)?;
    (same_element(&window, &current) && frontmost_app_pid(CURSOR_BUNDLE_ID) == Some(pid)).then_some(session)
}

#[derive(Clone)]
enum GrokRowContext {
    TargetRow { serial: usize },
    OtherRow,
    More { serial: usize, repo_path: String },
}

#[derive(Clone, Default)]
struct CursorTraversalCtx {
    in_sidebar: bool,
    list_ctx: Option<(usize, Option<String>)>,
    row_ctx: Option<GrokRowContext>,
}

fn row_button_candidate(
    budget: &SearchBudget,
    node: &OwnedCf,
    names: &AxNames,
    expected_title: Option<&str>,
) -> RowButtonCandidate {
    let desc = ax_trimmed_text(budget, node, &names.description, 1024);
    let title = ax_trimmed_text(budget, node, &names.title, 1024);
    let matches_title = expected_title.is_some_and(|expected| desc.as_deref() == Some(expected));
    RowButtonCandidate {
        has_desc: desc.is_some(),
        has_title: title.is_some(),
        matches_title,
    }
}

fn scan_cursor_window(
    window: &OwnedCf,
    names: &AxNames,
    value_name: &OwnedCf,
    budget: &mut SearchBudget,
    target: Option<CursorTarget<'_>>,
) -> Option<CursorWindowScan> {
    if target.is_some() && !ax_is_cursor_agents_window(budget, window, names) {
        return None;
    }

    let mut scan = CursorWindowScan::default();
    let mut row_groups: Vec<GrokRowGroup> = Vec::new();
    // Preorder traversal keeps each project section AXButton immediately before its AXList.
    let mut stack: Vec<(OwnedCf, u8, CursorTraversalCtx)> =
        vec![(window.retain(), 0u8, CursorTraversalCtx::default())];
    let mut visited = 0usize;
    let mut next_list_id = 0usize;
    let mut next_group_serial = 0usize;
    let mut last_section_title: Option<String> = None;

    while let Some((node, depth, ctx)) = stack.pop() {
        if budget.remaining == 0 || budget.time_left().is_zero() || visited >= CURSOR_WINDOW_SCAN_LIMIT {
            return None;
        }
        budget.remaining -= 1;
        visited += 1;
        let elem_role = role(budget, &node, names)?;
        let mut next_ctx = ctx.clone();

        match elem_role.as_str() {
            "AXTabPanel" | "AXStaticText" | "AXTextArea" | "AXTextField" | "AXImage" | "AXScrollBar" => continue,
            "AXGroup" => {
                let elem_subrole = subrole(budget, &node, names);
                if elem_subrole.as_deref() == Some("AXTabPanel") {
                    continue;
                }
                if let Some(target) = target {
                    let dom_id = dom_identifier(budget, &node, names);
                    if dom_id.as_deref() == Some("glass-sidebar")
                        || elem_subrole.as_deref() == Some("AXLandmarkNavigation")
                    {
                        next_ctx.in_sidebar = true;
                    }
                    if let Some(kind) = dom_id.as_deref().and_then(parse_grok_dom_id) {
                        match kind {
                            GrokDomKind::Row { repo_path, uuid } => {
                                scan.has_conversation_controls = true;
                                if let Some(ref repo) = repo_path {
                                    *scan.repo_row_counts.entry(repo.clone()).or_insert(0) += 1;
                                }
                                next_group_serial += 1;
                                next_ctx.row_ctx = if uuid == target.id {
                                    row_groups.push(GrokRowGroup {
                                        serial: next_group_serial,
                                        repo_path,
                                        direct_button: None,
                                        buttons: Vec::new(),
                                    });
                                    Some(GrokRowContext::TargetRow { serial: next_group_serial })
                                } else {
                                    Some(GrokRowContext::OtherRow)
                                };
                            }
                            GrokDomKind::More { repo_path } => {
                                scan.has_conversation_controls = true;
                                next_group_serial += 1;
                                next_ctx.row_ctx = Some(GrokRowContext::More {
                                    serial: next_group_serial,
                                    repo_path,
                                });
                            }
                            GrokDomKind::Empty { repo_path } => {
                                scan.has_conversation_controls = true;
                                scan.repo_empty_repos.insert(repo_path);
                            }
                            GrokDomKind::Head { .. } | GrokDomKind::List { .. } => {}
                        }
                    }
                }
            }
            "AXList" => {
                next_list_id += 1;
                next_ctx.list_ctx = Some((next_list_id, last_section_title.clone()));
            }
            "AXWebArea" => scan.has_web_area = true,
            "AXButton" => {
                let Some(target) = target else { continue; };
                let dom_id = dom_identifier(budget, &node, names);
                if let Some(ref row_ctx) = ctx.row_ctx {
                    scan.has_conversation_controls = true;
                    match row_ctx {
                        GrokRowContext::TargetRow { serial } => {
                            if let Some(group) = row_groups.iter_mut().find(|g| g.serial == *serial) {
                                let is_direct = matches!(
                                    dom_id.as_deref().and_then(parse_grok_dom_id),
                                    Some(GrokDomKind::Row { ref uuid, .. }) if uuid == target.id
                                );
                                if is_direct && group.direct_button.is_none() {
                                    group.direct_button = Some(node.retain());
                                } else {
                                    let candidate = row_button_candidate(budget, &node, names, target.title);
                                    group.buttons.push((node.retain(), candidate));
                                }
                            }
                        }
                        GrokRowContext::OtherRow => {}
                        GrokRowContext::More { serial, repo_path } => {
                            if !scan.repo_more_buttons.iter().any(|existing| existing.serial == *serial) {
                                scan.repo_more_buttons.push(GrokRepoMore {
                                    serial: *serial,
                                    repo_path: repo_path.clone(),
                                    element: node.retain(),
                                });
                            }
                        }
                    }
                    continue;
                }
                if let Some(kind) = dom_id.as_deref().and_then(parse_grok_dom_id) {
                    scan.has_conversation_controls = true;
                    match kind {
                        GrokDomKind::Head { repo_path } => {
                            if let Some(section) = ax_trimmed_text(budget, &node, &names.title, 256) {
                                last_section_title = Some(section);
                            }
                            let expanded = expanded_state(budget, &node, names).unwrap_or(false);
                            scan.repo_headers.push(GrokRepoHeader {
                                repo_path,
                                expanded,
                                element: node.retain(),
                            });
                            continue;
                        }
                        GrokDomKind::More { repo_path } => {
                            next_group_serial += 1;
                            scan.repo_more_buttons.push(GrokRepoMore {
                                serial: next_group_serial,
                                repo_path,
                                element: node.retain(),
                            });
                            continue;
                        }
                        GrokDomKind::Row { repo_path, uuid } => {
                            if let Some(ref repo) = repo_path {
                                *scan.repo_row_counts.entry(repo.clone()).or_insert(0) += 1;
                            }
                            if uuid == target.id {
                                next_group_serial += 1;
                                row_groups.push(GrokRowGroup {
                                    serial: next_group_serial,
                                    repo_path,
                                    direct_button: Some(node.retain()),
                                    buttons: Vec::new(),
                                });
                            }
                            continue;
                        }
                        GrokDomKind::Empty { repo_path } => {
                            scan.repo_empty_repos.insert(repo_path);
                            continue;
                        }
                        GrokDomKind::List { .. } => {}
                    }
                }
                if !ctx.in_sidebar && ctx.list_ctx.is_none() && is_show_sidebar_button(budget, &node, names) {
                    scan.show_sidebar.push(node.retain());
                    continue;
                }
                if let Some((list_id, section_title)) = ctx.list_ctx {
                    scan.has_conversation_controls = true;
                    if target.title.is_some_and(|expected_title| {
                        ax_text_matches(budget, &node, &names.description, expected_title)
                    }) {
                        scan.sidebar.push(CursorControlTarget {
                            element: node,
                            kind: CursorControlKind::SidebarListButton,
                            list_id: Some(list_id),
                            section_title,
                        });
                        continue;
                    }
                } else {
                    let title = ax_trimmed_text(budget, &node, &names.title, 256);
                    if let Some(ref section) = title {
                        last_section_title = Some(section.clone());
                    }
                    if ctx.in_sidebar
                        && expanded_state(budget, &node, names) == Some(false)
                        && dom_id.as_deref().unwrap_or("").is_empty()
                    {
                        if let Some(label) = title.or_else(|| ax_trimmed_text(budget, &node, &names.description, 256)) {
                            if is_outer_repos_section_label(&label) {
                                scan.has_conversation_controls = true;
                                scan.outer_repos_sections.push(node.retain());
                            } else if is_outer_pinned_section_label(&label) {
                                scan.has_conversation_controls = true;
                                scan.outer_pinned_sections.push(node.retain());
                            } else {
                                scan.legacy_collapsed_headers.push((label, node.retain()));
                            }
                        }
                    }
                }
            }
            "AXCheckBox" | "AXRadioButton" => {
                let elem_subrole = subrole(budget, &node, names);
                match (elem_role.as_str(), elem_subrole.as_deref()) {
                    ("AXCheckBox", Some("AXToggleButton")) => {
                        let Some(target) = target else { continue; };
                        scan.has_conversation_controls = true;
                        if matches!(ctx.row_ctx, Some(GrokRowContext::OtherRow)) {
                            continue;
                        }
                        if target.title.is_some_and(|expected_title| {
                            ax_text_matches(budget, &node, &names.title, expected_title)
                        }) {
                            let (list_id, section_title) = match ctx.list_ctx {
                                Some((id, title)) => (Some(id), title),
                                None => (None, None),
                            };
                            scan.sidebar.push(CursorControlTarget {
                                element: node,
                                kind: CursorControlKind::SidebarToggle,
                                list_id,
                                section_title,
                            });
                        }
                    }
                    ("AXRadioButton", Some("AXTabButton")) => {
                        scan.has_conversation_controls = true;
                        let selected = budget.read(&node, value_name).is_some_and(|value| ax_value_is_one(&value));
                        if target.is_none() && !selected { continue; }
                        let session = tab_session(budget, &node, names);
                        if let Some(target) = target {
                            let matched = match session.as_deref() {
                                Some(actual) => actual == target.id,
                                None => target.title.is_some_and(|title| {
                                    ax_text_matches(budget, &node, &names.description, title)
                                }),
                            };
                            if !matched { continue; }
                            let kind = if session.is_some() {
                                CursorControlKind::IdentifiedTab
                            } else {
                                CursorControlKind::TabButton
                            };
                            scan.tabs.push(CursorControlTarget {
                                element: node,
                                kind,
                                list_id: None,
                                section_title: None,
                            });
                        }
                        if selected {
                            scan.selected_tabs += 1;
                            scan.selected_session = session;
                        }
                    }
                    _ => {}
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
        stack.extend(children.into_iter().rev().map(|child| (child, depth + 1, next_ctx.clone())));
    }

    for mut group in row_groups {
        if let Some(direct) = group.direct_button {
            scan.uuid_rows.push(GrokUuidRow { repo_path: group.repo_path, element: direct });
            continue;
        }
        let candidates: Vec<_> = group.buttons.iter().map(|(_, c)| *c).collect();
        if let Some(idx) = select_primary_row_button(&candidates) {
            let (element, _) = group.buttons.swap_remove(idx);
            scan.uuid_rows.push(GrokUuidRow { repo_path: group.repo_path, element });
        } else if !group.buttons.is_empty() {
            scan.ambiguous_uuid_row = true;
        }
    }

    (!budget.time_left().is_zero()).then_some(scan)
}

fn cursor_press_control(
    budget: &SearchBudget,
    app: &OwnedCf,
    window: &OwnedCf,
    target: &OwnedCf,
    names: &AxNames,
    pid: i32,
    validate: impl FnOnce() -> bool,
) -> bool {
    navigation::press_for_bundle(CURSOR_BUNDLE_ID, budget, app, window, target, names, pid, || {
        ax_is_cursor_agents_window(budget, window, names) && validate()
    })
}

fn find_ancestor_dom(
    budget: &SearchBudget,
    element: &OwnedCf,
    names: &AxNames,
    max_hops: usize,
    predicate: impl Fn(&GrokDomKind) -> bool,
) -> Option<(OwnedCf, usize)> {
    let mut current = element.retain();
    for hop in 0..=max_hops {
        if let Some(kind) = dom_identifier(budget, &current, names).as_deref().and_then(parse_grok_dom_id) {
            if predicate(&kind) {
                return Some((current, hop));
            }
        }
        if hop == max_hops {
            break;
        }
        let parent = ax_parent(budget, &current, names)?;
        current = parent;
    }
    None
}

fn collect_row_buttons(
    budget: &SearchBudget,
    root: &OwnedCf,
    names: &AxNames,
    expected_title: Option<&str>,
) -> Option<Vec<(OwnedCf, RowButtonCandidate)>> {
    let mut buttons = Vec::new();
    let mut stack = vec![(root.retain(), 0u8)];
    let mut visited = 0usize;
    while let Some((node, depth)) = stack.pop() {
        if budget.time_left().is_zero() || visited >= CURSOR_ROW_VALIDATE_SCAN_LIMIT {
            return None;
        }
        visited += 1;
        let elem_role = role(budget, &node, names)?;
        if elem_role == "AXButton" {
            let candidate = row_button_candidate(budget, &node, names, expected_title);
            buttons.push((node, candidate));
            continue;
        }
        if depth >= 8 {
            continue;
        }
        let (children, complete) = element_list(budget, &node, &names.children, 32);
        if !complete {
            return None;
        }
        stack.extend(children.into_iter().rev().map(|child| (child, depth + 1)));
    }
    Some(buttons)
}

fn validate_grok_row_button(
    budget: &SearchBudget,
    button: &OwnedCf,
    names: &AxNames,
    expected_id: &str,
    expected_repo: Option<&str>,
    expected_title: Option<&str>,
) -> bool {
    if role(budget, button, names).as_deref() != Some("AXButton") {
        return false;
    }
    let Some((row_root, hop)) = find_ancestor_dom(budget, button, names, 3, |kind| match kind {
        GrokDomKind::Row { repo_path, uuid } => {
            uuid == expected_id && expected_repo.is_none_or(|repo| repo_path.as_deref() == Some(repo))
        }
        _ => false,
    }) else {
        return false;
    };
    if hop == 0 {
        return true;
    }
    let Some(buttons) = collect_row_buttons(budget, &row_root, names, expected_title) else {
        return false;
    };
    let candidates: Vec<_> = buttons.iter().map(|(_, c)| *c).collect();
    select_primary_row_button(&candidates)
        .is_some_and(|idx| same_element(&buttons[idx].0, button))
}

fn validate_grok_more_button(
    budget: &SearchBudget,
    button: &OwnedCf,
    names: &AxNames,
    expected_repo: &str,
) -> bool {
    role(budget, button, names).as_deref() == Some("AXButton")
        && find_ancestor_dom(budget, button, names, 2, |kind| {
            matches!(kind, GrokDomKind::More { repo_path } if repo_path == expected_repo)
        }).is_some()
}

fn verify_no_conflicting_row_ancestor(
    budget: &SearchBudget,
    element: &OwnedCf,
    names: &AxNames,
    expected_id: &str,
) -> bool {
    let mut current = element.retain();
    for hop in 0..=3 {
        match budget.read_status(&current, &names.dom_identifier) {
            AxRead::Error => return false,
            AxRead::Absent => {}
            AxRead::Value(value) => {
                if let Some(dom) = cf_string(value.raw(), 2048) {
                    if matches!(parse_grok_dom_id(&dom), Some(GrokDomKind::Row { uuid, .. }) if uuid != expected_id) {
                        return false;
                    }
                }
            }
        }
        if hop == 3 {
            return true;
        }
        match budget.read_status(&current, &names.parent) {
            AxRead::Error => return false,
            AxRead::Absent => return true,
            AxRead::Value(parent) => {
                // SAFETY: parent is a retained CF object; verify AXUIElement type.
                if unsafe { CFGetTypeID(parent.raw()) != AXUIElementGetTypeID() } {
                    return false;
                }
                current = parent;
            }
        }
    }
    true
}

fn verify_toolbar_show_sidebar_button(
    budget: &SearchBudget,
    element: &OwnedCf,
    names: &AxNames,
) -> bool {
    if role(budget, element, names).as_deref() != Some("AXButton")
        || !is_show_sidebar_button(budget, element, names)
    {
        return false;
    }
    let mut current = element.retain();
    for hop in 0..=6 {
        match budget.read_status(&current, &names.role) {
            AxRead::Error => return false,
            AxRead::Value(value) if cf_string(value.raw(), 64).as_deref() == Some("AXList") => return false,
            _ => {}
        }
        match budget.read_status(&current, &names.subrole) {
            AxRead::Error => return false,
            AxRead::Value(value) if cf_string(value.raw(), 64).as_deref() == Some("AXLandmarkNavigation") => return false,
            _ => {}
        }
        match budget.read_status(&current, &names.dom_identifier) {
            AxRead::Error => return false,
            AxRead::Absent => {}
            AxRead::Value(value) => {
                if let Some(dom) = cf_string(value.raw(), 2048) {
                    if dom == "glass-sidebar" || parse_grok_dom_id(&dom).is_some() {
                        return false;
                    }
                }
            }
        }
        if hop == 6 {
            return true;
        }
        match budget.read_status(&current, &names.parent) {
            AxRead::Error => return false,
            AxRead::Absent => return true,
            AxRead::Value(parent) => {
                // SAFETY: parent is a retained CF object; verify AXUIElement type.
                if unsafe { CFGetTypeID(parent.raw()) != AXUIElementGetTypeID() } {
                    return false;
                }
                current = parent;
            }
        }
    }
    true
}

fn wait_for_selected_cursor_tab(
    app: &OwnedCf,
    window: &OwnedCf,
    names: &AxNames,
    value_name: &OwnedCf,
    budget: &mut SearchBudget,
    pid: i32,
    target: CursorTarget<'_>,
) -> bool {
    let mut verification = SearchBudget {
        deadline: budget.deadline.min(Instant::now() + CURSOR_TAB_VERIFY_TIMEOUT),
        remaining: budget.remaining,
    };
    let selected = navigation::wait_until_settled(
        &SearchBudget { deadline: verification.deadline, remaining: verification.remaining },
        CURSOR_TAB_VERIFY_TIMEOUT,
        Duration::from_millis(35),
        || {
            if frontmost_app_pid(CURSOR_BUNDLE_ID) != Some(pid) || verification.remaining == 0 {
                return false;
            }
            scan_cursor_window(window, names, value_name, &mut verification, Some(target))
                .is_some_and(|scan| scan.target_tab_is_selected())
                && window_is_focused(app, window, names, verification.deadline)
                && frontmost_app_pid(CURSOR_BUNDLE_ID) == Some(pid)
        },
    );
    budget.remaining = verification.remaining;
    selected
}

fn wait_for_cursor_window_change(
    window: &OwnedCf,
    names: &AxNames,
    value_name: &OwnedCf,
    budget: &mut SearchBudget,
    pid: i32,
    target: CursorTarget<'_>,
    mut predicate: impl FnMut(&CursorWindowScan) -> bool,
) {
    let settle_budget = SearchBudget {
        deadline: budget.deadline.min(Instant::now() + CURSOR_EXPAND_SETTLE_TIMEOUT),
        remaining: budget.remaining,
    };
    let mut verification = SearchBudget {
        deadline: settle_budget.deadline,
        remaining: budget.remaining,
    };
    let _ = navigation::wait_until_settled(
        &settle_budget,
        CURSOR_EXPAND_SETTLE_TIMEOUT,
        Duration::from_millis(45),
        || {
            if frontmost_app_pid(CURSOR_BUNDLE_ID) != Some(pid) || verification.remaining == 0 {
                return true;
            }
            scan_cursor_window(window, names, value_name, &mut verification, Some(target))
                .is_some_and(|scan| !scan.uuid_rows.is_empty() || !scan.tabs.is_empty() || predicate(&scan))
        },
    );
    budget.remaining = verification.remaining;
}

pub(in crate::jump) fn press_cursor_conversation(
    expected_title: Option<&str>,
    workspace_name: Option<&str>,
    id: &str,
) -> bool {
    let conversation = CursorTarget { id, title: expected_title };
    let workspace_label = cursor_workspace_label(workspace_name);
    // SAFETY: a null dictionary performs a non-prompting permission check.
    if unsafe { AXIsProcessTrustedWithOptions(ptr::null()) } == 0 {
        return false;
    }
    let Some(pid) = navigation::wait_for_frontmost_pid(CURSOR_BUNDLE_ID, CURSOR_FRONTMOST_SETTLE_TIMEOUT) else {
        return false;
    };
    let mut budget = SearchBudget { deadline: Instant::now() + SEARCH_TIMEOUT, remaining: MAX_VISITED };
    // SAFETY: positive PID belongs to the foreground Cursor app.
    let Some(app) = OwnedCf::from_owned(unsafe { AXUIElementCreateApplication(pid) }) else { return false; };
    let (Some(names), Some(manual), Some(value_name)) = (
        AxNames::new(),
        OwnedCf::string(c"AXManualAccessibility"),
        OwnedCf::string(c"AXValue"),
    ) else {
        return false;
    };
    if !budget.timeout_for(&app) { return false; }
    // SAFETY: app and manual are live AX references.
    let _ = unsafe { AXUIElementSetAttributeValue(app.raw(), manual.raw(), kCFBooleanTrue) };

    let mut hydration_retries = 0usize;
    let mut transient_scan_retries = 0usize;
    let mut sidebar_opened = false;
    let mut expanded_repos_section = false;
    let mut expanded_pinned_section = false;
    let mut expanded_legacy_header = false;
    let mut expanded_headers: HashSet<String> = HashSet::new();
    let mut expanded_worktrees = 0usize;
    let mut expanded_recently = false;
    let mut more_clicks: HashMap<String, usize> = HashMap::new();
    let mut exhausted_more: HashSet<String> = HashSet::new();
    let mut last_more_row_count: HashMap<String, usize> = HashMap::new();
    let mut attempts = 0usize;
    let mut attempted_window: Option<OwnedCf> = None;

    while frontmost_app_pid(CURSOR_BUNDLE_ID) == Some(pid)
        && !budget.time_left().is_zero()
        && budget.remaining > 0
    {
        let (windows, complete) = element_list(&budget, &app, &names.windows, CURSOR_WINDOW_LIST_LIMIT);
        if !complete {
            if transient_scan_retries >= 6 || !budget.pause(Duration::from_millis(80)) {
                return false;
            }
            transient_scan_retries += 1;
            continue;
        }
        let agents_windows: Vec<_> = windows.into_iter()
            .filter(|window| ax_is_cursor_agents_window(&budget, window, &names))
            .collect();
        if agents_windows.len() > CURSOR_MAX_AGENTS_WINDOWS { return false; }
        let mut scans = Vec::with_capacity(agents_windows.len());
        let mut incomplete_scan = false;
        for window in agents_windows {
            let Some(scan) = scan_cursor_window(&window, &names, &value_name, &mut budget, Some(conversation)) else {
                incomplete_scan = true;
                break;
            };
            scans.push((window, scan));
        }
        if incomplete_scan {
            if transient_scan_retries >= 6 || !budget.pause(Duration::from_millis(80)) {
                return false;
            }
            transient_scan_retries += 1;
            continue;
        }
        transient_scan_retries = 0;

        // Priority 1: Verified open chat tab matching exact conversation UUID.
        let mut identified_tabs = scans.iter().flat_map(|(window, scan)| {
            scan.tabs.iter()
                .filter(|target| target.kind == CursorControlKind::IdentifiedTab)
                .map(move |target| (window, scan, target))
        });
        let exact_tab = identified_tabs.next();
        if identified_tabs.next().is_some() { return false; }

        if let Some((window, scan, target)) = exact_tab {
            if attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                || !ensure_window_focused(&app, window, &names, &budget, CURSOR_BUNDLE_ID, pid)
            {
                return false;
            }
            if scan.target_tab_is_selected()
                && wait_for_selected_cursor_tab(&app, window, &names, &value_name, &mut budget, pid, conversation)
            {
                return true;
            }
            if !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, &target.element, &names, pid, true) {
                return false;
            }
            attempts += 1;
            attempted_window = Some(window.retain());
            if cursor_press_control(&budget, &app, window, &target.element, &names, pid, || {
                role(&budget, &target.element, &names).as_deref() == Some("AXRadioButton")
                    && subrole(&budget, &target.element, &names).as_deref() == Some("AXTabButton")
                    && tab_session(&budget, &target.element, &names).as_deref() == Some(id)
            }) && wait_for_selected_cursor_tab(&app, window, &names, &value_name, &mut budget, pid, conversation) {
                return true;
            }
            if attempts == CURSOR_MAX_PRESS_ATTEMPTS || !budget.pause(Duration::from_millis(35)) {
                return false;
            }
            continue;
        }

        // Priority 2: Exact sidebar conversation row matched by /row/<uuid>.
        if scans.iter().any(|(_, scan)| scan.ambiguous_uuid_row) {
            return false;
        }
        let uuid_row_candidates: Vec<_> = scans.iter().enumerate().flat_map(|(win_idx, (window, scan))| {
            scan.uuid_rows.iter().map(move |row| (win_idx, window, row))
        }).collect();
        if !uuid_row_candidates.is_empty() {
            let Some(idx) = select_grok_uuid_row(
                &uuid_row_candidates,
                workspace_name,
                |(win_idx, _, _)| *win_idx,
                |(_, _, row)| row.repo_path.as_deref(),
            ) else {
                return false;
            };
            let (_, window, row) = uuid_row_candidates[idx];
            if attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                || !ensure_window_focused(&app, window, &names, &budget, CURSOR_BUNDLE_ID, pid)
                || !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, &row.element, &names, pid, true)
            {
                return false;
            }
            attempts += 1;
            attempted_window = Some(window.retain());
            if cursor_press_control(&budget, &app, window, &row.element, &names, pid, || {
                validate_grok_row_button(&budget, &row.element, &names, id, row.repo_path.as_deref(), expected_title)
            }) && wait_for_selected_cursor_tab(&app, window, &names, &value_name, &mut budget, pid, conversation) {
                return true;
            }
            if attempts == CURSOR_MAX_PRESS_ATTEMPTS || !budget.pause(Duration::from_millis(35)) {
                return false;
            }
            continue;
        }

        if attempts > 0 { return false; }

        // Step 3: Reveal hidden sidebar if collapsed.
        if !sidebar_opened {
            let mut toggles = scans.iter().flat_map(|(window, scan)| {
                scan.show_sidebar.iter().map(move |button| (window, button))
            });
            if let Some((window, button)) = toggles.next() {
                if toggles.next().is_some()
                    || attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                    || !cursor_press_control(&budget, &app, window, button, &names, pid, || {
                        verify_toolbar_show_sidebar_button(&budget, button, &names)
                    })
                {
                    return false;
                }
                sidebar_opened = true;
                expanded_recently = true;
                attempted_window = Some(window.retain());
                hydration_retries = 0;
                wait_for_cursor_window_change(window, &names, &value_name, &mut budget, pid, conversation, |scan| {
                    scan.show_sidebar.is_empty() && (!scan.repo_headers.is_empty() || scan.has_conversation_controls)
                });
                continue;
            }
        }

        // Step 4: Expand collapsed outer Repositories/Projects section if no matching repo header is visible yet.
        let ranked_headers: Vec<_> = scans.iter().flat_map(|(window, scan)| {
            scan.repo_headers.iter().filter_map(move |header| {
                let rank = grok_repo_match_rank(&header.repo_path, workspace_name);
                (rank > REPO_MATCH_NONE).then_some((rank, window, header))
            })
        }).collect();
        if !expanded_repos_section && ranked_headers.is_empty() {
            let mut outer_repos = scans.iter().flat_map(|(window, scan)| {
                scan.outer_repos_sections.iter().map(move |button| (window, button))
            });
            if let Some((window, button)) = outer_repos.next() {
                if outer_repos.next().is_some()
                    || attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                    || !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, button, &names, pid, true)
                    || !cursor_press_control(&budget, &app, window, button, &names, pid, || {
                        role(&budget, button, &names).as_deref() == Some("AXButton")
                            && expanded_state(&budget, button, &names) == Some(false)
                            && dom_identifier(&budget, button, &names).as_deref().unwrap_or("").is_empty()
                            && ax_trimmed_text(&budget, button, &names.title, 256)
                                .or_else(|| ax_trimmed_text(&budget, button, &names.description, 256))
                                .is_some_and(|label| is_outer_repos_section_label(&label))
                    })
                {
                    return false;
                }
                expanded_repos_section = true;
                expanded_recently = true;
                attempted_window = Some(window.retain());
                hydration_retries = 0;
                wait_for_cursor_window_change(window, &names, &value_name, &mut budget, pid, conversation, |scan| {
                    scan.outer_repos_sections.is_empty()
                        || scan.repo_headers.iter().any(|h| grok_repo_match_rank(&h.repo_path, workspace_name) > REPO_MATCH_NONE)
                });
                continue;
            }
        }

        // Step 5a: Expand matching exact collapsed project folder header (/head).
        let collapsed_exact: Vec<_> = ranked_headers.iter()
            .copied()
            .filter(|(rank, _, header)| {
                *rank == REPO_MATCH_EXACT && !header.expanded && !expanded_headers.contains(&header.repo_path)
            })
            .collect();
        if collapsed_exact.len() > 1 {
            return false;
        }
        if let Some((_, window, header)) = collapsed_exact.first().copied() {
            let expected_repo = header.repo_path.clone();
            if attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                || !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, &header.element, &names, pid, true)
                || !cursor_press_control(&budget, &app, window, &header.element, &names, pid, || {
                    role(&budget, &header.element, &names).as_deref() == Some("AXButton")
                        && expanded_state(&budget, &header.element, &names) == Some(false)
                        && matches!(
                            dom_identifier(&budget, &header.element, &names).as_deref().and_then(parse_grok_dom_id),
                            Some(GrokDomKind::Head { repo_path }) if repo_path == expected_repo
                        )
                })
            {
                return false;
            }
            expanded_headers.insert(expected_repo.clone());
            expanded_recently = true;
            attempted_window = Some(window.retain());
            hydration_retries = 0;
            wait_for_cursor_window_change(window, &names, &value_name, &mut budget, pid, conversation, |scan| {
                scan.repo_headers.iter().any(|h| h.repo_path == expected_repo && h.expanded)
                    && (scan.repo_row_counts.get(&expected_repo).copied().unwrap_or(0) > 0
                        || scan.repo_more_buttons.iter().any(|m| m.repo_path == expected_repo)
                        || scan.repo_empty_repos.contains(&expected_repo))
            });
            continue;
        }

        // Step 5b: Legacy collapsed folder fallback ONLY when no /head DOM IDs exist in any window.
        if !expanded_legacy_header && ranked_headers.is_empty() {
            let any_repo_headers = scans.iter().any(|(_, scan)| !scan.repo_headers.is_empty());
            if !any_repo_headers {
                if let Some(expected_label) = workspace_label {
                    let legacy_matches: Vec<_> = scans.iter().flat_map(|(window, scan)| {
                        scan.legacy_collapsed_headers.iter()
                            .filter(|(label, _)| label.eq_ignore_ascii_case(expected_label))
                            .map(move |(label, button)| (window, label, button))
                    }).collect();
                    if legacy_matches.len() > 1 {
                        return false;
                    }
                    if let Some((window, label, button)) = legacy_matches.first().copied() {
                        if attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                            || !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, button, &names, pid, true)
                            || !cursor_press_control(&budget, &app, window, button, &names, pid, || {
                                role(&budget, button, &names).as_deref() == Some("AXButton")
                                    && expanded_state(&budget, button, &names) == Some(false)
                                    && ax_trimmed_text(&budget, button, &names.title, 256)
                                        .or_else(|| ax_trimmed_text(&budget, button, &names.description, 256))
                                        .is_some_and(|actual| actual == *label)
                            })
                        {
                            return false;
                        }
                        expanded_legacy_header = true;
                        expanded_recently = true;
                        attempted_window = Some(window.retain());
                        hydration_retries = 0;
                        wait_for_cursor_window_change(window, &names, &value_name, &mut budget, pid, conversation, |scan| {
                            !scan.legacy_collapsed_headers.iter().any(|(other, _)| other == label)
                        });
                        continue;
                    }
                }
            }
        }

        // Step 6: Expand project pagination (/more) for matching exact or worktree repos while row count grows.
        let mut expanded_more_now = false;
        for target_rank in [REPO_MATCH_EXACT, REPO_MATCH_WORKTREE] {
            let matching_more: Vec<_> = scans.iter().flat_map(|(window, scan)| {
                scan.repo_more_buttons.iter()
                    .filter(|more| {
                        grok_repo_match_rank(&more.repo_path, workspace_name) == target_rank
                            && !exhausted_more.contains(&more.repo_path)
                            && more_clicks.get(&more.repo_path).copied().unwrap_or(0) < CURSOR_MAX_MORE_CLICKS
                    })
                    .map(move |more| (window, scan, more))
            }).collect();
            if target_rank == REPO_MATCH_EXACT && matching_more.len() > 1 {
                return false;
            }
            if let Some((window, scan, more)) = matching_more.first().copied() {
                let current_count = scan.repo_row_counts.get(&more.repo_path).copied().unwrap_or(0);
                if last_more_row_count.get(&more.repo_path).is_some_and(|prev| current_count <= *prev) {
                    exhausted_more.insert(more.repo_path.clone());
                    continue;
                }
                let expected_repo = more.repo_path.clone();
                if attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                    || !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, &more.element, &names, pid, true)
                    || !cursor_press_control(&budget, &app, window, &more.element, &names, pid, || {
                        validate_grok_more_button(&budget, &more.element, &names, &expected_repo)
                    })
                {
                    return false;
                }
                *more_clicks.entry(expected_repo.clone()).or_insert(0) += 1;
                last_more_row_count.insert(expected_repo.clone(), current_count);
                expanded_recently = true;
                attempted_window = Some(window.retain());
                hydration_retries = 0;
                wait_for_cursor_window_change(window, &names, &value_name, &mut budget, pid, conversation, |next| {
                    next.repo_row_counts.get(&expected_repo).copied().unwrap_or(0) > current_count
                        || !next.repo_more_buttons.iter().any(|item| item.repo_path == expected_repo)
                });
                expanded_more_now = true;
                break;
            }
        }
        if expanded_more_now {
            continue;
        }

        // Step 6b: Expand verified linked Git worktree folders whose main repo matches target workspace.
        if expanded_worktrees < CURSOR_MAX_WORKTREE_EXPANDS {
            let collapsed_worktrees: Vec<_> = ranked_headers.iter()
                .copied()
                .filter(|(rank, _, header)| {
                    *rank == REPO_MATCH_WORKTREE && !header.expanded && !expanded_headers.contains(&header.repo_path)
                })
                .collect();
            if let Some((_, window, header)) = collapsed_worktrees.first().copied() {
                let expected_repo = header.repo_path.clone();
                if attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                    || !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, &header.element, &names, pid, true)
                    || !cursor_press_control(&budget, &app, window, &header.element, &names, pid, || {
                        role(&budget, &header.element, &names).as_deref() == Some("AXButton")
                            && expanded_state(&budget, &header.element, &names) == Some(false)
                            && matches!(
                                dom_identifier(&budget, &header.element, &names).as_deref().and_then(parse_grok_dom_id),
                                Some(GrokDomKind::Head { repo_path }) if repo_path == expected_repo
                            )
                    })
                {
                    return false;
                }
                expanded_headers.insert(expected_repo.clone());
                expanded_worktrees += 1;
                expanded_recently = true;
                attempted_window = Some(window.retain());
                hydration_retries = 0;
                wait_for_cursor_window_change(window, &names, &value_name, &mut budget, pid, conversation, |scan| {
                    scan.repo_headers.iter().any(|h| h.repo_path == expected_repo && h.expanded)
                        && (scan.repo_row_counts.get(&expected_repo).copied().unwrap_or(0) > 0
                            || scan.repo_more_buttons.iter().any(|m| m.repo_path == expected_repo)
                            || scan.repo_empty_repos.contains(&expected_repo))
                });
                continue;
            }
        }

        // Step 7: Expand collapsed outer Pinned section once if still not found.
        if !expanded_pinned_section {
            let mut outer_pinned = scans.iter().flat_map(|(window, scan)| {
                scan.outer_pinned_sections.iter().map(move |button| (window, button))
            });
            if let Some((window, button)) = outer_pinned.next() {
                if outer_pinned.next().is_some()
                    || attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                    || !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, button, &names, pid, true)
                    || !cursor_press_control(&budget, &app, window, button, &names, pid, || {
                        role(&budget, button, &names).as_deref() == Some("AXButton")
                            && expanded_state(&budget, button, &names) == Some(false)
                            && dom_identifier(&budget, button, &names).as_deref().unwrap_or("").is_empty()
                            && ax_trimmed_text(&budget, button, &names.title, 256)
                                .or_else(|| ax_trimmed_text(&budget, button, &names.description, 256))
                                .is_some_and(|label| is_outer_pinned_section_label(&label))
                    })
                {
                    return false;
                }
                expanded_pinned_section = true;
                expanded_recently = true;
                attempted_window = Some(window.retain());
                hydration_retries = 0;
                wait_for_cursor_window_change(window, &names, &value_name, &mut budget, pid, conversation, |scan| {
                    scan.outer_pinned_sections.is_empty()
                });
                continue;
            }
        }

        // Step 8: Legacy title-based fallback for builds/controls lacking /row/<uuid> or tab DOM IDs.
        if let Some(expected_title) = expected_title {
            let sidebar_candidates: Vec<_> = scans.iter().enumerate().flat_map(|(win_idx, (window, scan))| {
                scan.sidebar.iter().map(move |target| (win_idx, window, scan, target))
            }).collect();
            let mut fallback_tabs = scans.iter().flat_map(|(window, scan)| {
                scan.tabs.iter()
                    .filter(|target| target.kind == CursorControlKind::TabButton)
                    .map(move |target| (window, scan, target))
            });
            let sidebar_target = if sidebar_candidates.is_empty() {
                None
            } else {
                let Some(idx) = select_unique_sidebar_index(
                    &sidebar_candidates,
                    workspace_label,
                    |(_, _, _, target)| target.list_id,
                    |(_, _, _, target)| target.section_title.as_deref(),
                    |(win_idx, _, _, _)| *win_idx,
                    |(_, _, _, target)| target.kind == CursorControlKind::SidebarListButton,
                ) else {
                    return false;
                };
                let (_, window, scan, target) = sidebar_candidates[idx];
                Some((window, scan, target))
            };
            let tab_target = fallback_tabs.next();
            if sidebar_target.is_none() && fallback_tabs.next().is_some() {
                return false;
            }
            if let Some((window, scan, target)) = sidebar_target.or(tab_target) {
                if attempted_window.as_ref().is_some_and(|prior| !same_element(prior, window))
                    || !ensure_window_focused(&app, window, &names, &budget, CURSOR_BUNDLE_ID, pid)
                {
                    return false;
                }
                if scan.target_tab_is_selected()
                    && wait_for_selected_cursor_tab(&app, window, &names, &value_name, &mut budget, pid, conversation)
                {
                    return true;
                }
                if !navigation::scroll_into_view_for_bundle(CURSOR_BUNDLE_ID, &budget, &target.element, &names, pid, true) {
                    return false;
                }
                let (target_role, target_subrole, title_attr) = match target.kind {
                    CursorControlKind::SidebarToggle => ("AXCheckBox", Some("AXToggleButton"), &names.title),
                    CursorControlKind::SidebarListButton => ("AXButton", None, &names.description),
                    CursorControlKind::TabButton | CursorControlKind::IdentifiedTab =>
                        ("AXRadioButton", Some("AXTabButton"), &names.description),
                };
                attempts += 1;
                attempted_window = Some(window.retain());
                if cursor_press_control(&budget, &app, window, &target.element, &names, pid, || {
                    role(&budget, &target.element, &names).as_deref() == Some(target_role)
                        && target_subrole.is_none_or(|expected| subrole(&budget, &target.element, &names).as_deref() == Some(expected))
                        && verify_no_conflicting_row_ancestor(&budget, &target.element, &names, id)
                        && match target.kind {
                            CursorControlKind::TabButton => tab_session(&budget, &target.element, &names)
                                .map_or_else(|| ax_text_matches(&budget, &target.element, title_attr, expected_title), |actual| actual == id),
                            _ => ax_text_matches(&budget, &target.element, title_attr, expected_title),
                        }
                }) && wait_for_selected_cursor_tab(&app, window, &names, &value_name, &mut budget, pid, conversation) {
                    return true;
                }
                if attempts == CURSOR_MAX_PRESS_ATTEMPTS || !budget.pause(Duration::from_millis(35)) {
                    return false;
                }
                continue;
            }
        }

        // Step 9: Electron can expose AXWebArea or update AXExpanded before React mounts child rows.
        let has_web_area = scans.iter().any(|(_, scan)| scan.has_web_area);
        let has_controls = scans.iter().any(|(_, scan)| scan.has_conversation_controls);
        if has_web_area {
            if hydration_retries >= 6 || (has_controls && (!expanded_recently || hydration_retries >= 2)) {
                return false;
            }
            hydration_retries += 1;
        }
        if !budget.pause(Duration::from_millis(80)) { return false; }
    }
    false
}

#[test]
fn only_a_unique_selected_chat_tab_proves_the_conversation() {
    let id = "aaaa0006-0000-4000-8000-000000000006";
    let identifier = format!("tab-chat-title-pane-12-{id}");
    assert_eq!(chat_tab_session(&identifier).as_deref(), Some(id));
    for other in [
        format!("tabpanel-chat-title-pane-12-{id}"), format!("tab-file-title-pane-12-{id}"),
        format!("tab-chat-title-pane--{id}"), format!("tab-chat-title-pane-x-{id}"),
        format!("{identifier}-extra"), id.to_string(),
    ] {
        assert_eq!(chat_tab_session(&other), None);
    }
    for selected_tabs in [0, 1, 2] {
        let scan = CursorWindowScan {
            selected_tabs, selected_session: chat_tab_session(&identifier), ..Default::default()
        };
        assert_eq!(scan.visible_session().as_deref(), (selected_tabs == 1).then_some(id));
    }
    assert_eq!(CursorWindowScan { selected_tabs: 1, ..Default::default() }.visible_session(), None);
}

#[test]
fn parses_grok_repo_and_row_dom_identifiers() {
    let id = "aaaa0006-0000-4000-8000-000000000006";
    assert_eq!(
        parse_grok_dom_id("_r_0_repository%3A%2FUsers%2Ffixture%2Fmy%20app/head"),
        Some(GrokDomKind::Head { repo_path: "/Users/fixture/my app".to_string() }),
    );
    assert_eq!(
        parse_grok_dom_id("_r_12_repository%3a%2fUsers%2ffixture%2f%e4%b8%ad%e6%96%87/head"),
        Some(GrokDomKind::Head { repo_path: "/Users/fixture/中文".to_string() }),
    );
    assert_eq!(
        parse_grok_dom_id("_r_1_repository%3A/head"),
        Some(GrokDomKind::Head { repo_path: String::new() }),
    );
    assert_eq!(
        parse_grok_dom_id("_r_0_repository%3A%2FUsers%2Ffixture%2Fapp/list"),
        Some(GrokDomKind::List { repo_path: "/Users/fixture/app".to_string() }),
    );
    assert_eq!(
        parse_grok_dom_id("_r_0_repository%3A%2FUsers%2Ffixture%2Fapp/more"),
        Some(GrokDomKind::More { repo_path: "/Users/fixture/app".to_string() }),
    );
    assert_eq!(
        parse_grok_dom_id("_r_0_repository%3A%2FUsers%2Ffixture%2Fapp/empty"),
        Some(GrokDomKind::Empty { repo_path: "/Users/fixture/app".to_string() }),
    );
    assert_eq!(
        parse_grok_dom_id(&format!("_r_0_repository%3A%2FUsers%2Ffixture%2Fapp/row/{id}")),
        Some(GrokDomKind::Row { repo_path: Some("/Users/fixture/app".to_string()), uuid: id.to_string() }),
    );
    assert_eq!(
        parse_grok_dom_id(&format!("_r_0_pinned/row/{id}")),
        Some(GrokDomKind::Row { repo_path: None, uuid: id.to_string() }),
    );
    for invalid in [
        "_r_0_repository%3A%2FUsers%2F%ZZ/head",
        "_r_0_repository%3A%2FUsers%2F%FF/head",
        "_r_0_repository%3A%2FUsers%2F%00/head",
        "_r_0_repository%3A%2FUsers%2Fapp/unknown",
        "_r_0_repository%3A%2FUsers%2Fapp/row/not-a-uuid",
        &format!("_r_0_repository%3A%2FUsers%2Fapp/row/{id}/extra"),
        "glass-sidebar",
    ] {
        assert_eq!(parse_grok_dom_id(invalid), None, "should reject {invalid}");
    }
}

#[test]
fn selects_primary_row_button_and_refuses_ambiguous_auxiliary_buttons() {
    let single = [RowButtonCandidate { has_desc: true, has_title: false, matches_title: false }];
    assert_eq!(select_primary_row_button(&single), Some(0));

    // Action icon (title set) + primary row button (desc set, title empty) picks primary unambiguously.
    let with_action = [
        RowButtonCandidate { has_desc: false, has_title: true, matches_title: false },
        RowButtonCandidate { has_desc: true, has_title: false, matches_title: false },
    ];
    assert_eq!(select_primary_row_button(&with_action), Some(1));

    // Exact title match wins even when another desc-only button exists.
    let with_title_match = [
        RowButtonCandidate { has_desc: true, has_title: false, matches_title: false },
        RowButtonCandidate { has_desc: true, has_title: false, matches_title: true },
    ];
    assert_eq!(select_primary_row_button(&with_title_match), Some(1));

    // Two desc-only buttons without a unique title match fail closed.
    let ambiguous = [
        RowButtonCandidate { has_desc: true, has_title: false, matches_title: false },
        RowButtonCandidate { has_desc: true, has_title: false, matches_title: false },
    ];
    assert_eq!(select_primary_row_button(&ambiguous), None);

    // Multiple auxiliary buttons with zero primary candidates fail closed without panicking.
    let zero_primary = [
        RowButtonCandidate { has_desc: false, has_title: true, matches_title: false },
        RowButtonCandidate { has_desc: false, has_title: true, matches_title: false },
    ];
    assert_eq!(select_primary_row_button(&zero_primary), None);
}

#[test]
fn matches_grok_repo_paths_strictly_including_verified_git_worktrees() {
    assert_eq!(grok_repo_match_rank("/Users/fixture/app", Some("/Users/fixture/app")), REPO_MATCH_EXACT);
    assert_eq!(grok_repo_match_rank("/Users/fixture/app/", Some("/Users/fixture/app")), REPO_MATCH_EXACT);
    assert_eq!(grok_repo_match_rank("/Users/fixture/app", Some("/Users/fixture/app/")), REPO_MATCH_EXACT);
    assert_eq!(grok_repo_match_rank("/Users/fixture/App", Some("/Users/fixture/app")), REPO_MATCH_NONE);
    assert_eq!(grok_repo_match_rank("", Some("/Users/fixture/app")), REPO_MATCH_NONE);
    assert_eq!(grok_repo_match_rank("", None), REPO_MATCH_EXACT);
    assert_eq!(grok_repo_match_rank("", Some("Grok Build")), REPO_MATCH_EXACT);
    assert_eq!(grok_repo_match_rank("/Users/fixture/app", None), REPO_MATCH_NONE);

    // Real two-way linked Git worktree resolves to REPO_MATCH_WORKTREE; one-way spoof fails closed.
    let base = std::env::temp_dir().join(format!("coding-lights-grok-wt-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    let main_repo = base.join("main_repo");
    let wt_dir = base.join("wt_branch");
    let spoof_dir = base.join("spoof_wt");
    let wt_gitdir = main_repo.join(".git").join("worktrees").join("wt_branch");
    fs::create_dir_all(&wt_gitdir).unwrap();
    fs::create_dir_all(&wt_dir).unwrap();
    fs::create_dir_all(&spoof_dir).unwrap();
    fs::write(wt_dir.join(".git"), format!("gitdir: {}\n", wt_gitdir.display())).unwrap();
    fs::write(wt_gitdir.join("commondir"), "../..\n").unwrap();
    fs::write(wt_gitdir.join("gitdir"), format!("{}\n", wt_dir.join(".git").display())).unwrap();
    fs::write(spoof_dir.join(".git"), format!("gitdir: {}\n", wt_gitdir.display())).unwrap();

    assert_eq!(
        grok_repo_match_rank(wt_dir.to_str().unwrap(), main_repo.to_str()),
        REPO_MATCH_WORKTREE,
    );
    assert_eq!(
        grok_repo_match_rank(spoof_dir.to_str().unwrap(), main_repo.to_str()),
        REPO_MATCH_NONE,
    );
    let _ = fs::remove_dir_all(&base);

    // Same-window duplicate (pinned + project list) prefers the target workspace row.
    let same_window = [
        (0usize, None),
        (0usize, Some("/Users/fixture/app")),
    ];
    assert_eq!(
        select_grok_uuid_row(&same_window, Some("/Users/fixture/app"), |x| x.0, |x| x.1),
        Some(1),
    );
    assert_eq!(
        select_grok_uuid_row(&same_window, None, |x| x.0, |x| x.1),
        Some(1),
    );
    // Cross-window duplicate fails closed.
    let cross_window = [
        (0usize, Some("/Users/fixture/app")),
        (1usize, Some("/Users/fixture/app")),
    ];
    assert_eq!(
        select_grok_uuid_row(&cross_window, Some("/Users/fixture/app"), |x| x.0, |x| x.1),
        None,
    );
}

#[test]
fn cursor_selected_tab_requires_one_exact_tab_and_ax_value_one() {
    fn number(value: f64) -> OwnedCf {
        // SAFETY: CFNumberCreate copies the f64 from the live pointer.
        OwnedCf::from_owned(unsafe {
            CFNumberCreate(ptr::null(), CF_NUMBER_DOUBLE_TYPE, (&value as *const f64).cast())
        }).unwrap()
    }
    fn tab() -> OwnedCf {
        OwnedCf::string(c"fixture tab").unwrap()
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

    let mut scan = CursorWindowScan {
        sidebar: vec![CursorControlTarget {
            element: tab(), kind: CursorControlKind::SidebarListButton, list_id: Some(1), section_title: Some("sample-tour".to_string()),
        }],
        ..Default::default()
    };
    assert!(!scan.target_tab_is_selected());
    scan.tabs.push(CursorControlTarget { element: tab(), kind: CursorControlKind::TabButton, list_id: None, section_title: None });
    assert!(!scan.target_tab_is_selected());
    scan.selected_tabs = 1;
    assert!(scan.target_tab_is_selected());
    scan.tabs.push(CursorControlTarget { element: tab(), kind: CursorControlKind::TabButton, list_id: None, section_title: None });
    assert!(!scan.target_tab_is_selected());

    // Unread conversation mirrored in both top mirror list and project list resolves unambiguously.
    let mirrored = [
        (0usize, Some(1usize), Some("已置顶"), true),
        (0usize, Some(2usize), Some("sample-tour"), true),
    ];
    assert_eq!(
        select_unique_sidebar_index(&mirrored, Some("sample-tour"), |x| x.1, |x| x.2, |x| x.0, |x| x.3),
        Some(1),
    );
    assert_eq!(
        select_unique_sidebar_index(&mirrored, None, |x| x.1, |x| x.2, |x| x.0, |x| x.3),
        Some(1),
    );
    // Conflicting workspace label fails closed rather than picking another project's conversation.
    assert_eq!(
        select_unique_sidebar_index(&mirrored, Some("other-project"), |x| x.1, |x| x.2, |x| x.0, |x| x.3),
        None,
    );
    // Two non-mirror project lists with identical titles fail closed without a matching workspace label.
    let two_projects = [
        (0usize, Some(1usize), Some("alpha-project"), true),
        (0usize, Some(2usize), Some("beta-project"), true),
    ];
    assert_eq!(
        select_unique_sidebar_index(&two_projects, None, |x| x.1, |x| x.2, |x| x.0, |x| x.3),
        None,
    );
    // Two identical titles inside the SAME AXList remain ambiguous and are refused.
    let same_list = [
        (0usize, Some(2usize), Some("sample-tour"), true),
        (0usize, Some(2usize), Some("sample-tour"), true),
    ];
    assert_eq!(
        select_unique_sidebar_index(&same_list, Some("sample-tour"), |x| x.1, |x| x.2, |x| x.0, |x| x.3),
        None,
    );
}
