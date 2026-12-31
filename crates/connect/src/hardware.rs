use crate::http_client::loopback_request;
use coding_lights_os_lite::private_files::{read_access_token_file, ACCESS_TOKEN_FILE_NAME};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_stop_signal(_sig: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

/// Installs async-signal-safe SIGINT/SIGTERM handlers so hardware streams
/// fail dark promptly and exit cleanly when interrupted.
pub fn install_signal_handlers() {
    STOP_REQUESTED.store(false, Ordering::SeqCst);
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGINT, handle_stop_signal as *const () as libc::sighandler_t);
        libc::signal(libc::SIGTERM, handle_stop_signal as *const () as libc::sighandler_t);
    }
}

pub fn stop_requested() -> bool {
    STOP_REQUESTED.load(Ordering::SeqCst)
}

fn sleep_interruptible(duration: Duration) {
    let deadline = std::time::Instant::now() + duration;
    while !stop_requested() {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        let step = (deadline - now).min(Duration::from_millis(20));
        std::thread::sleep(step);
    }
}

pub const HARDWARE_INTERVAL_MS: u64 = 1_000;
pub const HARDWARE_LIFETIME_MS: i64 = 3_000;
pub const HARDWARE_READ_TIMEOUT: Duration = Duration::from_millis(750);
pub const HARDWARE_MAX_RESPONSE_BYTES: usize = 1024;
pub const HARDWARE_SIMULATION: [&str; 6] = ["green", "yellow", "red", "offline", "green", "offline"];
pub const HARDWARE_GUIDE_MD: &str = include_str!("../../../docs/HARDWARE.md");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HardwareFrame {
    pub version: u32,
    pub simulated: bool,
    pub signal: String,
    pub expires_at_ms: i64,
}

pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Reads the live global color signal from the local Coding Lights HTTP server.
/// Missing credentials, timeouts, crashes, non-200 status, or bad replies ALL return `"offline"`
/// so external hardware NEVER displays a stale green light!
pub fn read_signal(support: &Path, port: u16) -> String {
    if port == 0 {
        return "offline".to_owned();
    }
    let Ok(token) = read_access_token_file(&support.join(ACCESS_TOKEN_FILE_NAME)) else {
        return "offline".to_owned();
    };
    let Ok(reply) = loopback_request(
        "GET",
        port,
        "/global-color",
        &token,
        None,
        HARDWARE_READ_TIMEOUT,
        HARDWARE_MAX_RESPONSE_BYTES,
    ) else {
        return "offline".to_owned();
    };
    if reply.status != 200 {
        return "offline".to_owned();
    }
    let Ok(json) = serde_json::from_slice::<Value>(&reply.body) else {
        return "offline".to_owned();
    };
    if json.get("ok").and_then(Value::as_bool) != Some(true) {
        return "offline".to_owned();
    }
    match json
        .get("data")
        .and_then(|d| d.get("color"))
        .and_then(Value::as_str)
    {
        Some(c @ ("green" | "yellow" | "red")) => c.to_owned(),
        _ => "offline".to_owned(),
    }
}

pub fn build_frame(simulated: bool, raw_signal: String, start_ms: i64, now_ms: i64) -> HardwareFrame {
    let expires_at_ms = start_ms + HARDWARE_LIFETIME_MS;
    let signal = if now_ms < start_ms || now_ms >= expires_at_ms {
        "offline".to_owned()
    } else {
        raw_signal
    };
    HardwareFrame {
        version: 1,
        simulated,
        signal,
        expires_at_ms,
    }
}

pub fn run_simulate<W: Write>(out: &mut W, delay_between_frames: Duration) -> io::Result<()> {
    for (idx, &sig) in HARDWARE_SIMULATION.iter().enumerate() {
        if stop_requested() {
            break;
        }
        let start = now_unix_ms();
        let frame = build_frame(true, sig.to_owned(), start, now_unix_ms());
        serde_json::to_writer(&mut *out, &frame).map_err(io::Error::other)?;
        out.write_all(b"\n")?;
        out.flush()?;
        if idx + 1 < HARDWARE_SIMULATION.len() && !delay_between_frames.is_zero() {
            sleep_interruptible(delay_between_frames);
        }
    }
    Ok(())
}

pub fn run_watch<W: Write>(support: &Path, port: u16, out: &mut W, max_frames: Option<usize>) -> io::Result<()> {
    let mut emitted = 0usize;
    while !stop_requested() {
        let start = now_unix_ms();
        let sig = read_signal(support, port);
        let now = now_unix_ms();
        let frame = build_frame(false, sig, start, now);
        serde_json::to_writer(&mut *out, &frame).map_err(io::Error::other)?;
        out.write_all(b"\n")?;
        out.flush()?;
        emitted += 1;
        if max_frames.is_some_and(|m| emitted >= m) {
            return Ok(());
        }
        let elapsed = (now_unix_ms() - start).max(0) as u64;
        if elapsed < HARDWARE_INTERVAL_MS {
            sleep_interruptible(Duration::from_millis(HARDWARE_INTERVAL_MS - elapsed));
        }
    }
    if stop_requested() {
        let now = now_unix_ms();
        let frame = build_frame(false, "offline".to_owned(), now, now);
        serde_json::to_writer(&mut *out, &frame).map_err(io::Error::other)?;
        out.write_all(b"\n")?;
        out.flush()?;
    }
    Ok(())
}

