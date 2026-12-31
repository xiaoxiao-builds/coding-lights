use super::*;

// Parent + sibling position in one DFS snapshot, never an AX title or screen coordinate.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Position { parent: usize, index: usize }

struct Header {
    section: usize,
    position: Position,
    heading: Option<Position>,
    heading_container: Option<Position>,
    is_section_heading: bool,
    labels: Vec<String>,
    expanded: bool,
    button: OwnedCf,
}

#[derive(Default)]
struct Scan {
    link: Option<OwnedCf>,
    link_web_area: Option<OwnedCf>,
    sidebar: Option<OwnedCf>,
    sidebar_web_area: Option<OwnedCf>,
    sidebar_ambiguous: bool,
    sidebar_toggle: Option<OwnedCf>,
    sidebar_toggle_ambiguous: bool,
    web_areas: Vec<OwnedCf>,
    headers: Vec<Header>,
    project_links: Vec<(Position, Option<Position>, String)>,
    section_links: Vec<(usize, String)>,
    more: Vec<(usize, OwnedCf)>,
    scroll_items: Vec<(Option<usize>, OwnedCf)>,
    fingerprint: Vec<String>,
    complete: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum ProjectMatch { None, Unique(u8, usize), Ambiguous(u8) }

fn best_project(ranks: impl Iterator<Item = u8>) -> ProjectMatch {
    let mut best = ProjectMatch::None;
    let mut rank = 0;
    for (i, candidate) in ranks.enumerate().filter(|(_, r)| *r > 0) {
        if candidate > rank {
            best = ProjectMatch::Unique(candidate, i);
            rank = candidate;
        } else if candidate == rank {
            best = ProjectMatch::Ambiguous(rank);
        }
    }
    best
}

fn adjacent_siblings(left: Position, right: Position) -> bool {
    left.parent != 0 && left.parent == right.parent && left.index.abs_diff(right.index) == 1
}

fn same_project_row(
    toggle: Position,
    heading: Option<Position>,
    heading_container: Option<Position>,
    link: Position,
    link_container: Option<Position>,
) -> bool {
    if [Some(toggle), heading].into_iter().flatten().any(|item| adjacent_siblings(item, link)) {
        return true;
    }
    if let Some(link_group) = link_container {
        return [heading, heading_container]
            .into_iter()
            .flatten()
            .any(|item| adjacent_siblings(item, link_group));
    }
    false
}

impl Scan {
    fn row_uuid(&self, h: &Header) -> Result<Option<&str>, ()> {
        let mut adjacent = self.project_links.iter().filter(|(p, c, _)| {
            same_project_row(h.position, h.heading, h.heading_container, *p, *c)
        });
        let Some((position, container, uuid)) = adjacent.next() else { return Ok(None); };
        if adjacent.next().is_some() || self.headers.iter()
            .filter(|other| same_project_row(other.position, other.heading, other.heading_container, *position, *container)).count() != 1 {
            return Err(());
        }
        Ok(Some(uuid))
    }

    fn project_match(
        &self,
        projects: &[&str],
        sidebar_project_id: Option<&str>,
        allow_label_fallback: bool,
        unlinked: bool,
    ) -> ProjectMatch {
        if !self.complete { return ProjectMatch::None; }
        if let Some(target_uuid) = sidebar_project_id {
            if !allow_label_fallback || !self.project_links.is_empty() {
                return best_project(self.headers.iter().map(|h| match self.row_uuid(h) {
                    Ok(Some(uuid)) if uuid.eq_ignore_ascii_case(target_uuid) => 3,
                    _ => 0,
                }));
            }
        }
        best_project(self.headers.iter().map(|h| {
            let Ok(project) = self.row_uuid(h) else { return 0; };
            if unlinked {
                if h.heading.is_none() || project.is_some() { return 0; }
            } else if project.is_none() && h.heading.is_none() { return 0; }
            h.labels.iter().map(|label| super::super::project_label_rank(label, projects, !unlinked)).max().unwrap_or(0)
        }))
    }

    fn content_items(&self) -> impl Iterator<Item = &str> {
        self.fingerprint.iter().map(String::as_str).filter(|item| !item.starts_with("B:"))
    }

    fn has_new_content_since(&self, baseline: &Scan) -> bool {
        self.content_items().any(|item| !baseline.content_items().any(|prior| prior == item))
    }

    fn is_sticky_section_header(&self, header: &Header) -> bool {
        header.heading.is_some()
            && matches!(self.row_uuid(header), Ok(None))
            && (header.is_section_heading
                || header
                    .labels
                    .iter()
                    .any(|label| matches!(label.as_str(), "Projects" | "Pinned")))
    }

    fn scroll_anchor_indices(&self, down: bool) -> Vec<usize> {
        let sticky: Vec<bool> = self.scroll_items.iter().map(|(header_idx, _)| {
            header_idx.and_then(|idx| self.headers.get(idx)).is_some_and(|h| self.is_sticky_section_header(h))
        }).collect();
        scroll_anchor_indices_for(&sticky, down)
    }

    fn trailing_project_links(&self, header_index: usize) -> Vec<String> {
        if !self.complete || header_index + 1 != self.headers.len() || !self.headers[header_index].expanded {
            return Vec::new();
        }
        let section = self.headers[header_index].section;
        self.section_links.iter().filter(|(owner, _)| *owner == section).map(|(_, id)| id.clone()).collect()
    }

    fn continued_project_state(&self, prior_links: &[String]) -> ContinuationState<'_> {
        if !self.complete || prior_links.is_empty() {
            return ContinuationState::Ended;
        }
        let mut leading_section = 0usize;
        let mut has_following_header = false;
        for h in &self.headers {
            if !has_following_header
                && self.is_sticky_section_header(h)
                && self.section_links.iter().all(|(sec, _)| *sec >= h.section)
            {
                leading_section = h.section;
                continue;
            }
            has_following_header = true;
            break;
        }
        let leading_links: Vec<String> = self.section_links.iter()
            .filter(|(owner, _)| *owner == leading_section)
            .map(|(_, id)| id.clone())
            .collect();
        if !leading_links.iter().any(|id| prior_links.iter().any(|prior| prior == id)) {
            return ContinuationState::Ended;
        }
        if let Some(button) = unique_section_item(&self.more, leading_section) {
            return ContinuationState::More(button);
        }
        if has_following_header {
            ContinuationState::Ended
        } else {
            ContinuationState::Continue(leading_links)
        }
    }

    fn collapsed_section(&self, section_name: &str) -> Option<usize> {
        if !self.complete {
            return None;
        }
        let mut matches = self.headers.iter().enumerate().filter(|(_, h)| {
            !h.expanded
                && h.heading.is_some()
                && matches!(self.row_uuid(h), Ok(None))
                && h.labels.iter().any(|label| label == section_name)
        });
        let (index, _) = matches.next()?;
        matches.next().is_none().then_some(index)
    }

    fn collapsed_structural_section(
        &self,
        opened: &std::collections::BTreeSet<Vec<String>>,
    ) -> Option<usize> {
        if !self.complete || opened.len() >= 4 {
            return None;
        }
        self.headers.iter().enumerate().find_map(|(idx, h)| {
            (!h.expanded
                && h.is_section_heading
                && h.heading.is_some()
                && matches!(self.row_uuid(h), Ok(None))
                && !opened.contains(&h.labels))
            .then_some(idx)
        })
    }

    fn collapsed_section_by_labels(&self, expected_labels: &[String]) -> Option<usize> {
        if !self.complete {
            return None;
        }
        let mut matches = self.headers.iter().enumerate().filter(|(_, h)| {
            !h.expanded
                && h.heading.is_some()
                && matches!(self.row_uuid(h), Ok(None))
                && h.labels == expected_labels
        });
        let (index, _) = matches.next()?;
        matches.next().is_none().then_some(index)
    }
}

enum ContinuationState<'a> {
    More(&'a OwnedCf),
    Continue(Vec<String>),
    Ended,
}

impl Header {
    fn preview_button<'a>(&'a self, scan: &'a Scan) -> Option<&'a OwnedCf> {
        if self.expanded { unique_section_item(&scan.more, self.section) } else { Some(&self.button) }
    }
}

fn unique_section_item<T>(items: &[(usize, T)], section: usize) -> Option<&T> {
    let mut matches = items.iter().filter(|(owner, _)| *owner == section);
    let (_, first) = matches.next()?;
    matches.next().is_none().then_some(first)
}

