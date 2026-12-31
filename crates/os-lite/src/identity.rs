use coding_lights_core::hosts::{
    claude_process_task_id as core_claude_process_task_id,
    codex_floor_started_at_ms as core_codex_floor_started_at_ms,
    is_valid_antigravity_process_task_id, sha256_hex,
};
use time::{Month, OffsetDateTime, Weekday};

pub const CLAUDE_PROCESS_START_RESOLUTION_MS: i64 = 1_000;

/// Bit-for-bit compatible Claude process task ID (`claude-{family}-process-{pid}-{sha256[..32]}`).
/// `started_at_ms` MUST be epoch-second-aligned UTC milliseconds (`birth_sec * 1000`).
pub fn claude_process_task_id(family: &str, pid: u32, started_at_ms: i64) -> String {
    core_claude_process_task_id(family, pid, started_at_ms)
}

/// Bit-for-bit compatible Codex process birth timestamp floor to whole seconds.
pub const fn codex_floor_started_at_ms(raw_ms: i64) -> i64 {
    core_codex_floor_started_at_ms(raw_ms)
}

/// Formats a UTC Unix epoch second into the exact single-space `lstart` identity expected by
/// Antigravity process task IDs (`Mon Jun 1 10:00:00 2026`, never double-spaced `Jun  1`).
pub fn format_macos_lstart_utc(birth_sec: i64) -> Option<String> {
    let dt = OffsetDateTime::from_unix_timestamp(birth_sec).ok()?;
    let wd = match dt.weekday() {
        Weekday::Sunday => "Sun",
        Weekday::Monday => "Mon",
        Weekday::Tuesday => "Tue",
        Weekday::Wednesday => "Wed",
        Weekday::Thursday => "Thu",
        Weekday::Friday => "Fri",
        Weekday::Saturday => "Sat",
    };
    let mon = match dt.month() {
        Month::January => "Jan",
        Month::February => "Feb",
        Month::March => "Mar",
        Month::April => "Apr",
        Month::May => "May",
        Month::June => "Jun",
        Month::July => "Jul",
        Month::August => "Aug",
        Month::September => "Sep",
        Month::October => "Oct",
        Month::November => "Nov",
        Month::December => "Dec",
    };
    Some(format!(
        "{wd} {mon} {} {:02}:{:02}:{:02} {:04}",
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.year()
    ))
}

/// Constructs a validated Antigravity desktop app process task ID matching
/// `ANTIGRAVITY_APP_TASK_ID` (`antigravity-app-process-<pid>-<lstart>`).
pub fn antigravity_process_task_id(pid: u32, start_identity: &str) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let candidate = format!("antigravity-app-process-{pid}-{start_identity}");
    is_valid_antigravity_process_task_id(&candidate).then_some(candidate)
}

/// Bit-for-bit compatible macOS Grok Build process task ID
/// (`grok-build-macos-process-{pid}-{sha256("coding-lights/macos-grok-build-process/v1\0{pid}\0{start_identity}")[..32]}`).
pub fn grok_build_process_task_id(pid: u32, start_identity: &str) -> Option<String> {
    let start_identity = start_identity.trim();
    if pid == 0 || start_identity.is_empty() || start_identity.len() > 64 {
        return None;
    }
    let payload = format!("coding-lights/macos-grok-build-process/v1\0{pid}\0{start_identity}");
    let digest = sha256_hex(payload.as_bytes());
    Some(format!("grok-build-macos-process-{pid}-{}", &digest[..32]))
}

/// Bit-for-bit compatible Codex process start token (16 lowercase hex chars).
pub fn codex_process_start_token(pid: u32, start_identity: &str, executable: &str) -> String {
    let payload = format!("coding-lights:codex-process-start:v1\0{pid}\0{start_identity}\0{executable}");
    let digest = sha256_hex(payload.as_bytes());
    digest[..16].to_owned()
}

pub fn codex_desktop_process_task_id(pid: u32, start_identity: &str, executable: &str) -> String {
    let token = codex_process_start_token(pid, start_identity, executable);
    format!("codex-desktop-process-{pid}-{token}")
}

pub fn codex_cli_process_task_id(
    pid: u32,
    terminal_tty: Option<&str>,
    start_identity: &str,
    executable: &str,
) -> String {
    let token = codex_process_start_token(pid, start_identity, executable);
    if let Some(tty) = terminal_tty.filter(|s| !s.is_empty()) {
        let slug = slugify_label(tty);
        format!("codex-cli-tty-{slug}-{token}")
    } else {
        format!("codex-cli-process-{pid}-{token}")
    }
}

