//! A deep link requests navigation. A fresh route from the focused desktop
//! process can prove which thread it opened. Never inspect page text or tabs.
use super::*;
use crate::jump::validated_thread_id;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::PathBuf;

const ROUTE: &str = " info [electron-message-handler] IAB_LIFECYCLE received browser sidebar owner sync ";
const TAIL: u64 = 128 * 1024;
const OWNER_SCAN_LIMIT: u64 = 16 * 1024 * 1024;
type WindowOwner = (u32, u32);

#[derive(serde::Serialize)]
pub(in crate::jump) struct Route {
    pub(in crate::jump) id: String,
    pub(in crate::jump) observed_at: String,
}

// Only the latest owner is relevant, even if it is unrelated, malformed or
// no longer in a local thread. Never search backwards for a requested ID.
fn latest_route(bytes: &[u8], truncated: bool) -> Option<(Route, WindowOwner)> {
    if !bytes.ends_with(b"\n") { return None; }
    let bytes = if truncated { &bytes[bytes.iter().position(|&b| b == b'\n')? + 1..] } else { bytes };
    let mut records = bytes.rsplit(|&byte| byte == b'\n')
        .filter(|line| line.get(24..).is_some_and(|rest| rest.starts_with(ROUTE.as_bytes())));
    let line = records.next()?;
    let (time, fields) = route_fields(line)?;
    // A second window may have closed between the sync and the foreground
    // check. Do not attribute a mixed window history to the survivor.
    let owner = window_owner(fields)?;
    for prior in records {
        let (_, fields) = route_fields(prior)?;
        if window_owner(fields)? != owner { return None; }
    }
    let mut routes = fields.split_ascii_whitespace().filter_map(|field| field.strip_prefix("ownerRoutePath="));
    let thread = routes.next()?.strip_prefix("/local/")?;
    if routes.next().is_some() { return None; }
    let id = validated_thread_id(Some(thread)).ok()?;
    Some((Route { id, observed_at: time.to_owned() }, owner))
}

fn route_fields(line: &[u8]) -> Option<(&str, &str)> {
    if line.len() > 2048 { return None; }
    let (time, fields) = std::str::from_utf8(line).ok()?.split_once(ROUTE)?;
    (time.len() == 24 && time.ends_with('Z')).then_some((time, fields))
}

fn window_owner(fields: &str) -> Option<WindowOwner> {
    let number = |key: &str| {
        let mut values = fields.split_ascii_whitespace().filter_map(|field| field.strip_prefix(key));
        let id = values.next()?.parse::<u32>().ok()?;
        (id > 0 && values.next().is_none()).then_some(id)
    };
    Some((number("windowId=")?, number("originWebContentsId=")?))
}

fn daily_directory(ms: u64) -> Option<PathBuf> {
    let seconds = libc::time_t::try_from(ms / 1000).ok()?;
    let mut local = std::mem::MaybeUninit::uninit();
    // SAFETY: localtime_r writes only caller-owned storage on success.
    let date = unsafe {
        if libc::localtime_r(&seconds, local.as_mut_ptr()).is_null() { return None; }
        local.assume_init()
    };
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let day = home.join("Library/Logs/com.openai.codex").join(format!("{:04}/{:02}/{:02}",
        date.tm_year + 1900, date.tm_mon + 1, date.tm_mday));
    (day.is_absolute() && day.canonicalize().ok()? == day).then_some(day)
}

fn main_log_name(name: &str, pid: i32) -> bool {
    let Some(name) = name.strip_prefix("codex-desktop-").and_then(|n| n.strip_suffix(".log")) else { return false };
    let Some((instance, suffix)) = name.split_once(&format!("-{pid}-t0-i1-")) else { return false };
    let Some((stamp, part)) = suffix.split_once('-') else { return false };
    validated_thread_id(Some(instance)).is_ok() && stamp.len() == 6 && !part.is_empty()
        && stamp.bytes().chain(part.bytes()).all(|b| b.is_ascii_digit())
}

// Outside the recent tail, inspect only window identity, never route IDs.
// A first window can have fallen out of the tail while a second one closed.
fn verify_owner(mut file: impl Read, length: u64, owner: WindowOwner) -> Option<()> {
    if length > OWNER_SCAN_LIMIT { return None; }
    let mut buf = [0u8; 32 * 1024];
    let mut pending = Vec::new();
    let mut remaining = length;
    while remaining > 0 {
        let len = remaining.min(buf.len() as u64) as usize;
        file.read_exact(&mut buf[..len]).ok()?;
        remaining -= len as u64;
        let mut chunk = &buf[..len];
        while let Some(end) = chunk.iter().position(|&byte| byte == b'\n') {
            pending.extend_from_slice(&chunk[..end]);
            if pending.get(24..).is_some_and(|rest| rest.starts_with(ROUTE.as_bytes())) {
                let (_, fields) = route_fields(&pending)?;
                if window_owner(fields)? != owner { return None; }
            }
            pending.clear();
            chunk = &chunk[end + 1..];
        }
        pending.extend_from_slice(chunk);
        if pending.len() > TAIL as usize { return None; }
    }
    pending.is_empty().then_some(())
}