fn scan(root: &OwnedCf, names: &AxNames, budget: &mut SearchBudget, id: &str,
    sidebar: bool, limit: usize) -> Scan {
    let mut floor = budget.remaining.saturating_sub(limit);
    let mut result = Scan { complete: true, ..Default::default() };
    let mut section = 0;
    let mut serial = 0;
    let mut stack = vec![(root.retain(), 0u8, sidebar, Option::<usize>::None, Position::default(), None, None, None, false)];
    while let Some((element, depth, in_web, web_area_idx, position, parent_group, parent_heading, parent_heading_container, parent_heading_is_section)) = stack.pop() {
        if budget.remaining <= floor || budget.time_left().is_zero() {
            result.complete = false;
            break;
        }
        budget.remaining -= 1;
        serial += 1;
        let elem_role = role(budget, &element, names);
        result.complete &= elem_role.is_some();
        let mut next_web_area_idx = web_area_idx;
        if elem_role.as_deref() == Some("AXWebArea") {
            match budget.read_status(&element, &names.url) {
                AxRead::Value(url) => {
                    if !ax_web_area_url_allowed(&url) {
                        continue;
                    }
                    let idx = result.web_areas.len();
                    result.web_areas.push(element.retain());
                    next_web_area_idx = Some(idx);
                }
                AxRead::Absent => {}
                AxRead::Error => {
                    result.complete = false;
                    continue;
                }
            }
        }
        let in_web = in_web || elem_role.as_deref() == Some("AXWebArea");
        let heading = sidebar && elem_role.as_deref() == Some("AXHeading");
        if heading { section = serial; } // Even an unknown heading ends the preceding section.
        if !sidebar && in_web && is_sidebar_landmark(budget, &element, elem_role.as_deref(), names) {
            if result.sidebar.is_some() { result.sidebar_ambiguous = true; }
            else {
                result.sidebar = Some(element);
                result.sidebar_web_area = next_web_area_idx
                    .and_then(|idx| result.web_areas.get(idx).map(OwnedCf::retain));
            }
            floor = floor.max(budget.remaining.saturating_sub(POST_SIDEBAR_NODES));
            continue; // The sidebar gets its own complete, ordered scan.
        }
        if in_web && elem_role.as_deref() == Some("AXLink") {
            let url = budget.read(&element, &names.url);
            if let Some(conv_id) = url.as_ref().and_then(url_conversation_id) {
                if conv_id == id {
                    result.link = Some(element);
                    result.link_web_area = next_web_area_idx
                        .and_then(|idx| result.web_areas.get(idx).map(OwnedCf::retain));
                    result.complete = false; // Exact-link early exit has no section uniqueness proof.
                    return result;
                }
                if sidebar {
                    result.fingerprint.push(format!("L:{conv_id}"));
                    result.section_links.push((section, conv_id));
                    result.scroll_items.push((None, element.retain()));
                }
            } else if let Some(uuid) = url.as_ref().filter(|_| sidebar).and_then(project_url) {
                result.fingerprint.push(format!("P:{uuid}"));
                result.project_links.push((position, parent_group, uuid));
            }
        }
        if in_web && elem_role.as_deref() == Some("AXButton") {
            if !sidebar {
                if is_collapsed_sidebar_toggle(budget, &element, names) {
                    if result.sidebar_toggle.is_some() {
                        result.sidebar_toggle_ambiguous = true;
                    } else {
                        result.sidebar_toggle = Some(element.retain());
                    }
                }
            } else {
                let labels = button_labels(budget, &element, names);
                let more_label = labels
                    .iter()
                    .find(|l| super::super::see_all_label(l))
                    .cloned()
                    .or_else(|| {
                        (parent_heading.is_none()
                            && super::super::is_structural_more_button(
                                &dom_classes(budget, &element, names),
                                &labels,
                            ))
                        .then(|| labels.first().cloned())
                        .flatten()
                    });
                if let Some(label) = more_label {
                    result.fingerprint.push(label);
                    result.scroll_items.push((None, element.retain()));
                    result.more.push((section, element.retain()));
                } else if parent_heading.is_some() {
                    if let Some(expanded) = expanded_state(budget, &element, names) {
                        section = serial;
                        let header_idx = result.headers.len();
                        result.fingerprint.push(format!("B:{expanded}:{labels:?}"));
                        result.scroll_items.push((Some(header_idx), element.retain()));
                        result.headers.push(Header {
                            section,
                            position,
                            heading: parent_heading,
                            heading_container: parent_heading_container,
                            is_section_heading: parent_heading_is_section,
                            labels,
                            expanded,
                            button: element.retain(),
                        });
                    }
                }
            }
        }
        let child_limit = if depth == MAX_DEPTH { 0 } else { (budget.remaining - floor).saturating_sub(stack.len()) };
        let (children, complete) = element_list(budget, &element, &names.children, child_limit);
        result.complete &= complete;
        let next_group = (sidebar && elem_role.as_deref() == Some("AXGroup") && position.parent != 0).then_some(position);
        let next_heading = heading.then_some(position);
        let next_heading_container = heading.then_some(parent_group).flatten();
        let next_heading_is_section = heading && is_section_heading_element(budget, &element, names);
        stack.extend(children.into_iter().enumerate().rev().map(|(index, child)|
            (child, depth + 1, in_web, next_web_area_idx, Position { parent: serial, index }, next_group, next_heading, next_heading_container, next_heading_is_section)));
    }
    result
}

impl SearchBudget {
    // Return unused nodes and wall time to later windows/directions.
    fn share<T>(&mut self, parts: usize, f: impl FnOnce(&mut SearchBudget) -> T) -> T {
        let nodes = self.remaining / parts;
        let deadline = self.deadline.min(Instant::now() + self.time_left() / parts as u32);
        let mut slice = SearchBudget { remaining: nodes, deadline };
        let result = f(&mut slice);
        self.remaining -= nodes - slice.remaining;
        result
    }
}

#[cfg(test)]
fn anchor_indices(count: usize, down: bool) -> impl Iterator<Item = usize> {
    (0..count.div_ceil(2).min(MAX_EDGE_PROBES)).map(move |offset| if down { count - 1 - offset } else { offset })
}

fn scroll_anchor_indices_for(sticky: &[bool], down: bool) -> Vec<usize> {
    let count = sticky.len();
    let limit = count.div_ceil(2).min(MAX_EDGE_PROBES);
    if limit == 0 {
        return Vec::new();
    }
    if down {
        return (0..limit).map(|offset| count - 1 - offset).collect();
    }
    // Antigravity's sticky section headers (e.g. "Projects") stay visible at index 0
    // when scrolled down; probe non-sticky top items first and never probe the bottom edge.
    let upper_bound = (count - 1).max(1);
    let mut indices: Vec<usize> = (0..upper_bound).filter(|&i| !sticky[i]).take(limit).collect();
    if indices.len() < limit {
        for (i, &is_sticky) in sticky[..upper_bound].iter().enumerate() {
            if is_sticky {
                indices.push(i);
                if indices.len() == limit {
                    break;
                }
            }
        }
    }
    indices
}

enum SearchEnd { Matched(OwnedCf), Edge, Incomplete }

#[derive(Debug, PartialEq, Eq)]
struct WindowSweepOutcome<T> {
    matched: Option<T>,
    saw_project_links: bool,
    saw_incomplete: bool,
}

fn settle_scans<S>(
    state: &mut S,
    saw_project_links: &mut bool,
    mut next_scan: impl FnMut(&mut S) -> Scan,
    mut pause_retry: impl FnMut(&mut S) -> bool,
) -> Scan {
    let mut latest = next_scan(state);
    *saw_project_links |= !latest.project_links.is_empty();
    for _ in 0..2 {
        if latest.link.is_some() || latest.complete || !pause_retry(state) {
            break;
        }
        latest = next_scan(state);
        *saw_project_links |= !latest.project_links.is_empty();
    }
    latest
}

type ClippedHeaderRefresh = Result<(Scan, usize), (bool, Scan)>;

fn refresh_clipped_header(
    saw_project_links: &mut bool,
    allow_label_fallback: bool,
    refreshed: Scan,
    validate_header: &impl Fn(&Scan, bool) -> Option<usize>,
) -> Result<ClippedHeaderRefresh, SearchEnd> {
    if refreshed.link.is_some() {
        return Ok(Err((true, refreshed)));
    }
    if !refreshed.complete {
        return Err(SearchEnd::Incomplete);
    }
    *saw_project_links |= !refreshed.project_links.is_empty();
    match validate_header(&refreshed, allow_label_fallback && !*saw_project_links) {
        Some(next_idx) => Ok(Ok((refreshed, next_idx))),
        None => Ok(Err((false, refreshed))),
    }
}

fn verify_header_snapshot(
    fresh: &Scan,
    expected: &Header,
    expected_button: &OwnedCf,
    allow_label_fallback: bool,
    saw_project_links: &mut bool,
    validate_header: &impl Fn(&Scan, bool) -> Option<usize>,
) -> bool {
    *saw_project_links |= !fresh.project_links.is_empty();
    let Some(i) = validate_header(fresh, allow_label_fallback && !*saw_project_links) else {
        return false;
    };
    let owner = &fresh.headers[i];
    if !same_element(&owner.button, &expected.button) || owner.labels != expected.labels {
        return false;
    }
    owner.expanded == expected.expanded
        && owner.preview_button(fresh).is_some_and(|item| same_element(item, expected_button))
}