pub fn slugify_label(value: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in value.trim().to_lowercase().chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "project".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Validates a Windows ISO-8601 UTC creation timestamp (`YYYY-MM-DDTHH:MM:SS(.fffffff)?Z`).
pub fn is_valid_windows_creation_identity(value: &str) -> bool {
    let s = value.trim();
    if s.len() < 20 || s.len() > 28 || !s.ends_with('Z') {
        return false;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return false;
    }
    let digit_indices = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
    if !digit_indices.iter().all(|&i| b[i].is_ascii_digit()) {
        return false;
    }
    let tail = &s[19..s.len() - 1];
    if tail.is_empty() {
        return true;
    }
    tail.starts_with('.')
        && (2..=8).contains(&tail.len())
        && tail[1..].bytes().all(|c| c.is_ascii_digit())
}

/// Formats a Windows FILETIME (100ns ticks since 1601-01-01T00:00:00Z) as ISO-8601 UTC
/// with 7 fractional digits matching PowerShell `.ToUniversalTime().ToString("O")`.
pub fn format_windows_filetime_utc(filetime_100ns: u64) -> Option<String> {
    const WINDOWS_TO_UNIX_EPOCH_100NS: u64 = 116_444_736_000_000_000;
    let unix_100ns = filetime_100ns.checked_sub(WINDOWS_TO_UNIX_EPOCH_100NS)?;
    let secs = i64::try_from(unix_100ns / 10_000_000).ok()?;
    let frac_100ns = unix_100ns % 10_000_000;
    let dt = OffsetDateTime::from_unix_timestamp(secs).ok()?;
    Some(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:07}Z",
        dt.year(),
        u8::from(dt.month()),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        frac_100ns
    ))
}

/// Bit-for-bit compatible Windows watcher process task ID (`{prefix}-{pid}-{digits}`).
pub fn windows_process_task_id(agent: &str, pid: u32, creation_identity: &str) -> Option<String> {
    if pid == 0 || !is_valid_windows_creation_identity(creation_identity) {
        return None;
    }
    let prefix = match agent {
        "codex" | "codex-desktop" => "codex-windows-process",
        "claude-code" => "claude-windows-process",
        "grok-build" => "grok-build-windows-process",
        _ => return None,
    };
    let digits: String = creation_identity
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();
    if !(14..=21).contains(&digits.len()) {
        return None;
    }
    Some(format!("{prefix}-{pid}-{digits}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use coding_lights_core::hosts::{connector_completion_id, connector_task_id};
    use serde_json::Value;
    use std::path::PathBuf;

    #[test]
    fn identity_compat_fixture_vectors_match_100_percent() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let fixture_path = manifest_dir
            .parent()
            .expect("crates/")
            .parent()
            .expect("repo root")
            .join("tests/fixtures/identity-compat.json");
        let raw = std::fs::read_to_string(&fixture_path).expect("identity-compat.json exists");
        let fixture: Value = serde_json::from_str(&raw).expect("valid json");

        for row in fixture["claude_process_ids"].as_array().unwrap() {
            let family = row["family"].as_str().unwrap();
            let pid = row["pid"].as_u64().unwrap() as u32;
            let started_at_ms = row["started_at_ms"].as_i64().unwrap();
            let expected = row["task_id"].as_str().unwrap();
            assert_eq!(claude_process_task_id(family, pid, started_at_ms), expected);
        }

        for row in fixture["codex_started_at_floor"].as_array().unwrap() {
            let raw_ms = row["raw_ms"].as_i64().unwrap();
            let floored_ms = row["floored_ms"].as_i64().unwrap();
            assert_eq!(codex_floor_started_at_ms(raw_ms), floored_ms);
        }

        for row in fixture["antigravity_process_task_ids"].as_array().unwrap() {
            let task_id = row["task_id"].as_str().unwrap();
            let valid = row["valid"].as_bool().unwrap();
            assert_eq!(is_valid_antigravity_process_task_id(task_id), valid, "{task_id}");
        }

        // Verify exact UTC lstart formatter matches vector timestamp:
        // 2026-06-01T10:00:00Z -> 1780308000 -> "Mon Jun 1 10:00:00 2026"
        assert_eq!(
            format_macos_lstart_utc(1_780_308_000).as_deref(),
            Some("Mon Jun 1 10:00:00 2026")
        );
        assert_eq!(
            antigravity_process_task_id(1234, "Mon Jun 1 10:00:00 2026").as_deref(),
            Some("antigravity-app-process-1234-Mon Jun 1 10:00:00 2026")
        );
        assert!(antigravity_process_task_id(0, "Mon Jun 1 10:00:00 2026").is_none());
        assert!(antigravity_process_task_id(1234, "Mon Jun  1 10:00:00 2026").is_none());

        for row in fixture["connector_hashes"].as_array().unwrap() {
            let id = row["id"].as_str().unwrap();
            let project_id = row["project_id"].as_str().unwrap();
            let session = row["session"].as_str().unwrap();
            let completion = row["completion"].as_str().unwrap();
            let expected_task = row["task_id"].as_str().unwrap();
            let expected_comp = row["completion_id"].as_str().unwrap();
            let task = connector_task_id(id, project_id, session);
            let comp = connector_completion_id(&task, completion);
            assert_eq!(task, expected_task);
            assert_eq!(comp, expected_comp);
        }

        // Windows FILETIME -> ISO-8601 UTC + task ID format
        // 2026-06-01T10:00:00.1234567Z
        let ft = (1_780_308_000u64 * 10_000_000 + 1_234_567) + 116_444_736_000_000_000;
        let iso = format_windows_filetime_utc(ft).unwrap();
        assert_eq!(iso, "2026-06-01T10:00:00.1234567Z");
        assert_eq!(
            windows_process_task_id("claude-code", 4242, &iso).as_deref(),
            Some("claude-windows-process-4242-202606011000001234567")
        );
    }
}
