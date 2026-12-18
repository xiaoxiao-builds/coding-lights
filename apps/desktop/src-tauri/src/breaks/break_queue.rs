//! Local reminder slots, due-time checks and atomic snooze replacement.
//! The caller owns the operation lock and the window lifecycle.
use super::{
    break_scheduler, coding_lights_app_support_dir, current_time_ms, ActiveBreakDelivery,
    BreakDeliverySourceClass, BreakMode, BREAK_TRIGGER_DELIVERY_WINDOW_MS, BREAK_TRIGGER_FILE,
    BREAK_TRIGGER_FUTURE_RECHECK_MAX, BREAK_TRIGGER_MAX_BYTES, BREAK_TRIGGER_MAX_DELAY_MS,
};
#[cfg(windows)]
use super::{get_file_information_by_handle, WindowsByHandleFileInformation};
use std::{
    fs, io::{Read, Write}, path::{Path, PathBuf}, time::{Duration, SystemTime, UNIX_EPOCH},
};

pub(super) fn read_bounded_break_trigger(reader: &mut impl Read) -> Result<Vec<u8>, ()> {
    let mut bytes = Vec::new();
    reader
        .take(BREAK_TRIGGER_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > BREAK_TRIGGER_MAX_BYTES {
        return Err(());
    }
    Ok(bytes)
}

#[cfg(unix)]
fn break_trigger_expected_owner() -> Option<u32> {
    use std::os::unix::fs::MetadataExt;

    let home = std::env::var_os("HOME")?;
    let metadata = fs::symlink_metadata(PathBuf::from(home)).ok()?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return None;
    }
    Some(metadata.uid())
}

#[cfg(not(unix))]
fn break_trigger_expected_owner() -> Option<u32> {
    None
}

fn break_trigger_metadata_is_safe(metadata: &fs::Metadata, expected_owner: Option<u32>) -> bool {
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() == 0
        || metadata.len() > BREAK_TRIGGER_MAX_BYTES
    {
        return false;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        expected_owner == Some(metadata.uid())
            && metadata.mode() & 0o777 == 0o600
            && metadata.nlink() == 1
    }

    #[cfg(not(unix))]
    {
        let _ = expected_owner;
        true
    }
}

#[cfg(unix)]
fn same_break_trigger_snapshot(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;

    left.dev() == right.dev()
        && left.ino() == right.ino()
        && left.uid() == right.uid()
        && left.mode() == right.mode()
        && left.nlink() == right.nlink()
        && left.len() == right.len()
        && left.mtime() == right.mtime()
        && left.mtime_nsec() == right.mtime_nsec()
        && left.ctime() == right.ctime()
        && left.ctime_nsec() == right.ctime_nsec()
}

#[cfg(not(unix))]
fn same_break_trigger_snapshot(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    left.len() == right.len() && left.modified().ok() == right.modified().ok()
}