fn search_windows_with_fallback<W, T>(
    windows: &mut [W],
    allow_fallback_pass: bool,
    budget: &mut SearchBudget,
    mut sweep_window: impl FnMut(&mut W, bool, &mut SearchBudget) -> WindowSweepOutcome<T>,
) -> Option<(usize, T)> {
    let count = windows.len();
    let mut saw_project_links = false;
    let mut saw_incomplete = false;
    for (i, window) in windows.iter_mut().enumerate() {
        let outcome = budget.share(count - i, |slice| sweep_window(window, false, slice));
        saw_project_links |= outcome.saw_project_links;
        saw_incomplete |= outcome.saw_incomplete;
        if let Some(matched) = outcome.matched {
            return Some((i, matched));
        }
    }
    if !allow_fallback_pass
        || saw_project_links
        || saw_incomplete
        || budget.remaining == 0
        || budget.time_left().is_zero()
    {
        return None;
    }
    for (i, window) in windows.iter_mut().enumerate() {
        let outcome = budget.share(count - i, |slice| sweep_window(window, true, slice));
        if let Some(matched) = outcome.matched {
            return Some((i, matched));
        }
        if outcome.saw_project_links {
            // Once any window exposes ?project= links during fallback, abort label fallback across remaining windows.
            break;
        }
    }
    None
}

fn verify_continued_more_snapshot(
    fresh: &Scan,
    expected_button: &OwnedCf,
    prior_links: &[String],
    from_label_fallback: bool,
    saw_project_links: &mut bool,
) -> bool {
    *saw_project_links |= !fresh.project_links.is_empty();
    if from_label_fallback && *saw_project_links {
        return false;
    }
    matches!(
        fresh.continued_project_state(prior_links),
        ContinuationState::More(fresh_btn) if same_element(fresh_btn, expected_button)
    )
}

struct SidebarSearch<'a> {
    app: &'a OwnedCf, window: &'a OwnedCf, sidebar: &'a OwnedCf, web_area: Option<&'a OwnedCf>,
    names: &'a AxNames, pid: i32, id: &'a str, projects: &'a [&'a str],
    sidebar_project_id: Option<&'a str>, allow_label_fallback: bool, unlinked: bool,
    saw_project_links: bool, saw_incomplete: bool,
    opened_project: bool, opened_more: bool,
    opened_projects_section: bool, opened_pinned_section: bool,
    opened_sections: std::collections::BTreeSet<Vec<String>>,
    continued_project_links: Vec<String>,
    continued_from_label_fallback: bool,
    saw_trailing_expanded_project_up: bool,
}