pub fn receive_hardware_line(line: &str, now_ms: i64) -> Option<(String, bool, i64)> {
    let frame: HardwareFrame = serde_json::from_str(line).ok()?;
    let remaining = frame.expires_at_ms - now_ms;
    if frame.version == 1
        && remaining > 0
        && remaining <= HARDWARE_LIFETIME_MS
        && matches!(frame.signal.as_str(), "green" | "yellow" | "red")
    {
        Some((frame.signal, frame.simulated, remaining))
    } else {
        None
    }
}

pub fn display_preview_line<W: Write>(out: &mut W, frame: Option<(&str, bool)>) -> io::Result<()> {
    match frame {
        None => writeln!(out, "○ ○ ○  off"),
        Some((sig, sim)) => {
            let lights = match sig {
                "green" => "○ ○ ●",
                "yellow" => "○ ● ○",
                "red" => "● ○ ○",
                _ => "○ ○ ○",
            };
            let mode = if sim { "(simulation)" } else { "(live)" };
            writeln!(out, "{lights} {sig} {mode}")
        }
    }
}

/// Live hardware preview with real expiry timer:
/// If the producer stops emitting frames while the pipe stays open, automatically extinguishes
/// the indicator (`○ ○ ○  off`) as soon as `expires_at_ms` elapses!
pub fn run_preview_live<R: BufRead + Send + 'static, W: Write>(
    input: R,
    out: &mut W,
) -> io::Result<()> {
    use std::sync::mpsc::{self, RecvTimeoutError};

    display_preview_line(out, None)?;
    let (tx, rx) = mpsc::channel::<io::Result<String>>();
    std::thread::spawn(move || {
        for line in input.lines() {
            if tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut active_expires_at_ms: Option<i64> = None;
    while !stop_requested() {
        let next = if let Some(exp_ms) = active_expires_at_ms {
            let wait_ms = ((exp_ms - now_unix_ms()).max(0) as u64).min(50);
            match rx.recv_timeout(Duration::from_millis(wait_ms)) {
                Ok(line_res) => Some(line_res),
                Err(RecvTimeoutError::Timeout) => {
                    if now_unix_ms() >= exp_ms {
                        active_expires_at_ms = None;
                        display_preview_line(out, None)?;
                        out.flush()?;
                    }
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => None,
            }
        } else {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(line_res) => Some(line_res),
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => None,
            }
        };

        let Some(line_res) = next else {
            break;
        };
        let line = match line_res {
            Ok(l) => l,
            Err(err) => {
                // Fail dark even on read / invalid-UTF-8 errors before propagating the error.
                if active_expires_at_ms.take().is_some() {
                    let _ = display_preview_line(out, None);
                    let _ = out.flush();
                }
                return Err(err);
            }
        };
        let now = now_unix_ms();
        if let Some((sig, sim, remaining)) = receive_hardware_line(&line, now) {
            active_expires_at_ms = Some(now + remaining);
            display_preview_line(out, Some((&sig, sim)))?;
            out.flush()?;
        } else if active_expires_at_ms.take().is_some() {
            display_preview_line(out, None)?;
            out.flush()?;
        }
    }
    if active_expires_at_ms.is_some() {
        display_preview_line(out, None)?;
        out.flush()?;
    }
    Ok(())
}

pub fn run_demo<W: Write>(out: &mut W) -> io::Result<()> {
    display_preview_line(out, None)?;
    out.flush()?;
    let mut active = false;
    for (idx, &sig) in HARDWARE_SIMULATION.iter().enumerate() {
        if stop_requested() {
            break;
        }
        let start = now_unix_ms();
        let frame = build_frame(true, sig.to_owned(), start, now_unix_ms());
        let line = serde_json::to_string(&frame).map_err(io::Error::other)?;
        if let Some((s, sim, _)) = receive_hardware_line(&line, now_unix_ms()) {
            active = true;
            display_preview_line(out, Some((&s, sim)))?;
            out.flush()?;
        } else if active {
            active = false;
            display_preview_line(out, None)?;
            out.flush()?;
        }
        if idx + 1 < HARDWARE_SIMULATION.len() {
            sleep_interruptible(Duration::from_millis(HARDWARE_INTERVAL_MS));
        }
    }
    if active {
        display_preview_line(out, None)?;
        out.flush()?;
    }
    Ok(())
}