pub(super) fn read_break_trigger_once(path: &Path) -> Result<Option<String>, ()> {
    let direct = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let expected_owner = break_trigger_expected_owner();
    if !break_trigger_metadata_is_safe(&direct, expected_owner) {
        return Err(());
    }

    let mut file = fs::File::open(path).map_err(|_| ())?;
    let opened = file.metadata().map_err(|_| ())?;
    if !break_trigger_metadata_is_safe(&opened, expected_owner)
        || !same_break_trigger_snapshot(&direct, &opened)
    {
        return Err(());
    }

    let bytes = read_bounded_break_trigger(&mut file)?;
    let after = file.metadata().map_err(|_| ())?;
    let live = fs::symlink_metadata(path).map_err(|_| ())?;
    if !break_trigger_metadata_is_safe(&after, expected_owner)
        || !same_break_trigger_snapshot(&opened, &after)
        || !break_trigger_metadata_is_safe(&live, expected_owner)
        || !same_break_trigger_snapshot(&after, &live)
    {
        return Err(());
    }

    String::from_utf8(bytes).map(Some).map_err(|_| ())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BreakTriggerTiming {
    Future,
    Deliver,
    Drop,
}

pub(super) fn trigger_delivery_window(value: &serde_json::Value) -> u64 {
    let dance_slot = || value["createdAtMs"].as_u64()
        .and_then(break_scheduler::LocalClock::at)
        .is_some_and(|clock| u64::from(clock.minute) == value["slotMinute"].as_u64().unwrap_or(1200) && clock.millis_in_minute == 0
            && Some(clock.date.as_str()) == value["dateKey"].as_str());
    if value["source"] == "ui-autostart" && value["mode"] == "dance" && dance_slot() {
        break_scheduler::DANCE_WINDOW_MS
    } else { BREAK_TRIGGER_DELIVERY_WINDOW_MS }
}

pub(super) fn classify_break_trigger_timing(value: &serde_json::Value, now_ms: u64) -> BreakTriggerTiming {
    let Some(fields) = value.as_object() else {
        return BreakTriggerTiming::Drop;
    };
    if fields.keys().any(|field| {
        !matches!(
            field.as_str(),
            "dateKey" | "createdAtMs" | "deferUntilMs" | "source" | "mode" | "slotMinute"
        )
    }) {
        return BreakTriggerTiming::Drop;
    }
    if BreakMode::from_trigger(value).is_none() { return BreakTriggerTiming::Drop; }
    let Some(source) = value.get("source").and_then(|source| source.as_str()) else {
        return BreakTriggerTiming::Drop;
    };
    if !matches!(source, "ui-autostart" | "ui-delay") {
        return BreakTriggerTiming::Drop;
    }
    let Some(created_at_ms) = value
        .get("createdAtMs")
        .and_then(|created_at_ms| created_at_ms.as_u64())
        .filter(|created_at_ms| *created_at_ms > 0)
    else {
        return BreakTriggerTiming::Drop;
    };
    let date_key = match value.get("dateKey") {
        None => None,
        Some(value) => match value.as_str() {
            Some(date_key)
                if date_key.len() == 10
                    && date_key
                        .chars()
                        .all(|character| character.is_ascii_digit() || character == '-') =>
            {
                Some(date_key)
            }
            _ => return BreakTriggerTiming::Drop,
        },
    };
    if fields.contains_key("slotMinute")
        && (source != "ui-autostart" || value["slotMinute"].as_u64().is_none_or(|m| m >= 1440))
    {
        return BreakTriggerTiming::Drop;
    }
    if source == "ui-autostart" && date_key.is_none() {
        return BreakTriggerTiming::Drop;
    }

    let defer_until_ms = value
        .get("deferUntilMs")
        .and_then(|defer_until_ms| defer_until_ms.as_u64())
        .unwrap_or(0);
    if source == "ui-delay" {
        if created_at_ms > now_ms
            || defer_until_ms <= created_at_ms
            || defer_until_ms - created_at_ms > BREAK_TRIGGER_MAX_DELAY_MS
        {
            return BreakTriggerTiming::Drop;
        }
        if now_ms < defer_until_ms {
            return BreakTriggerTiming::Future;
        }
        return if now_ms - defer_until_ms <= BREAK_TRIGGER_DELIVERY_WINDOW_MS {
            BreakTriggerTiming::Deliver
        } else {
            BreakTriggerTiming::Drop
        };
    }
    if defer_until_ms != 0 || created_at_ms > now_ms {
        return BreakTriggerTiming::Drop;
    }
    if now_ms - created_at_ms <= trigger_delivery_window(value) {
        BreakTriggerTiming::Deliver
    } else {
        BreakTriggerTiming::Drop
    }
}

#[cfg(unix)]
fn break_trigger_metadata_identity(metadata: &fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;

    format!(
        "{}:{}:{}:{}:{}:{}:{}:{}",
        metadata.dev(),
        metadata.ino(),
        metadata.uid(),
        metadata.mode(),
        metadata.nlink(),
        metadata.len(),
        metadata.mtime(),
        metadata.mtime_nsec()
    )
}

#[cfg(not(unix))]
fn break_trigger_metadata_identity(metadata: &fs::Metadata) -> String {
    format!(
        "{}:{:?}:{:?}",
        metadata.len(),
        metadata.modified().ok(),
        metadata.file_type()
    )
}

pub(super) fn break_trigger_path_identity(path: &Path) -> Option<String> {
    fs::symlink_metadata(path)
        .ok()
        .map(|metadata| break_trigger_metadata_identity(&metadata))
}

pub(super) fn remove_break_trigger_if_identity_matches(
    path: &Path,
    observed_identity: &str,
) -> Result<bool, String> {
    let live = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(error) => return Err(error.to_string()),
    };
    if break_trigger_metadata_identity(&live) != observed_identity {
        return Ok(false);
    }
    remove_break_trigger_at(path).map(|()| true)
}