impl SidebarSearch<'_> {
    fn clear_continuation(&mut self) {
        self.continued_project_links.clear();
        self.continued_from_label_fallback = false;
    }

    fn effective_label_fallback(&self) -> bool {
        self.allow_label_fallback && !self.saw_project_links
    }

    fn sweep(&mut self, allow_label_fallback: bool, window: &mut SearchBudget) -> WindowSweepOutcome<OwnedCf> {
        self.allow_label_fallback = allow_label_fallback;
        self.saw_incomplete = false;
        self.saw_trailing_expanded_project_up = false;
        let matched = match window.share(2, |slice| self.direction(true, slice)) {
            SearchEnd::Matched(link) => Some(link),
            end => {
                self.saw_incomplete |= matches!(end, SearchEnd::Incomplete);
                let opened_before_up = (
                    self.opened_projects_section,
                    self.opened_project,
                    self.opened_more,
                    self.opened_pinned_section,
                    self.opened_sections.len(),
                );
                self.saw_trailing_expanded_project_up = false;
                match self.direction(false, window) {
                    SearchEnd::Matched(link) => Some(link),
                    up_end => {
                        self.saw_incomplete |= matches!(up_end, SearchEnd::Incomplete);
                        let opened_after_up = (
                            self.opened_projects_section,
                            self.opened_project,
                            self.opened_more,
                            self.opened_pinned_section,
                            self.opened_sections.len(),
                        );
                        // Expanding a section/project (or discovering a tall already-expanded
                        // target project) while scrolling up reveals children/Show More below it;
                        // sweep down once to reach them.
                        if (opened_after_up != opened_before_up || self.saw_trailing_expanded_project_up)
                            && window.remaining > 0
                            && !window.time_left().is_zero()
                        {
                            match self.direction(true, window) {
                                SearchEnd::Matched(link) => Some(link),
                                down_end => {
                                    self.saw_incomplete |= matches!(down_end, SearchEnd::Incomplete);
                                    None
                                }
                            }
                        } else {
                            None
                        }
                    }
                }
            }
        };
        WindowSweepOutcome {
            matched,
            saw_project_links: self.saw_project_links,
            saw_incomplete: self.saw_incomplete,
        }
    }
    fn settled_snapshot(&mut self, budget: &mut SearchBudget) -> Scan {
        let sidebar = self.sidebar;
        let names = self.names;
        let id = self.id;
        settle_scans(
            budget,
            &mut self.saw_project_links,
            |budget| scan(sidebar, names, budget, id, true, SIDEBAR_SCAN_NODES),
            |budget| {
                // Virtualized rows can be recycled mid-scroll; retry after a short settle.
                budget.remaining > 0
                    && !budget.time_left().is_zero()
                    && budget.pause(Duration::from_millis(60))
            },
        )
    }

    fn press_and_settle(
        &mut self,
        budget: &mut SearchBudget,
        current: Scan,
        header_index: usize,
        expand: bool,
        validate_header: impl Fn(&Scan, bool) -> Option<usize>,
    ) -> Result<(bool, Scan), SearchEnd> {
        let mut active = current;
        let mut idx = header_index;
        let Some(initial_btn) = active.headers[idx].preview_button(&active) else {
            return Ok((false, active));
        };
        if element_is_clipped_offscreen(budget, initial_btn, self.names) {
            if !scroll_into_view_if_needed(budget, initial_btn, self.names, self.pid, true) {
                return Err(SearchEnd::Incomplete);
            }
            let refreshed = self.settled_snapshot(budget);
            match refresh_clipped_header(
                &mut self.saw_project_links,
                self.allow_label_fallback,
                refreshed,
                &validate_header,
            )? {
                Ok((next_active, next_idx)) => {
                    active = next_active;
                    idx = next_idx;
                }
                Err(early) => return Ok(early),
            }
        }
        let h = &active.headers[idx];
        let Some(button) = h.preview_button(&active) else {
            return Ok((false, active));
        };
        // Virtualized controls can be recycled while a window is raised. Recheck both
        // the owner and the button inside the focused-window validation callback.
        let nodes = budget.remaining.min(SIDEBAR_SCAN_NODES);
        let mut verify = SearchBudget { deadline: budget.deadline, remaining: nodes };
        let mut saw_project_links = self.saw_project_links;
        let allow_label_fallback = self.allow_label_fallback;
        let pressed = budget.press(self.app, self.window, button, self.names, self.pid, || {
            let fresh = scan(self.sidebar, self.names, &mut verify, self.id, true, SIDEBAR_SCAN_NODES);
            verify_header_snapshot(
                &fresh,
                h,
                button,
                allow_label_fallback,
                &mut saw_project_links,
                &validate_header,
            )
        });
        budget.remaining -= nodes - verify.remaining;
        self.saw_project_links |= saw_project_links;
        if !pressed {
            return Ok((false, active));
        }
        let settle_deadline = budget.deadline.min(Instant::now() + ANTIGRAVITY_EXPAND_SETTLE_TIMEOUT);
        let baseline = active;
        let mut latest = None;
        loop {
            let left = settle_deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || frontmost_antigravity_pid() != Some(self.pid) {
                break;
            }
            thread::sleep(left.min(Duration::from_millis(45)));
            if budget.remaining == 0 || budget.time_left().is_zero() {
                return Err(SearchEnd::Incomplete);
            }
            let next = self.settled_snapshot(budget);
            let settled_now = next.link.is_some()
                || (next.complete
                    && if expand {
                        next.has_new_content_since(&baseline)
                    } else {
                        next.fingerprint != baseline.fingerprint
                    });
            latest = Some(next);
            if settled_now {
                break;
            }
        }
        Ok((true, latest.unwrap_or(baseline)))
    }

    fn press_continued_more(
        &mut self,
        budget: &mut SearchBudget,
        current: Scan,
        prior_links: &[String],
    ) -> Result<(bool, Scan), SearchEnd> {
        let mut active = current;
        let from_label_fallback = self.continued_from_label_fallback;
        if from_label_fallback && self.saw_project_links {
            return Ok((false, active));
        }
        let ContinuationState::More(initial_btn) = active.continued_project_state(prior_links) else {
            return Ok((false, active));
        };
        if element_is_clipped_offscreen(budget, initial_btn, self.names) {
            if !scroll_into_view_if_needed(budget, initial_btn, self.names, self.pid, true) {
                return Err(SearchEnd::Incomplete);
            }
            let refreshed = self.settled_snapshot(budget);
            if refreshed.link.is_some() {
                return Ok((true, refreshed));
            }
            if !refreshed.complete {
                return Err(SearchEnd::Incomplete);
            }
            if (from_label_fallback && self.saw_project_links)
                || !matches!(refreshed.continued_project_state(prior_links), ContinuationState::More(_))
            {
                return Ok((false, refreshed));
            }
            active = refreshed;
        }
        let ContinuationState::More(button) = active.continued_project_state(prior_links) else {
            return Ok((false, active));
        };
        let nodes = budget.remaining.min(SIDEBAR_SCAN_NODES);
        let mut verify = SearchBudget { deadline: budget.deadline, remaining: nodes };
        let mut saw_project_links = self.saw_project_links;
        let pressed = budget.press(self.app, self.window, button, self.names, self.pid, || {
            let fresh = scan(self.sidebar, self.names, &mut verify, self.id, true, SIDEBAR_SCAN_NODES);
            verify_continued_more_snapshot(
                &fresh,
                button,
                prior_links,
                from_label_fallback,
                &mut saw_project_links,
            )
        });
        budget.remaining -= nodes - verify.remaining;
        self.saw_project_links |= saw_project_links;
        if !pressed {
            return Ok((false, active));
        }
        let settle_deadline = budget.deadline.min(Instant::now() + ANTIGRAVITY_EXPAND_SETTLE_TIMEOUT);
        let baseline = active;
        let mut latest = None;
        loop {
            let left = settle_deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || frontmost_antigravity_pid() != Some(self.pid) {
                break;
            }
            thread::sleep(left.min(Duration::from_millis(45)));
            if budget.remaining == 0 || budget.time_left().is_zero() {
                return Err(SearchEnd::Incomplete);
            }
            let next = self.settled_snapshot(budget);
            let settled_now = next.link.is_some()
                || (next.complete && next.fingerprint != baseline.fingerprint);
            latest = Some(next);
            if settled_now {
                break;
            }
        }
        Ok((true, latest.unwrap_or(baseline)))
    }

    fn direction(&mut self, down: bool, budget: &mut SearchBudget) -> SearchEnd {
        if !ensure_window_focused(self.app, self.window, self.names, budget, ANTIGRAVITY_BUNDLE_ID, self.pid) {
            return SearchEnd::Incomplete;
        }
        self.clear_continuation();
        let mut current = self.settled_snapshot(budget);
        let mut last_moving_offset = 0;
        loop {
            if let Some(link) = current.link {
                return SearchEnd::Matched(link);
            }
            if !current.complete || budget.remaining == 0 || budget.time_left().is_zero() {
                return SearchEnd::Incomplete;
            }
            // Redesigned 2.39.0 sidebar nests project rows under collapsible top-level section headers.
            if (!self.unlinked || self.sidebar_project_id.is_some()) && !self.opened_projects_section {
                if let Some(projects_idx) = current.collapsed_section("Projects") {
                    let target_labels = current.headers[projects_idx].labels.clone();
                    match self.press_and_settle(budget, current, projects_idx, true, |scan, _| {
                        scan.collapsed_section_by_labels(&target_labels)
                    }) {
                        Ok((true, next)) => {
                            self.opened_projects_section = true;
                            self.opened_sections.insert(target_labels);
                            self.clear_continuation();
                            last_moving_offset = 0;
                            current = next;
                            continue;
                        }
                        Ok((false, next)) => {
                            self.clear_continuation();
                            current = next;
                        }
                        Err(end) => return end,
                    }
                }
            }
            let allow_fallback = self.effective_label_fallback();
            if let ProjectMatch::Unique(rank, i) = current.project_match(self.projects, self.sidebar_project_id, allow_fallback, self.unlinked) {
                let expand = !current.headers[i].expanded;
                let opened = if expand { self.opened_project } else { self.opened_more };
                if !opened && current.headers[i].preview_button(&current).is_some() {
                    let projects = self.projects;
                    let sidebar_project_id = self.sidebar_project_id;
                    let unlinked = self.unlinked;
                    match self.press_and_settle(budget, current, i, expand, |scan, allow_fallback| match scan.project_match(projects, sidebar_project_id, allow_fallback, unlinked) {
                        ProjectMatch::Unique(_, matched) => Some(matched),
                        _ => None,
                    }) {
                        Ok((true, next)) => {
                            self.opened_project |= expand;
                            self.opened_more |= !expand;
                            self.clear_continuation();
                            last_moving_offset = 0;
                            current = next;
                            continue;
                        }
                        Ok((false, next)) => {
                            self.clear_continuation();
                            current = next;
                        }
                        Err(end) => return end,
                    }
                } else if !self.opened_more && current.headers[i].expanded {
                    let trailing = current.trailing_project_links(i);
                    if down {
                        self.continued_from_label_fallback = !trailing.is_empty()
                            && self.sidebar_project_id.is_some()
                            && rank < 3;
                        self.continued_project_links = trailing;
                    } else {
                        if !trailing.is_empty() {
                            self.saw_trailing_expanded_project_up = true;
                        }
                        self.clear_continuation();
                    }
                } else {
                    self.clear_continuation();
                }
            } else if down && !self.opened_more && !self.continued_project_links.is_empty() {
                if self.continued_from_label_fallback && self.saw_project_links {
                    self.clear_continuation();
                } else {
                    let prior_links = self.continued_project_links.clone();
                    match current.continued_project_state(&prior_links) {
                        ContinuationState::More(_) => {
                            match self.press_continued_more(budget, current, &prior_links) {
                                Ok((true, next)) => {
                                    self.opened_more = true;
                                    self.clear_continuation();
                                    last_moving_offset = 0;
                                    current = next;
                                    continue;
                                }
                                Ok((false, next)) => {
                                    self.clear_continuation();
                                    current = next;
                                }
                                Err(end) => return end,
                            }
                        }
                        ContinuationState::Continue(next_links) => {
                            self.continued_project_links = next_links;
                        }
                        ContinuationState::Ended => {
                            self.clear_continuation();
                        }
                    }
                }
            } else {
                self.clear_continuation();
            }
            // Expand collapsed structural section headers (Pinned / Projects / any locale) boundedly.
            let next_section_idx = (!self.opened_pinned_section)
                .then(|| current.collapsed_section("Pinned"))
                .flatten()
                .or_else(|| current.collapsed_structural_section(&self.opened_sections));
            if let Some(section_idx) = next_section_idx {
                let target_labels = current.headers[section_idx].labels.clone();
                let is_pinned = current.collapsed_section("Pinned") == Some(section_idx);
                match self.press_and_settle(budget, current, section_idx, true, |scan, _| {
                    scan.collapsed_section_by_labels(&target_labels)
                }) {
                    Ok((true, next)) => {
                        self.opened_pinned_section |= is_pinned;
                        self.opened_sections.insert(target_labels);
                        self.clear_continuation();
                        last_moving_offset = 0;
                        current = next;
                        continue;
                    }
                    Ok((false, next)) => {
                        self.clear_continuation();
                        current = next;
                    }
                    Err(end) => return end,
                }
            }

            let mut advanced = None;
            let mut stationary = !current.scroll_items.is_empty();
            let candidates = current.scroll_anchor_indices(down);
            let start = last_moving_offset.min(candidates.len());
            for offset in (start..candidates.len()).chain(0..start) {
                let index = candidates[offset];
                let (_, anchor) = &current.scroll_items[index];
                if frontmost_antigravity_pid() != Some(self.pid)
                    || !window_is_focused(self.app, self.window, self.names, budget.deadline)
                    || !budget.timeout_for(anchor) { return SearchEnd::Incomplete; }
                // SAFETY: the anchor belongs to this window's current sidebar snapshot.
                if unsafe { AXUIElementPerformAction(anchor.raw(), self.names.scroll_to_visible.raw()) } != AX_SUCCESS {
                    stationary = false;
                    continue;
                }
                if !budget.pause(ANTIGRAVITY_SCROLL_SETTLE) { return SearchEnd::Incomplete; }
                let next = self.settled_snapshot(budget);
                if next.link.is_some() || (next.complete && next.fingerprint != current.fingerprint) {
                    last_moving_offset = offset;
                    advanced = Some(next);
                    break;
                }
                if !next.complete { return SearchEnd::Incomplete; }
            }
            let Some(next) = advanced else { return if stationary { SearchEnd::Edge } else { SearchEnd::Incomplete }; };
            current = next;
        }
    }
}