fn latest_owner(pid: i32, candidates: &[String]) -> Option<Route> {
    let now = crate::current_time_ms();
    let mut newest = None;
    // A running desktop may still be appending to the previous day’s file.
    for time in [now, now.saturating_sub(86_400_000)] {
        let Some(directory) = daily_directory(time) else { continue };
        for (index, entry) in fs::read_dir(directory).ok()?.enumerate() {
            if index >= 256 { return None; }
            let entry = entry.ok()?;
            if !main_log_name(entry.file_name().to_str()?, pid) { continue; }
            let meta = entry.path().symlink_metadata().ok()?;
            if !meta.is_file() || meta.nlink() != 1 || meta.uid() != unsafe { libc::geteuid() } { return None; }
            let changed = meta.modified().ok()?;
            if newest.as_ref().is_some_and(|(at, _, _)| *at > changed) { continue; }
            newest = Some((changed, entry.path(), meta));
        }
    }
    let (changed, path, meta) = newest?;
    if changed.elapsed().ok()? > Duration::from_secs(12) { return None; }
    let mut file = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(&path).ok()?;
    let same = |m: fs::Metadata| m.is_file() && m.dev() == meta.dev() && m.ino() == meta.ino()
        && m.nlink() == 1 && m.len() == meta.len() && m.modified().ok() == Some(changed);
    if !same(file.metadata().ok()?) { return None; }
    let offset = meta.len().saturating_sub(TAIL);
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = Vec::new();
    (&mut file).take(TAIL).read_to_end(&mut bytes).ok()?;
    let (route, owner) = latest_route(&bytes, offset > 0)?;
    if !candidates.contains(&route.id) { return None; }
    if offset > 0 {
        file.seek(SeekFrom::Start(0)).ok()?;
        verify_owner(&mut file, meta.len(), owner)?;
    }
    if !same(path.symlink_metadata().ok()?) { return None; }
    Some(route)
}

fn focused_only_window(app: &OwnedCf, names: &AxNames, budget: &SearchBudget) -> Option<OwnedCf> {
    let focused = focused_window(budget.deadline, app, names)?;
    let (windows, complete) = element_list(budget, app, &names.windows, 1);
    (complete && windows.len() == 1 && same_element(&focused, &windows[0])).then_some(focused)
}

pub(in crate::jump) fn visible_route(candidates: &[String]) -> Option<Route> {
    let bundle = "com.openai.codex";
    let pid = frontmost_app_pid(bundle)?;
    if !crate::runtime_config::load_runtime_config().codex_session_access_enabled { return None; }
    // SAFETY: no prompt. Only the active process and its focused window are inspected.
    if unsafe { AXIsProcessTrustedWithOptions(ptr::null()) } == 0 { return None; }
    let app = OwnedCf::from_owned(unsafe { AXUIElementCreateApplication(pid) })?;
    let names = AxNames::new()?;
    let budget = SearchBudget { deadline: Instant::now() + Duration::from_millis(300), remaining: 0 };
    let window = focused_only_window(&app, &names, &budget)?;
    let route = latest_owner(pid, candidates)?;
    if frontmost_app_pid(bundle) != Some(pid)
        || !same_element(&window, &focused_only_window(&app, &names, &budget)?) { return None; }
    Some(route)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_is_the_latest_local_thread_not_a_background_request_or_old_match() {
        let id = "12345678-1234-4000-8000-000000000001";
        let event = |path: &str| format!("2026-01-01T01:00:01.001Z{ROUTE}originWebContentsId=1 ownerRoutePath={path} windowId=1\n");
        let first = event(&format!("/local/{id}"));
        assert_eq!(latest_route(first.as_bytes(), false).unwrap().0.id, id);
        assert!(latest_route(first.as_bytes(), true).is_none());
        let other_window = first.replace("windowId=1", "windowId=2");
        assert!(latest_route(format!("{first}{other_window}").as_bytes(), false).is_none());
        let rotated = format!("{first}{}{other_window}", "\n".repeat(TAIL as usize));
        assert!(verify_owner(rotated.as_bytes(), rotated.len() as u64, (2, 1)).is_none());
        assert!(verify_owner(first.as_bytes(), first.len() as u64, (1, 1)).is_some());
        let next = event("/local/12345678-1234-4000-8000-000000000002");
        assert!(latest_route(format!("{first}{next}").as_bytes(), false).unwrap().0.id.ends_with('2'));
        for path in ["/", "/local/other", "/local/../../bad", "/local/", "/remote/test"] {
            assert!(latest_route(format!("{first}{}", event(path)).as_bytes(), false).is_none());
        }
        assert!(latest_route(format!("{first}unfinished").as_bytes(), false).is_none());
        assert!(latest_route(event(&format!("/local/{id} ownerRoutePath=/local/{id}")).as_bytes(), false).is_none());
        assert!(latest_route(format!("2026-01-01T01:00:01.001Z info [AppServerConnection] response_routed conversationId={id} method=thread/read\n").as_bytes(), false).is_none());
        assert!(main_log_name(&format!("codex-desktop-{id}-123-t0-i1-123456-0.log"), 123));
        assert!(!main_log_name(&format!("codex-desktop-{id}-123-t0-i1-123456-0.log"), 23));
    }
}