fn consume_break_trigger_once(
    path: &Path,
    observed_identity: &str,
    quarantined_identity: &mut Option<String>,
) -> bool {
    match remove_break_trigger_if_identity_matches(path, observed_identity) {
        Ok(true) => {
            *quarantined_identity = None;
            true
        }
        Ok(false) => {
            // A newer one-shot trigger replaced the observed file. Leave it for
            // the next pass instead of consuming an event we did not inspect.
            *quarantined_identity = None;
            false
        }
        Err(_) => {
            *quarantined_identity = Some(observed_identity.to_string());
            false
        }
    }
}

pub(super) fn claim_break_trigger_for_delivery(
    path: &Path,
    observed_identity: &str,
    value: &serde_json::Value,
    quarantined_identity: &mut Option<String>,
) -> Option<ActiveBreakDelivery> {
    let delivery = ActiveBreakDelivery::from_trigger(value)?;
    let live = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            *quarantined_identity = None;
            return None;
        }
        Err(_) => {
            *quarantined_identity = Some(observed_identity.to_string());
            return None;
        }
    };
    if break_trigger_metadata_identity(&live) != observed_identity {
        *quarantined_identity = None;
        return None;
    }
    match fs::remove_file(path) {
        Ok(()) => {
            *quarantined_identity = None;
            Some(delivery)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            *quarantined_identity = None;
            None
        }
        Err(_) => {
            *quarantined_identity = Some(observed_identity.to_string());
            None
        }
    }
}

pub(super) fn future_break_trigger_poll_delay(value: &serde_json::Value, now_ms: u64) -> Duration {
    let remaining_ms = value
        .get("deferUntilMs")
        .and_then(|defer_until_ms| defer_until_ms.as_u64())
        .unwrap_or(now_ms)
        .saturating_sub(now_ms);
    Duration::from_millis(
        remaining_ms
            .max(250)
            .min(BREAK_TRIGGER_FUTURE_RECHECK_MAX.as_millis() as u64),
    )
}

#[derive(Default)]
pub(super) struct TriggerReader {
    quarantined_identity: Option<String>,
    cached_trigger: Option<(String, serde_json::Value)>,
    admitted_snooze: bool,
}