pub(in super::super) fn press_conversation(
    id: &str, project_name: Option<&str>, workspace_name: Option<&str>,
    sidebar_project_id: Option<&str>, unlinked: bool,
) -> bool {
    let Some(pid) = wait_for_frontmost_antigravity_pid() else { return false; };
    // SAFETY: the positive PID is from the foreground com.google.antigravity app.
    let Some(app) = OwnedCf::from_owned(unsafe { AXUIElementCreateApplication(pid) }) else { return false; };
    let (Some(names), Some(manual)) = (AxNames::new(), OwnedCf::string(c"AXManualAccessibility")) else {
        return false;
    };
    let mut budget = SearchBudget { deadline: Instant::now() + SEARCH_TIMEOUT, remaining: MAX_VISITED };
    if !budget.timeout_for(&app) { return false; }
    // SAFETY: app and manual are live. Unsupported Electron modes may already expose AX nodes.
    let _ = unsafe { AXUIElementSetAttributeValue(app.raw(), manual.raw(), kCFBooleanTrue) };
    let projects: Vec<&str> = if unlinked {
        vec!["Conversations", "Standalone"]
    } else {
        [project_name, workspace_name].into_iter().flatten().map(str::trim).filter(|name| {
            !name.is_empty() && !matches!(*name, "Antigravity" | "Unlinked project" | "未关联项目")
                && name.encode_utf16().take(257).count() <= 256 && !name.chars().any(char::is_control)
        }).collect()
    };
    let mut first = SearchBudget { deadline: Instant::now() + Duration::from_millis(1500), remaining: FIRST_PASS_NODES };
    let mut opened_sidebar = false;
    let mut retries = 0;
    let (sidebars, discovery_saw_project_links, discovery_incomplete) = loop {
        if frontmost_antigravity_pid() != Some(pid) || first.time_left().is_zero() || first.remaining == 0 { return false; }
        let (windows, complete) = search_windows(&first, &app, &names);
        let mut sidebars = Vec::new();
        let mut toggle = None;
        let mut saw_project_links = false;
        let mut incomplete = !complete;
        for (index, window) in windows.iter().enumerate() {
            let matched = first.share(windows.len() - index, |slice| {
                let outer = scan(window, &names, slice, id, false, FIRST_PASS_NODES);
                if let Some(link) = outer.link {
                    return Some((window.retain(), link, outer.link_web_area));
                }
                if outer.sidebar_ambiguous {
                    incomplete = true;
                    return None;
                }
                if let Some(sidebar) = outer.sidebar {
                    let inner = scan(&sidebar, &names, slice, id, true, SIDEBAR_SCAN_NODES);
                    if let Some(link) = inner.link {
                        return Some((window.retain(), link, outer.sidebar_web_area));
                    }
                    saw_project_links |= !inner.project_links.is_empty();
                    sidebars.push((window.retain(), sidebar, outer.sidebar_web_area));
                } else {
                    incomplete |= !outer.complete
                        || outer.sidebar_toggle.is_some()
                        || outer.sidebar_toggle_ambiguous;
                    if !outer.sidebar_toggle_ambiguous {
                        if let Some(button) = outer.sidebar_toggle {
                            toggle = Some((window.retain(), button));
                        }
                    }
                }
                None
            });
            if let Some((window, link, web_area)) = matched {
                return press_antigravity_link(
                    &budget, &app, &window, &link, web_area.as_ref(), &names, pid, id,
                );
            }
        }
        if !sidebars.is_empty() { break (sidebars, saw_project_links, incomplete); }
        if !opened_sidebar && windows.len() == 1 && complete {
            if let Some((window, button)) = toggle {
                if !first.press(&app, &window, &button, &names, pid, ||
                    is_collapsed_sidebar_toggle(&first, &button, &names)) { return false; }
                opened_sidebar = true;
            }
        }
        retries += 1;
        if retries > 4 || !first.pause(Duration::from_millis(80)) { return false; }
    };
    budget.remaining -= FIRST_PASS_NODES - first.remaining;
    let mut searches: Vec<_> = sidebars.iter().map(|(window, sidebar, web_area)| SidebarSearch {
        app: &app, window, sidebar, web_area: web_area.as_ref(), names: &names, pid, id,
        projects: &projects, sidebar_project_id, allow_label_fallback: false, unlinked,
        saw_project_links: false, saw_incomplete: false,
        opened_more: false, opened_project: false,
        opened_projects_section: false, opened_pinned_section: false,
        opened_sections: std::collections::BTreeSet::new(),
        continued_project_links: Vec::new(),
        continued_from_label_fallback: false,
        saw_trailing_expanded_project_up: false,
    }).collect();
    let allow_fallback_pass = sidebar_project_id.is_some()
        && !discovery_saw_project_links
        && !discovery_incomplete;
    if let Some((index, link)) = search_windows_with_fallback(
        &mut searches,
        allow_fallback_pass,
        &mut budget,
        |search, allow_fallback, window| search.sweep(allow_fallback, window),
    ) {
        let search = &searches[index];
        return press_antigravity_link(
            &budget, search.app, search.window, &link, search.web_area, search.names, search.pid, search.id,
        );
    }
    false
}


#[cfg(test)]
#[test]
fn project_rows_rank_exact_names_and_refuse_tied_aliases() {
    let rank = |name: &str| super::super::project_label_rank(name, &["sample_project"], true);
    assert_eq!(best_project(["Sample Project", "sample-project"].into_iter().map(rank)), ProjectMatch::Ambiguous(1));
    assert_eq!(best_project(["Sample Project", "folder sample_project chevron_right", "sample-project"].into_iter().map(rank)),
        ProjectMatch::Unique(2, 1));
    assert_eq!(best_project(["sample_project", "sample_project"].into_iter().map(rank)), ProjectMatch::Ambiguous(2));
    assert_eq!(super::super::project_label_rank("Example Folder", &["example_folder"], true), 1);
    assert_eq!(super::super::project_label_rank("Exampleapp", &["exampleapp"], true), 1);
    assert_eq!(rank("Sample Project 2"), 0);
    assert_eq!(super::super::project_label_rank("standalone", &["Standalone"], false), 0);
    assert_eq!(super::super::project_label_rank("Ä", &["ä"], true), 0);
}

#[cfg(test)]
#[test]
fn see_all_requires_exact_button_and_unique_section_owner() {
    for label in ["See all (1)", "See all (24)", "Show 1 More", "Show 12 More"] {
        assert!(super::super::see_all_label(label), "{label}");
    }
    for label in [
        "See all", "See all ()", "See all (0)", "See all (-1)", "See all (3) items", "Not See all (2)",
        "Show More", "Show  More", "Show 0 More", "Show -1 More", "Show 12 More items", "Do Show 2 More",
    ] {
        assert!(!super::super::see_all_label(label), "{label}");
    }
    let more_classes = vec![
        "w-full".to_string(),
        "select-none".to_string(),
        "text-muted-foreground".to_string(),
    ];
    for localized in ["再显示 7 项", "さらに 5 件表示", "7 weitere anzeigen"] {
        assert!(super::super::is_structural_more_button(&more_classes, &[localized.to_string()]), "{localized}");
    }
    assert!(!super::super::is_structural_more_button(&more_classes, &["No numbers here".to_string()]));
    assert!(!super::super::is_structural_more_button(
        &["w-full".to_string(), "text-muted-foreground".to_string(), "group-hover:opacity-100".to_string()],
        &["Delete 1".to_string()],
    ));
    let buttons = [(0, "orphan"), (2, "ours"), (3, "next"), (3, "duplicate")];
    assert_eq!(unique_section_item(&buttons, 1), None);
    assert_eq!(unique_section_item(&buttons, 2), Some(&"ours"));
    assert_eq!(unique_section_item(&buttons, 3), None);
}

#[cfg(test)]
#[test]
fn collapsed_and_open_projects_use_only_their_own_preview_controls() {
    let element = |name| OwnedCf::string(name).unwrap();
    let header = |section, name: &str| Header {
        section, position: Position { parent: section, index: 0 },
        heading: Some(Position { parent: 1, index: section }),
        heading_container: None,
        is_section_heading: false,
        labels: vec![name.to_owned()], expanded: false, button: element(c"toggle"),
    };
    let mut snapshot = Scan {
        complete: true,
        headers: vec![header(5, "Example Folder"), header(10, "Other")],
        more: vec![(0, element(c"previous")), (10, element(c"next"))],
        ..Default::default()
    };
    assert_eq!(snapshot.project_match(&["example_folder"], None, false, false), ProjectMatch::Unique(1, 0));
    assert!(same_element(snapshot.headers[0].preview_button(&snapshot).unwrap(), &snapshot.headers[0].button));
    snapshot.headers[0].expanded = true;
    assert!(snapshot.headers[0].preview_button(&snapshot).is_none());
    snapshot.more.push((5, element(c"ours")));
    assert!(same_element(snapshot.headers[0].preview_button(&snapshot).unwrap(), &snapshot.more[2].1));
    snapshot.headers.push(header(15, "EXAMPLE-FOLDER"));
    assert_eq!(snapshot.project_match(&["example_folder"], None, false, false), ProjectMatch::Ambiguous(1));
    snapshot.complete = false;
    assert_eq!(snapshot.project_match(&["Example Folder"], None, false, false), ProjectMatch::None);
}

