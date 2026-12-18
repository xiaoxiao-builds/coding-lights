mod antigravity;
mod claude;
mod clone;
mod codex;
mod delegation;
mod grok_build;
mod hook_metadata;
mod http;
mod input;
mod process;
mod project;
mod support;
mod statusline;
mod wake;

use std::io::{self, Write};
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
        [cmd, operation, host, directory, helper, digest, legacy, receipt] if cmd == "settings" => {
            use coding_lights_native_helper::{managed_hooks::Host, settings_fd, strict_json_object};
            let host = match host.as_str() {
                "claude" => Host::Claude,
                "claude-quota" => Host::ClaudeWithQuota,
                "antigravity-cli" => Host::AntigravityCli,
                "codex" => Host::Codex,
                "grok-build" => Host::GrokBuild,
                "antigravity" => Host::Antigravity,
                _ => return ExitCode::FAILURE,
            };
            let result = strict_json_object(legacy.as_bytes())
                .and_then(|value| Ok(serde_json::from_value(value)?))
                .and_then(|paths| settings_fd::configure(operation, host, directory.as_ref(),
                    helper.as_ref(), digest, paths, receipt.as_ref()));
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
            let deadline = Instant::now() + Duration::from_millis(350);
            let (done, wait) = std::sync::mpsc::channel();
            if std::thread::Builder::new().spawn(move || {
                let _ = statusline::publish(&host, fixture, deadline);
                let _ = done.send(());
            }).is_ok() {
                let _ = wait.recv_timeout(deadline.saturating_duration_since(Instant::now()));
            }
            ExitCode::SUCCESS
        }
        [command, host, event] if command == "hook" || command == "fixture-hook" => {
            let started = Instant::now();
            let fixture = command == "fixture-hook";
            if host == "codex" {
                if codex::EVENTS.contains(&event.as_str()) { publish_bounded(host, event, fixture, started); }
                return ExitCode::SUCCESS;
            }
            if host == "antigravity" {
                if antigravity::EVENTS.contains(&event.as_str()) {
                    publish_bounded(host, event, fixture, started);
                }
                let response: &[u8] = if event == "Stop" { b"{\"decision\":\"allow\"}\n" } else { b"{}\n" };
                let _ = io::stdout().write_all(response);
                return ExitCode::SUCCESS;
            }
            let _result = dispatch(host, event, fixture, started);
            if host == "grok-build" {
                let _ = io::stdout().write_all(b"{}\n");
            }
            ExitCode::SUCCESS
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

fn publish_bounded(host: &str, event: &str, fixture: bool, started: Instant) {
    // Filesystem and process metadata reads can stall independently of socket
    // deadlines. The main thread owns the host-facing response and deadline.
    let codex = host == "codex";
    let event = event.to_owned();
    let timestamp = timestamp_with_precision::<NANOSECONDS>();
    let deadline = started + Duration::from_millis(340);
    let (done, wait) = std::sync::mpsc::channel();
    if std::thread::Builder::new().spawn(move || {
        let _ = if codex { codex::publish(&event, fixture, deadline, timestamp) }
            else { antigravity::publish(&event, fixture, deadline, timestamp) };
        let _ = done.send(());
    }).is_ok() {
        let _ = wait.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    }
}

fn dispatch(host: &str, event: &str, fixture: bool, started: Instant) -> io::Result<()> {
    match host {
        "claude" if claude::EVENTS.contains(&event) => {
            let deadline = started + Duration::from_secs(10);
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
            if let Some(message) = claude::build_event(event, &payload, &config.roots, fixture)
                && let Some(body) = encode_claude_event(&message)?
            {
                let mut connection = http::Connection::open(
                    config.port, &config.token()?, deadline,
                )?;
                connection.request(http::Request::Event(None), &body, deadline)?;
            }
            Ok(())
        }
        "grok-build" if event == "workspaceOpen" => {
            let deadline = started + Duration::from_millis(500);
            let config = HookConfig::load(fixture, HookUse::GrokBuildWake)?;
            input::discard(deadline)?;
            wake::send(&config.support, deadline)
        }
        "grok-build" if grok_build::EVENTS.contains(&event) => {
            let config = HookConfig::load(fixture, HookUse::GrokBuildState)?;
            grok_build::publish(event, config, started + Duration::from_secs(1), fixture)
        }
        _ => Err(io::ErrorKind::InvalidInput.into()),
    }
}

fn now_iso() -> String {
    timestamp_with_precision::<MILLISECONDS>()
}

const MILLISECONDS: EncodedConfig = Config::DEFAULT
    .set_time_precision(TimePrecision::Second { decimal_digits: NonZeroU8::new(3) }).encode();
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
}