impl TriggerReader {
    pub(super) fn poll(&mut self, path: &Path, now: u64, started: u64, idle: bool,
            next_poll_delay: &mut Duration) -> Option<ActiveBreakDelivery> {
        let Some(identity) = break_trigger_path_identity(path) else {
            *self = Self::default();
            return None;
        };
        if self.quarantined_identity.as_ref() == Some(&identity) { return None; }
        if self.cached_trigger.as_ref().is_none_or(|(old, _)| *old != identity) {
            self.admitted_snooze = false;
            let body = match read_break_trigger_once(path) {
                Ok(Some(body)) => body,
                Ok(None) => return None,
                Err(()) => { self.quarantined_identity = Some(identity); return None; }
            };
            let Ok(value) = serde_json::from_str(&body) else {
                consume_break_trigger_once(path, &identity, &mut self.quarantined_identity);
                return None;
            };
            self.cached_trigger = Some((identity.clone(), value));
        }
        let (_, value) = self.cached_trigger.as_ref()?;
        // A user snooze observed inside its two-minute window has arrived.
        // Keep that exact identity while another window occupies the surface.
        let timing = if self.admitted_snooze { BreakTriggerTiming::Deliver }
            else { classify_break_trigger_timing(value, now) };
        match timing {
            BreakTriggerTiming::Future => {
                *next_poll_delay = (*next_poll_delay).min(future_break_trigger_poll_delay(value, now));
                return None;
            }
            BreakTriggerTiming::Deliver if !(value["source"] == "ui-autostart"
                && (value["createdAtMs"].as_u64()? <= started
                    || is_stale_break_trigger_date(value["dateKey"].as_str()))) => {
                if !idle {
                    self.admitted_snooze = value["source"] == "ui-delay";
                    return None;
                }
                let mut delivery = claim_break_trigger_for_delivery(path, &identity, value, &mut self.quarantined_identity)?;
                // A scheduled dance includes a WebView readiness budget even
                // when the last wake poll landed exactly at the end of the hour.
                if self.admitted_snooze || (delivery.mode == BreakMode::Dance && delivery.source_class == BreakDeliverySourceClass::Scheduled) {
                    delivery.deadline_ms = delivery.deadline_ms.max(now.saturating_add(BREAK_TRIGGER_DELIVERY_WINDOW_MS));
                }
                return Some(delivery);
            }
            _ => { consume_break_trigger_once(path, &identity, &mut self.quarantined_identity); }
        }
        self.cached_trigger = None;
        None
    }
}

pub(super) fn break_slot_path(dir: &Path, mode: BreakMode) -> PathBuf {
    dir.join(if mode == BreakMode::Dance { "break-dance-trigger.json" } else { "break-relax-trigger.json" })
}

pub(super) fn dance_due(dir: &Path, now: u64) -> bool {
    [break_slot_path(dir, BreakMode::Dance), dir.join(BREAK_TRIGGER_FILE)].iter().any(|path|
        read_break_trigger_once(path).ok().flatten()
            .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
            .is_some_and(|value| BreakMode::from_trigger(&value) == Some(BreakMode::Dance)
                && classify_break_trigger_timing(&value, now) == BreakTriggerTiming::Deliver))
}

pub(super) fn has_pending_snooze(path: &Path, mode: BreakMode, now: u64) -> bool {
    read_break_trigger_once(path).ok().flatten()
        .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
        .is_some_and(|value| value["source"] == "ui-delay" && BreakMode::from_trigger(&value) == Some(mode)
            && classify_break_trigger_timing(&value, now) != BreakTriggerTiming::Drop)
}

fn local_date_key() -> Option<String> {
    Some(break_scheduler::LocalClock::at(current_time_ms())?.date)
}

fn is_stale_break_trigger_date(date_key: Option<&str>) -> bool {
    match (date_key, local_date_key()) {
        (Some(trigger_date_key), Some(current_date_key)) => trigger_date_key != current_date_key,
        _ => false,
    }
}

pub(super) struct SnoozeCommit {
    path: PathBuf,
    identity: Option<String>,
    previous: Option<String>,
}

impl SnoozeCommit {
    pub(super) fn rollback(self) -> Result<(), String> {
        let identity = self.identity.ok_or("无法验证本次延后记录")?;
        if let Some(previous) = self.previous {
            write_break_trigger_noclobber_with(&self.path, &previous, |temporary, target| {
                if break_trigger_path_identity(target).as_deref() != Some(identity.as_str()) {
                    return Err(std::io::Error::other("延后记录已变化"));
                }
                fs::rename(temporary, target)
            }).map_err(|e| e.to_string())?;
        } else if !remove_break_trigger_if_identity_matches(&self.path, &identity)? {
            return Err("延后记录已变化".into());
        }
        Ok(())
    }
}