#[cfg(test)]
#[test]
fn exact_project_name_outranks_normalized_candidate_in_same_viewport() {
    let mut view = Scan {
        complete: true,
        headers: vec![
            Header { section: 5, position: Position {parent: 4, index: 1}, heading: None, heading_container: None,
                is_section_heading: false,
                labels: vec!["Sample Project".to_string()], expanded: false, button: OwnedCf::string(c"row-a").unwrap() },
            Header { section: 9, position: Position {parent: 8, index: 1}, heading: None, heading_container: None,
                is_section_heading: false,
                labels: vec!["sample_project".to_string()], expanded: false, button: OwnedCf::string(c"row-b").unwrap() },
        ],
        project_links: vec![
            (Position {parent: 4, index: 2}, None, "project-a".to_string()),
            (Position {parent: 8, index: 2}, None, "project-b".to_string()),
        ],
        ..Default::default()
    };
    assert_eq!(view.project_match(&["sample_project"], None, false, false), ProjectMatch::Unique(2, 1));
    view.headers[1].labels = vec!["SAMPLE-PROJECT".to_string()];
    assert_eq!(view.project_match(&["sample_project"], None, false, false), ProjectMatch::Ambiguous(1));
    // Exact sidebar project UUID matches automation/custom folders even when another folder matches the workspace name.
    assert_eq!(view.project_match(&["sample_project"], Some("project-a"), false, false), ProjectMatch::Unique(3, 0));
    assert_eq!(view.project_match(&["sample_project"], Some("project-a"), false, true), ProjectMatch::Unique(3, 0));
    assert_eq!(view.project_match(&["sample_project"], Some("missing-project"), false, false), ProjectMatch::None);
    // Even during label fallback, discovering any ?project= link immediately enforces strict UUID matching.
    view.headers[1].heading = Some(Position { parent: 8, index: 0 });
    view.headers[1].labels = vec!["sample_project".to_string()];
    assert_eq!(view.project_match(&["sample_project"], Some("missing-project"), true, false), ProjectMatch::None);
    assert_eq!(view.project_match(&["sample_project"], Some("project-a"), true, false), ProjectMatch::Unique(3, 0));
    // An empty viewport without ?project= links must never degrade a UUID match to a name match mid-scroll,
    // and only falls back to label matching when allow_label_fallback is explicitly enabled after a complete sweep.
    view.project_links.clear();
    assert_eq!(view.project_match(&["sample_project"], Some("project-a"), false, false), ProjectMatch::None);
    assert_eq!(view.project_match(&["sample_project"], Some("project-a"), true, false), ProjectMatch::Unique(2, 1));
    assert_eq!(view.project_match(&["sample_project"], None, false, false), ProjectMatch::Unique(2, 1));
    assert_eq!(anchor_indices(30, true).collect::<Vec<_>>(), [29, 28, 27, 26, 25, 24]);
    assert_eq!(anchor_indices(30, false).collect::<Vec<_>>(), [0, 1, 2, 3, 4, 5]);
}

#[cfg(test)]
#[test]
fn multi_window_uuid_scan_completes_all_windows_before_label_fallback_and_reverts_when_links_appear() {
    let make_budget = || SearchBudget { deadline: Instant::now() + SEARCH_TIMEOUT, remaining: 100 };

    // Window A has no ?project= links while Window B matches by UUID in pass 1:
    // Window A must never run label fallback before Window B is scanned.
    let mut trace = Vec::new();
    let mut windows = ["window-a", "window-b"];
    let mut budget = make_budget();
    let matched = search_windows_with_fallback(&mut windows, true, &mut budget, |win, fallback, slice| {
        slice.remaining -= 1;
        trace.push((*win, fallback));
        if *win == "window-b" && !fallback {
            WindowSweepOutcome { matched: Some("uuid-link"), saw_project_links: true, saw_incomplete: false }
        } else {
            WindowSweepOutcome { matched: None, saw_project_links: false, saw_incomplete: false }
        }
    });
    assert_eq!(matched, Some((1, "uuid-link")));
    assert_eq!(trace, vec![("window-a", false), ("window-b", false)]);

    // Window A has no ?project= links, Window B saw ?project= links without finding the target:
    // pass 2 label fallback must NOT run on either window.
    let mut trace = Vec::new();
    let mut budget = make_budget();
    let matched = search_windows_with_fallback(&mut windows, true, &mut budget, |win, fallback, slice| {
        slice.remaining -= 1;
        trace.push((*win, fallback));
        WindowSweepOutcome::<&str> {
            matched: None,
            saw_project_links: *win == "window-b",
            saw_incomplete: false,
        }
    });
    assert_eq!(matched, None);
    assert_eq!(trace, vec![("window-a", false), ("window-b", false)]);

    // Incomplete scan in any window blocks pass 2 label fallback across all windows.
    let mut trace = Vec::new();
    let mut budget = make_budget();
    let matched = search_windows_with_fallback(&mut windows, true, &mut budget, |win, fallback, slice| {
        slice.remaining -= 1;
        trace.push((*win, fallback));
        WindowSweepOutcome::<&str> {
            matched: None,
            saw_project_links: false,
            saw_incomplete: *win == "window-a",
        }
    });
    assert_eq!(matched, None);
    assert_eq!(trace, vec![("window-a", false), ("window-b", false)]);

    // Complete pass 1 with zero ?project= links across all windows enables pass 2 label fallback.
    let mut trace = Vec::new();
    let mut budget = make_budget();
    let matched = search_windows_with_fallback(&mut windows, true, &mut budget, |win, fallback, slice| {
        slice.remaining -= 1;
        trace.push((*win, fallback));
        WindowSweepOutcome {
            matched: (fallback && *win == "window-b").then_some("legacy-label-link"),
            saw_project_links: false,
            saw_incomplete: false,
        }
    });
    assert_eq!(matched, Some((1, "legacy-label-link")));
    assert_eq!(trace, vec![
        ("window-a", false), ("window-b", false),
        ("window-a", true), ("window-b", true),
    ]);

    // If pass 2 suddenly discovers ?project= links on Window A, stop label fallback before touching Window B.
    let mut trace = Vec::new();
    let mut budget = make_budget();
    let matched = search_windows_with_fallback(&mut windows, true, &mut budget, |win, fallback, slice| {
        slice.remaining -= 1;
        trace.push((*win, fallback));
        WindowSweepOutcome::<&str> {
            matched: None,
            saw_project_links: fallback && *win == "window-a",
            saw_incomplete: false,
        }
    });
    assert_eq!(matched, None);
    assert_eq!(trace, vec![("window-a", false), ("window-b", false), ("window-a", true)]);

    // Incomplete discovery or initial ?project= links disables pass 2 even if discovered windows scan cleanly.
    let mut trace = Vec::new();
    let mut budget = make_budget();
    let matched = search_windows_with_fallback(&mut windows, false, &mut budget, |win, fallback, slice| {
        slice.remaining -= 1;
        trace.push((*win, fallback));
        WindowSweepOutcome::<&str> { matched: None, saw_project_links: false, saw_incomplete: false }
    });
    assert_eq!(matched, None);
    assert_eq!(trace, vec![("window-a", false), ("window-b", false)]);
}

