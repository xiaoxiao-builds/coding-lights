mod antigravity;
mod claude;
mod clone;
mod codex;
mod delegation;
mod grok_build;
mod hook_metadata;
mod hook_runtime;
mod http;
mod input;
mod process;
mod project;
mod support;
mod statusline;
mod wake;

use std::io;
use std::num::NonZeroU8;
use std::process::ExitCode;
use std::time::{Duration, Instant};
use support::{HookConfig, HookUse};
use time::format_description::well_known::iso8601::{Config, EncodedConfig, TimePrecision};

const MAX_CLAUDE_EVENT_BYTES: usize = 16 * 1024;

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).map(|arg| arg.into_string().unwrap_or_default()).collect();
    match args.as_slice() {
        #[cfg(target_os = "macos")]
        [cmd, stage, fixed, staged_hash, fixed_hash] if cmd == "exchange-helper" => {
            if coding_lights_native_helper::settings_fd::exchange_helper(stage.as_ref(), fixed.as_ref(), staged_hash, fixed_hash).is_ok() {
                ExitCode::SUCCESS
            } else { ExitCode::FAILURE }
        }
        #[cfg(target_os = "macos")]
        [cmd, stage, applications, mode] if cmd == "publish-app" && matches!(mode.as_str(), "exchange" | "new") => {
            if coding_lights_native_helper::settings_fd::publish_app(stage.as_ref(), applications.as_ref(), mode == "exchange").is_ok() {
                ExitCode::SUCCESS
            } else { ExitCode::FAILURE }
        }
        #[cfg(target_os = "macos")]
        [cmd, operation, host, directory, helper, digest, receipt] if cmd == "settings" => {
            use coding_lights_native_helper::{managed_hooks::Host, settings_fd};
            let host = match host.as_str() {
                "claude" => Host::Claude,
                "claude-quota" => Host::ClaudeWithQuota,
                "antigravity-cli" => Host::AntigravityCli,
                "codex" => Host::Codex,
                "grok-build" => Host::GrokBuild,
                "antigravity" => Host::Antigravity,
                _ => return ExitCode::FAILURE,
            };
            let result = settings_fd::configure(
                operation,
                host,
                directory.as_ref(),
                helper.as_ref(),
                digest,
                receipt.as_ref(),
            );
            match result {
                Ok(()) => ExitCode::SUCCESS,
                Err(_) => { eprintln!("settings custody conflict or invalid authority"); ExitCode::FAILURE }
            }
        }
        [command, rest @ ..] if command == "clone" => {
            match clone::run(rest) {
                Ok(()) => ExitCode::SUCCESS,
                Err(_) => ExitCode::FAILURE,
            }
        }
        #[cfg(target_os = "macos")]
        [command, support] if command == "resolve-workspaces" => {
            let result = input::read(Instant::now() + Duration::from_millis(500))
                .and_then(|bytes| project::resolve_workspace_batch(support, &bytes))
                .and_then(|projects| serde_json::to_writer(io::stdout().lock(), &projects).map_err(io::Error::other));
            if result.is_ok() { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        [command, host] if matches!(command.as_str(), "statusline" | "fixture-statusline") && matches!(host.as_str(), "claude" | "antigravity") => {
            let host = host.clone();
            let fixture = command == "fixture-statusline";
            run_bounded(Instant::now(), Duration::from_millis(350), move |deadline| {
                let _ = statusline::publish(&host, fixture, deadline);
            });
            ExitCode::SUCCESS
        }
        [command, host, event] if command == "hook" || command == "fixture-hook" => {
            let started = Instant::now();
            // Capture unified UTC nanosecond timestamp immediately at entry across all four hosts.
            let timestamp = timestamp_with_precision::<NANOSECONDS>();
            let fixture = command == "fixture-hook";
            match host.as_str() {
                "codex" => {
                    if codex::EVENTS.contains(&event.as_str()) {
                        let event = event.clone();
                        run_bounded(started, Duration::from_millis(340), move |deadline| {
                            let _ = codex::publish(&event, fixture, deadline, timestamp);
                        });
                    }
                    ExitCode::SUCCESS
                }
                "antigravity" => {
                    let total_deadline = started + Duration::from_millis(340);
                    if antigravity::EVENTS.contains(&event.as_str()) {
                        let event = event.clone();
                        run_bounded(started, Duration::from_millis(320), move |deadline| {
                            let _ = antigravity::publish(&event, fixture, deadline, timestamp);
                        });
                    }
                    let response: &'static [u8] = if event == "Stop" { b"{\"decision\":\"allow\"}\n" } else { b"{}\n" };
                    write_stdout_bounded(response, total_deadline);
                    ExitCode::SUCCESS
                }
                "grok-build" => {
                    let total_deadline = if event == "workspaceOpen" {
                        run_bounded(started, Duration::from_millis(480), move |deadline| {
                            let _ = publish_grok_workspace_wake(fixture, deadline);
                        });
                        started + Duration::from_millis(500)
                    } else {
                        if grok_build::EVENTS.contains(&event.as_str()) {
                            let event = event.clone();
                            run_bounded(started, Duration::from_millis(950), move |deadline| {
                                if let Ok(config) = HookConfig::load(fixture, HookUse::GrokBuildState) {
                                    let _ = grok_build::publish(&event, config, deadline, fixture, timestamp);
                                }
                            });
                        }
                        started + Duration::from_secs(1)
                    };
                    write_stdout_bounded(b"{}\n", total_deadline);
                    ExitCode::SUCCESS
                }
                "claude" => {
                    if claude::EVENTS.contains(&event.as_str()) {
                        let event = event.clone();
                        run_bounded(started, Duration::from_secs(10), move |deadline| {
                            let _ = publish_claude(&event, fixture, started, deadline, &timestamp);
                        });
                    }
                    ExitCode::SUCCESS
                }
                _ => ExitCode::SUCCESS,
            }
        }
        [command] if command == "verify-hook-config" || command == "verify-fixture-hook-config" => {
            if HookConfig::load(command == "verify-fixture-hook-config", HookUse::Verify)
                .and_then(|config| config.token())
                .is_ok()
            {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        _ => ExitCode::FAILURE,
    }
}

fn run_until_deadline(deadline: Instant, work: impl FnOnce(Instant) + Send + 'static) {
    if deadline.checked_duration_since(Instant::now()).is_none() {
        return;
    }
    let (done, wait) = std::sync::mpsc::channel();
    if std::thread::Builder::new().spawn(move || {
        work(deadline);
        let _ = done.send(());
    }).is_ok() {
        let _ = wait.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    }
}

fn run_bounded(started: Instant, budget: Duration, work: impl FnOnce(Instant) + Send + 'static) {
    // Filesystem, stdin, and process metadata reads can stall independently of socket
    // deadlines. The main thread owns the host-facing response and hard wall-clock budget.
    run_until_deadline(started + budget, work);
}

/// Writes the neutral host response on a dedicated worker bounded by the exact same absolute
/// deadline, avoiding both `poll`->`write` TOCTOU races under concurrent pipe writers and
/// shared-fd `O_NONBLOCK` mutations on inherited host stdout.
fn write_stdout_bounded(bytes: &'static [u8], deadline: Instant) {
    run_until_deadline(deadline, move |_| write_stdout_raw(bytes));
}

#[cfg(unix)]
fn write_stdout_raw(bytes: &[u8]) {
    let mut written = 0;
    while written < bytes.len() {
        let chunk = &bytes[written..];
        let count = unsafe { libc::write(libc::STDOUT_FILENO, chunk.as_ptr().cast(), chunk.len()) };
        if count < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted { continue; }
            return;
        }
        if count == 0 {
            return;
        }
        written += count as usize;
    }
}

#[cfg(not(unix))]
fn write_stdout_raw(bytes: &[u8]) {
    use std::io::Write;
    let _ = io::stdout().write_all(bytes);
}

fn publish_grok_workspace_wake(fixture: bool, deadline: Instant) -> io::Result<()> {
    let config = HookConfig::load(fixture, HookUse::GrokBuildWake)?;
    input::discard(deadline)?;
    wake::send(&config.support, deadline)
}

fn publish_claude(event: &str, fixture: bool, started: Instant, deadline: Instant, timestamp: &str) -> io::Result<()> {
    let config = HookConfig::load(fixture, HookUse::Claude)?;
    let payload = hook_metadata::claude(&input::read(deadline)?)?;
    if event == "Notification" && matches!(payload["notification_type"].as_str(), Some("auth_success" | "auth_storage_failure")) {
        if config.quota_enabled("claude").unwrap_or(false) {
            let deadline = started + Duration::from_millis(350);
            let mut connection = http::Connection::open(config.port, &config.token()?, deadline)?;
            connection.request(http::Request::Quota, br#"{"platform":"claude-code","clear":true}"#, deadline)?;
        }
        return Ok(());
    }
    if let Some(message) = claude::build_event(event, &payload, &config.support, fixture, timestamp)
        && let Some(body) = encode_claude_event(&message)?
    {
        hook_runtime::post_event(&config, &body, deadline)?;
    }
    Ok(())
}

#[cfg(test)]
fn now_iso() -> String {
    timestamp_with_precision::<NANOSECONDS>()
}

const NANOSECONDS: EncodedConfig = Config::DEFAULT
    .set_time_precision(TimePrecision::Second { decimal_digits: NonZeroU8::new(9) }).encode();

fn timestamp_with_precision<const FORMAT: EncodedConfig>() -> String {
    use time::format_description::well_known::Iso8601;
    time::OffsetDateTime::now_utc()
        .format(&Iso8601::<FORMAT>)
        .expect("current UTC timestamp must be representable")
}

fn encode_claude_event(message: &serde_json::Value) -> io::Result<Option<Vec<u8>>> {
    let body = serde_json::to_vec(message)?;
    Ok((body.len() <= MAX_CLAUDE_EVENT_BYTES).then_some(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_transport_caps_the_serialized_utf8_bytes() {
        let value = json!("a".repeat(MAX_CLAUDE_EVENT_BYTES - 2));
        let body = encode_claude_event(&value).unwrap().unwrap();
        assert_eq!(body.len(), MAX_CLAUDE_EVENT_BYTES);
        let oversized = json!("a".repeat(MAX_CLAUDE_EVENT_BYTES - 1));
        assert!(encode_claude_event(&oversized).unwrap().is_none());
    }

    #[test]
    fn run_until_deadline_bounds_non_socket_blocking_work() {
        use std::sync::{Arc, atomic::{AtomicBool, Ordering}};

        // 1. A non-socket thread blocking for 2s starts genuinely, yet outer deadline returns at ~80ms
        //    while the worker is still blocked (independent of HTTP socket deadlines).
        let worker_started = Arc::new(AtomicBool::new(false));
        let worker_finished = Arc::new(AtomicBool::new(false));
        let ws = Arc::clone(&worker_started);
        let wf = Arc::clone(&worker_finished);
        let started = Instant::now();
        run_until_deadline(started + Duration::from_millis(80), move |_| {
            ws.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_secs(2));
            wf.store(true, Ordering::SeqCst);
        });
        let elapsed = started.elapsed();
        assert!(worker_started.load(Ordering::SeqCst), "blocking worker must have actually started");
        assert!(!worker_finished.load(Ordering::SeqCst), "outer deadline must return before blocking worker finishes");
        assert!(
            elapsed >= Duration::from_millis(60) && elapsed < Duration::from_millis(450),
            "expected outer deadline near 80ms, got {:?}",
            elapsed
        );

        // 2. Fast work runs to completion and returns immediately without waiting for the full deadline.
        let fast_ran = Arc::new(AtomicBool::new(false));
        let fr = Arc::clone(&fast_ran);
        let fast_started = Instant::now();
        run_until_deadline(fast_started + Duration::from_secs(2), move |_| {
            fr.store(true, Ordering::SeqCst);
        });
        assert!(fast_ran.load(Ordering::SeqCst));
        assert!(fast_started.elapsed() < Duration::from_millis(250));

        // 3. An already-expired deadline returns immediately AND never spawns/runs the closure.
        let expired_ran = Arc::new(AtomicBool::new(false));
        let er = Arc::clone(&expired_ran);
        let expired_started = Instant::now();
        run_until_deadline(expired_started - Duration::from_millis(10), move |_| {
            er.store(true, Ordering::SeqCst);
            std::thread::sleep(Duration::from_secs(2));
        });
        assert!(expired_started.elapsed() < Duration::from_millis(50));
        std::thread::sleep(Duration::from_millis(25));
        assert!(!expired_ran.load(Ordering::SeqCst), "expired deadline must not spawn background work");
    }
}