pub(super) fn write_delayed_break_trigger(created_at_ms: u64, defer_until_ms: u64, mode: BreakMode) -> Result<SnoozeCommit, String> {
    let dir = coding_lights_app_support_dir()?;
    let legacy = dir.join(BREAK_TRIGGER_FILE);
    let path = if has_pending_snooze(&legacy, mode, created_at_ms) { legacy } else { break_slot_path(&dir, mode) };
    let body = serde_json::json!({"createdAtMs": created_at_ms, "deferUntilMs": defer_until_ms,
        "source": "ui-delay", "mode": mode}).to_string();
    replace_snooze(&path, mode, &body)
}

// Only called under the trigger operation lock. For an existing record, prepare
// and fsync the replacement before verifying ownership and committing the rename.
pub(super) fn replace_snooze(path: &Path, mode: BreakMode, body: &str) -> Result<SnoozeCommit, String> {
    let identity = break_trigger_path_identity(path);
    let previous = read_break_trigger_once(path).map_err(|_| "无法验证已有提醒")?;
    let committed = if let Some(old) = &previous {
        let value = serde_json::from_str::<serde_json::Value>(old).map_err(|_| "已有提醒无效")?;
        if value["source"] != "ui-delay" || BreakMode::from_trigger(&value) != Some(mode)
            || classify_break_trigger_timing(&value, value["createdAtMs"].as_u64().unwrap_or(0)) != BreakTriggerTiming::Future {
            return Err("另一项提醒正在交付".into());
        }
        write_break_trigger_noclobber_with(path, body, |temporary, target| {
            if identity.is_none() || break_trigger_path_identity(target) != identity {
                return Err(std::io::Error::other("已有提醒已变化"));
            }
            fs::rename(temporary, target)
        })
    } else { write_break_trigger_noclobber_at(path, body) }.map_err(|e| e.to_string())?;
    Ok(SnoozeCommit { path: path.into(), identity: committed, previous })
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn renamex_np(from: *const std::ffi::c_char, to: *const std::ffi::c_char, flags: u32) -> i32;
}

#[cfg(target_os = "linux")]
unsafe extern "C" {
    fn renameat2(
        from_dir: i32,
        from: *const std::ffi::c_char,
        to_dir: i32,
        to: *const std::ffi::c_char,
        flags: u32,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    #[link_name = "MoveFileW"]
    fn move_file_without_replace(from: *const u16, to: *const u16) -> i32;
}

pub(super) fn rename_break_trigger_noclobber(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.parent() != to.parent() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "break publication must remain in the same directory",
        ));
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::ffi::OsStrExt;
        let from = std::ffi::CString::new(from.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid source path"))?;
        let to = std::ffi::CString::new(to.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid target path"))?;
        // SAFETY: both paths are live NUL-terminated strings. The only flag
        // requests no replacement; unsupported kernels/filesystems fail closed.
        #[cfg(target_os = "macos")]
        let status = unsafe { renamex_np(from.as_ptr(), to.as_ptr(), 0x0000_0004) }; // RENAME_EXCL
        #[cfg(target_os = "linux")]
        let status = unsafe { renameat2(-100, from.as_ptr(), -100, to.as_ptr(), 1) }; // AT_FDCWD, RENAME_NOREPLACE
        if status != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        if from[..from.len() - 1].contains(&0) || to[..to.len() - 1].contains(&0) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid publication path",
            ));
        }
        // SAFETY: the UTF-16 buffers remain live and NUL-terminated. MoveFileW
        // rejects an existing target; the caller closed the write handle first.
        if unsafe { move_file_without_replace(from.as_ptr(), to.as_ptr()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "no safe no-clobber break publication primitive is available",
    ))
}