#[cfg(test)]
#[test]
fn settled_scan_retries_preserve_project_links_seen_before_an_incomplete_snapshot() {
    let make_header = |btn: &CStr| Header {
        section: 5,
        position: Position { parent: 4, index: 0 },
        heading: Some(Position { parent: 3, index: 0 }),
        heading_container: None,
        is_section_heading: false,
        labels: vec!["sample_project".to_string()],
        expanded: false,
        button: OwnedCf::string(btn).unwrap(),
    };
    let validate = |scan: &Scan, allow_fallback: bool| match scan.project_match(
        &["sample_project"],
        Some("project-target"),
        allow_fallback,
        false,
    ) {
        ProjectMatch::Unique(_, matched) => Some(matched),
        _ => None,
    };

    // Pass 2 scroll-into-view sequence: retry 1 is incomplete but sees another project's UUID;
    // retry 2 is complete without ?project= links and contains a workspace-named header.
    // Both post-scroll revalidation and pre-press verification must refuse to press the named header.
    let mut scans = vec![
        Scan { complete: true, headers: vec![make_header(c"row")], ..Default::default() },
        Scan {
            complete: false,
            project_links: vec![(Position { parent: 4, index: 1 }, None, "project-other".to_string())],
            ..Default::default()
        },
    ];
    let mut saw_project_links = false;
    let refreshed = settle_scans(&mut scans, &mut saw_project_links, |queue| queue.pop().unwrap(), |_| true);
    assert!(refreshed.complete);
    assert!(refreshed.project_links.is_empty());
    assert!(saw_project_links, "UUID link from incomplete scan must persist across retries");
    let expected = make_header(c"row");
    let post_scroll = refresh_clipped_header(&mut saw_project_links, true, refreshed, &validate);
    let Ok(Err((pressed_or_matched, refreshed_out))) = post_scroll else {
        panic!("expected post-scroll revalidation to reject label fallback after seeing UUID link");
    };
    assert!(!pressed_or_matched);
    assert!(!verify_header_snapshot(
        &refreshed_out,
        &expected,
        &expected.button,
        true,
        &mut saw_project_links,
        &validate,
    ));

    // Also verify pre-press validation latches a UUID link discovered on an earlier fresh scan
    // and rejects a subsequent empty-link fresh scan without pressing.
    let mut pre_press_saw_links = false;
    let fresh_with_link = Scan {
        complete: true,
        headers: vec![make_header(c"row")],
        project_links: vec![(Position { parent: 4, index: 1 }, None, "project-other".to_string())],
        ..Default::default()
    };
    let fresh_without_link = Scan { complete: true, headers: vec![make_header(c"row")], ..Default::default() };
    assert!(!verify_header_snapshot(&fresh_with_link, &expected, &expected.button, true, &mut pre_press_saw_links, &validate));
    assert!(pre_press_saw_links);
    assert!(!verify_header_snapshot(&fresh_without_link, &expected, &expected.button, true, &mut pre_press_saw_links, &validate));

    // Control: when no ?project= link has ever been seen, legacy label fallback still succeeds.
    let mut clean_saw_links = false;
    assert!(verify_header_snapshot(&fresh_without_link, &expected, &expected.button, true, &mut clean_saw_links, &validate));
    assert!(!clean_saw_links);
}

#[cfg(test)]
#[test]
fn project_link_is_local_and_adjacent_to_the_toggle_or_its_heading() {
    let id = "00000001-0000-7000-9000-000000000001";
    for prefix in ["?project=", "/?project=", "https://127.0.0.1:1234/?project="] {
        assert_eq!(super::super::sidebar_project_uuid(&format!("{prefix}{id}")), Some(id));
    }
    for invalid in [format!("https://other.invalid/?project={id}"), format!("/c/item?project={id}"),
        format!("/?project={id}&other=1"), "/?project=no".to_string()] {
        assert!(super::super::sidebar_project_uuid(&invalid).is_none());
    }
    let toggle = Position { parent: 5, index: 0 };
    let heading = Some(Position { parent: 3, index: 2 });
    assert!(same_project_row(toggle, heading, None, Position { parent: 5, index: 1 }, None));
    assert!(same_project_row(toggle, heading, None, Position { parent: 3, index: 3 }, None));
    assert!(!same_project_row(toggle, heading, None, Position { parent: 4, index: 3 }, None));
    assert!(!same_project_row(toggle, heading, None, Position { parent: 3, index: 5 }, None));
    // Redesigned 2.39.0 sidebar wraps heading and action controls in adjacent child groups under the row container.
    let heading_v2 = Some(Position { parent: 70, index: 0 });
    let heading_group_v2 = Some(Position { parent: 69, index: 0 });
    let link_v2 = Position { parent: 73, index: 1 };
    let link_group_v2 = Some(Position { parent: 69, index: 1 });
    assert!(same_project_row(Position { parent: 71, index: 0 }, heading_v2, heading_group_v2, link_v2, link_group_v2));
    // Unrelated sibling row ("Projects" heading under parent 19) must not match a project row's inner link group.
    assert!(!same_project_row(
        Position { parent: 63, index: 0 },
        Some(Position { parent: 62, index: 0 }),
        Some(Position { parent: 19, index: 5 }),
        link_v2,
        link_group_v2,
    ));
}

#[cfg(test)]
#[test]
fn route_verification_fails_closed_without_verified_web_area() {
    let names = AxNames::new().unwrap();
    let dummy = OwnedCf::string(c"dummy").unwrap();
    let budget = SearchBudget { deadline: Instant::now() + SEARCH_TIMEOUT, remaining: 10 };
    assert!(!wait_for_antigravity_route(&budget, &dummy, &dummy, None, &names, 1, "fixture", "https://127.0.0.1"));
}

#[cfg(test)]
#[test]
fn collapsed_section_matches_only_unique_non_project_sections() {
    let element = |name| OwnedCf::string(name).unwrap();
    let mut scan = Scan {
        complete: true,
        headers: vec![
            Header {
                section: 2, position: Position { parent: 2, index: 0 },
                heading: Some(Position { parent: 1, index: 0 }), heading_container: None,
                is_section_heading: true,
                labels: vec!["Projects".to_string()], expanded: false, button: element(c"projects"),
            },
            Header {
                section: 5, position: Position { parent: 5, index: 0 },
                heading: Some(Position { parent: 4, index: 0 }), heading_container: Some(Position { parent: 3, index: 0 }),
                is_section_heading: false,
                labels: vec!["Pinned".to_string()], expanded: false, button: element(c"pinned-proj"),
            },
            Header {
                section: 8, position: Position { parent: 8, index: 0 },
                heading: Some(Position { parent: 7, index: 0 }), heading_container: None,
                is_section_heading: true,
                labels: vec!["已固定".to_string()], expanded: false, button: element(c"pinned-zh"),
            },
        ],
        project_links: vec![
            (Position { parent: 6, index: 1 }, Some(Position { parent: 3, index: 1 }), "proj-uuid".to_string()),
        ],
        ..Default::default()
    };
    assert_eq!(scan.collapsed_section("Projects"), Some(0));
    // A real project row named "Pinned" with a ?project= link must not be mistaken for a top-level section.
    assert_eq!(scan.collapsed_section("Pinned"), None);
    assert!(scan.is_sticky_section_header(&scan.headers[0]));
    assert!(!scan.is_sticky_section_header(&scan.headers[1]));
    assert!(scan.is_sticky_section_header(&scan.headers[2]));
    scan.headers[0].expanded = true;
    assert_eq!(scan.collapsed_section("Projects"), None);
    // Any non-English structural section heading (Chinese, Japanese, etc.) is discovered without locale tables.
    assert_eq!(scan.collapsed_structural_section(&std::collections::BTreeSet::new()), Some(2));
    scan.headers[0].expanded = false;
    scan.headers[0].labels = vec!["プロジェクト".to_string()];
    assert_eq!(scan.collapsed_structural_section(&std::collections::BTreeSet::new()), Some(0));
}

#[cfg(test)]
#[test]
fn stationary_edges_try_neighbors_on_the_same_side_and_reserve_reverse_budget() {
    assert_eq!(anchor_indices(4, true).collect::<Vec<_>>(), [3, 2]);
    assert_eq!(anchor_indices(4, false).collect::<Vec<_>>(), [0, 1]);
    assert_eq!(anchor_indices(0, true).count(), 0);
    let deadline = Instant::now() + SEARCH_TIMEOUT;
    let mut budget = SearchBudget { remaining: 90, deadline };
    budget.share(3, |window| {
        assert!(window.deadline < deadline);
        window.share(2, |down| { assert_eq!(down.remaining, 15); down.remaining = 0; });
        assert_eq!(window.remaining, 15);
    });
    assert_eq!(budget.remaining, 75);
}