pub(super) fn break_publication_file_object(file: &fs::File) -> std::io::Result<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        Ok((metadata.dev(), metadata.ino()))
    }
    #[cfg(windows)]
    {
        use std::mem::MaybeUninit;
        use std::os::windows::io::AsRawHandle;
        let mut information = MaybeUninit::<WindowsByHandleFileInformation>::uninit();
        // SAFETY: the handle remains open and the buffer is initialized on success.
        if unsafe { get_file_information_by_handle(file.as_raw_handle(), information.as_mut_ptr()) }
            == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let information = unsafe { information.assume_init() };
        Ok((
            u64::from(information.volume_serial_number),
            (u64::from(information.file_index_high) << 32) | u64::from(information.file_index_low),
        ))
    }
    #[cfg(not(any(unix, windows)))]
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "file identity is unavailable",
    ))
}

fn committed_break_publication_identity(path: &Path, object: (u64, u64)) -> Option<String> {
    let direct = fs::symlink_metadata(path).ok()?;
    if !break_trigger_metadata_is_safe(&direct, break_trigger_expected_owner()) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    if break_publication_file_object(&file).ok()? != object {
        return None;
    }
    let opened = file.metadata().ok()?;
    let live = fs::symlink_metadata(path).ok()?;
    if !same_break_trigger_snapshot(&direct, &opened) || !same_break_trigger_snapshot(&opened, &live) {
        return None;
    }
    Some(break_trigger_metadata_identity(&live))
}

pub(super) fn write_break_trigger_noclobber_at(path: &Path, body: &str) -> std::io::Result<Option<String>> {
    write_break_trigger_noclobber_with(path, body, rename_break_trigger_noclobber)
}

pub(super) fn write_break_trigger_noclobber_with(
    path: &Path,
    body: &str,
    publish: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<Option<String>> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("break trigger path has no parent"))?;
    fs::create_dir_all(parent)?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    // Only the atomic exclusive rename publishes this private file.
    let temporary_path = parent.join(format!(
        ".break-trigger.delay.{}.{}.tmp",
        std::process::id(),
        nonce
    ));
    let mut owns_temporary = false;
    let result = (|| -> std::io::Result<Option<String>> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary_path)?;
        owns_temporary = true;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(body.as_bytes())?;
        file.sync_all()?;
        let object = break_publication_file_object(&file)?;
        drop(file);
        publish(&temporary_path, path)?;
        // The native no-clobber rename is the commit point. Rename may update
        // ctime, so obtain rollback identity afterwards. A post-commit read or
        // directory-sync failure must not turn a committed snooze into a retry.
        let identity = committed_break_publication_identity(path, object);
        if let Ok(directory) = fs::File::open(parent) {
            let _ = directory.sync_all();
        }
        Ok(identity)
    })();
    if result.is_err() && owns_temporary {
        let _ = fs::remove_file(&temporary_path);
    }
    result
}

#[cfg(test)]
pub(super) fn write_private_control_file_atomically(path: &Path, body: &str) -> Result<String, String> {
    let parent = path
        .parent()
        .ok_or_else(|| "break trigger path has no parent".to_string())?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "private control file name is invalid".to_string())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let temporary_path = parent.join(format!(".{file_name}.{}.{}.tmp", std::process::id(), nonce));

    let result = (|| -> Result<String, String> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&temporary_path)
            .map_err(|error| error.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|error| error.to_string())?;
        }
        file.write_all(body.as_bytes())
            .map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        let identity = file
            .metadata()
            .map(|metadata| break_trigger_metadata_identity(&metadata))
            .map_err(|error| error.to_string())?;
        fs::rename(&temporary_path, path).map_err(|error| error.to_string())?;
        let live_identity = break_trigger_path_identity(path)
            .ok_or_else(|| "committed private control file is unavailable".to_string())?;
        if live_identity != identity {
            return Err("committed private control file was replaced concurrently".to_string());
        }
        // Rename plus the exact identity check is the commit point. A parent
        // directory sync is attempted for crash durability, but an unsupported
        // or failed directory fsync must not make the caller retry a control
        // action whose complete target is already live.
        if let Ok(directory) = fs::File::open(parent) {
            let _ = directory.sync_all();
        }
        Ok(live_identity)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temporary_path);
    }
    result
}

fn remove_break_trigger_at(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}