#[cfg(test)]
#[test]
fn cf_url_requires_exact_original_path_and_loopback_absolute_origin() {
    fn url(value: &CStr, base: Option<&OwnedCf>) -> OwnedCf {
        let value = OwnedCf::string(value).unwrap();
        // SAFETY: value and the optional base live throughout the call.
        OwnedCf::from_owned(unsafe {
            CFURLCreateWithString(ptr::null(), value.raw(), base.map_or(ptr::null(), OwnedCf::raw))
        }).unwrap()
    }
    let origin = "https://127.0.0.1:12345";
    let url_value_matches = |value: &OwnedCf, id: &str| AxUrl::read(value).unwrap().matches_link(origin, id);
    let ax_web_area_route_matches = |value: &OwnedCf, id: &str| AxUrl::read(value).unwrap().arrived(origin, id);
    let http_origin = "http://127.0.0.1:12345";
    let http = url(c"http://127.0.0.1:12345/", None);
    let sibling = url(c"/c/second", Some(&http));
    let target = AxUrl::read(&sibling).unwrap();
    assert!(target.matches_link(http_origin, "second"));
    assert!(!target.matches_link(http_origin, "first"));
    assert!(!target.matches_link("http://127.0.0.1:54321", "second"));
    assert!(!target.matches_link(origin, "second"));
    let arrived = AxUrl::read(&url(c"http://127.0.0.1:12345/c/second?project=sample", None)).unwrap();
    assert!(arrived.arrived(http_origin, "second"));
    assert!(!arrived.arrived(http_origin, "first"));
    assert!(!arrived.arrived("http://127.0.0.1:54321", "second"));
    let local = url(c"https://127.0.0.1:12345/", None);
    let remote = url(c"https://example.invalid/", None);
    assert!(url_value_matches(&url(c"/c/fixture", Some(&local)), "fixture"));
    assert!(!url_value_matches(&url(c"/c/fixture", Some(&remote)), "fixture"));
    assert!(!url_value_matches(&url(c"/c/../c/fixture", Some(&local)), "fixture"));
    let string = OwnedCf::string(c"/c/fixture").unwrap();
    assert!(url_value_matches(&string, "fixture"));

    assert!(ax_web_area_route_matches(
        &url(c"https://127.0.0.1:12345/c/fixture?customParam=1#anchor", None),
        "fixture",
    ));
    assert!(!ax_web_area_route_matches(&url(c"/c/fixture", Some(&local)), "fixture"));
    assert!(!ax_web_area_route_matches(&url(c"https://example.invalid/c/fixture", None), "fixture"));
    assert!(!ax_web_area_route_matches(&url(c"https://127.0.0.1:12345/c/../c/fixture", None), "fixture"));

    // Expanding a collapsed header flips only B:false -> B:true before child links mount.
    let before = Scan {
        fingerprint: vec![
            "B:false:[\"Demo\"]".to_string(),
            "P:proj-1".to_string(),
            "L:other-1".to_string(),
            "L:other-2".to_string(),
        ],
        ..Default::default()
    };
    let header_only = Scan {
        fingerprint: vec![
            "B:true:[\"Demo\"]".to_string(),
            "P:proj-1".to_string(),
            "L:other-1".to_string(),
            "L:other-2".to_string(),
        ],
        ..Default::default()
    };
    // Virtual list row shifts can drop a bottom row from another project before children mount.
    let shifted_bottom = Scan {
        fingerprint: vec![
            "B:true:[\"Demo\"]".to_string(),
            "P:proj-1".to_string(),
            "L:other-1".to_string(),
        ],
        ..Default::default()
    };
    let with_child = Scan {
        fingerprint: vec![
            "B:true:[\"Demo\"]".to_string(),
            "P:proj-1".to_string(),
            "L:conv-1".to_string(),
            "L:other-1".to_string(),
        ],
        ..Default::default()
    };
    assert!(before.content_items().eq(header_only.content_items()));
    assert!(!header_only.has_new_content_since(&before));
    assert!(!shifted_bottom.has_new_content_since(&before));
    assert!(with_child.has_new_content_since(&before));
}

#[cfg(test)]
#[test]
fn upward_scroll_anchors_skip_sticky_section_headers_before_falling_back() {
    // Sticky "Projects" header at index 0 should not consume the first upward scroll probe.
    let sticky = [true, false, false, false, false, false, false, false, false, false];
    assert_eq!(scroll_anchor_indices_for(&sticky, false), vec![1, 2, 3, 4, 5]);
    assert_eq!(scroll_anchor_indices_for(&sticky, true), vec![9, 8, 7, 6, 5]);

    // Two sticky headers ("Pinned", "Projects") still skip to non-sticky rows first.
    let two_sticky = [true, true, false, false, false, false];
    assert_eq!(scroll_anchor_indices_for(&two_sticky, false), vec![2, 3, 4]);

    // Short list with a sticky header at top must never probe the bottom-most item when scrolling up.
    assert_eq!(scroll_anchor_indices_for(&[true, false, false], false), vec![1, 0]);

    // When all items are sticky, fall back to them rather than returning empty.
    assert_eq!(scroll_anchor_indices_for(&[true, true], false), vec![0]);
    assert_eq!(scroll_anchor_indices_for(&[], false), Vec::<usize>::new());
}

#[cfg(test)]
#[test]
fn cross_viewport_more_button_requires_unbroken_link_continuity() {
    let element = |name| OwnedCf::string(name).unwrap();
    let header = |section, name: &str, expanded| Header {
        section,
        position: Position { parent: section, index: 0 },
        heading: Some(Position { parent: 1, index: section }),
        heading_container: None,
        is_section_heading: matches!(name, "Projects" | "Pinned"),
        labels: vec![name.to_owned()],
        expanded,
        button: element(c"hdr"),
    };

    // Frame 1: target project is expanded and trailing (tall project overflows viewport).
    let frame1 = Scan {
        complete: true,
        headers: vec![header(10, "Projects", true), header(20, "double_alpha", true)],
        section_links: vec![(20, "c1".into()), (20, "c2".into()), (20, "c3".into())],
        ..Default::default()
    };
    let trailing = frame1.trailing_project_links(1);
    assert_eq!(trailing, vec!["c1", "c2", "c3"]);

    // Frame 1 with a following project already visible does NOT trail across viewports.
    let short_frame = Scan {
        complete: true,
        headers: vec![header(20, "double_alpha", true), header(30, "video_factory", false)],
        section_links: vec![(20, "c1".into())],
        ..Default::default()
    };
    assert!(short_frame.trailing_project_links(0).is_empty());

    // Frame 2 (scrolled down): sticky "Projects" sits at top, double_alpha heading scrolled off,
    // overlapping leading links prove the "Show 37 More" button belongs to double_alpha.
    let more_btn = element(c"show-37-more");
    let frame2 = Scan {
        complete: true,
        headers: vec![header(10, "Projects", true), header(40, "video_factory", false)],
        section_links: vec![(10, "c3".into()), (10, "c4".into())],
        more: vec![(10, more_btn.retain())],
        ..Default::default()
    };
    assert!(matches!(
        frame2.continued_project_state(&trailing),
        ContinuationState::More(btn) if same_element(btn, &more_btn)
    ));

    // Multi-screen continuation: no Show More and no next project header yet carries links forward.
    let mid_frame = Scan {
        complete: true,
        headers: vec![header(10, "Projects", true)],
        section_links: vec![(10, "c3".into()), (10, "c4".into())],
        ..Default::default()
    };
    assert!(matches!(
        mid_frame.continued_project_state(&trailing),
        ContinuationState::Continue(next) if next == vec!["c3", "c4"]
    ));

    // Fail closed when scrolled too far (no overlapping link) -> must NOT press foreign Show More.
    let jumped_frame = Scan {
        complete: true,
        headers: vec![header(10, "Projects", true), header(40, "video_factory", false)],
        section_links: vec![(10, "unrelated-1".into())],
        more: vec![(10, element(c"foreign-more"))],
        ..Default::default()
    };
    assert!(matches!(jumped_frame.continued_project_state(&trailing), ContinuationState::Ended));

    // Fail closed when Show More belongs to a following project section, not the leading zone.
    let next_proj_more = Scan {
        complete: true,
        headers: vec![header(10, "Projects", true), header(40, "video_factory", true)],
        section_links: vec![(10, "c3".into()), (40, "v1".into())],
        more: vec![(40, element(c"video-more"))],
        ..Default::default()
    };
    assert!(matches!(next_proj_more.continued_project_state(&trailing), ContinuationState::Ended));

    // Pre-press verification for label-fallback continuation must abort and latch saw_project_links
    // as soon as any ?project= link appears in the fresh scan; UUID-matched continuation still passes.
    let frame2_with_uuid = Scan {
        complete: true,
        headers: vec![header(10, "Projects", true), header(40, "video_factory", false)],
        section_links: vec![(10, "c3".into()), (10, "c4".into())],
        project_links: vec![(Position { parent: 41, index: 1 }, None, "other-uuid".into())],
        more: vec![(10, more_btn.retain())],
        ..Default::default()
    };
    let mut saw_links = false;
    assert!(!verify_continued_more_snapshot(&frame2_with_uuid, &more_btn, &trailing, true, &mut saw_links));
    assert!(saw_links, "fresh scan with ?project= link must latch saw_project_links");
    assert!(!verify_continued_more_snapshot(&frame2, &more_btn, &trailing, true, &mut saw_links));
    let mut uuid_saw_links = true;
    assert!(verify_continued_more_snapshot(&frame2_with_uuid, &more_btn, &trailing, false, &mut uuid_saw_links));
}

#[cfg(test)]
#[test]
fn structural_sidebar_toggle_matches_only_top_left_toolbar_icon_button() {
    let icon_btn = vec![
        "agy-button".to_string(),
        "agy-button-icon-lg".to_string(),
        "rounded-lg".to_string(),
    ];
    let top_left_bar = vec![
        "absolute".to_string(),
        "left-0".to_string(),
        "top-0".to_string(),
        "flex".to_string(),
        "items-center".to_string(),
    ];
    let right_inspector_bar = vec![
        "relative".to_string(),
        "flex".to_string(),
        "items-center".to_string(),
        "gap-1".to_string(),
    ];
    assert!(super::super::is_structural_sidebar_toggle(&icon_btn, &top_left_bar));
    assert!(!super::super::is_structural_sidebar_toggle(&icon_btn, &right_inspector_bar));
    assert!(!super::super::is_structural_sidebar_toggle(&["rounded-lg".to_string()], &top_left_bar));
}
