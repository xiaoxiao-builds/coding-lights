//! Bounded projection of an official status line. Unknown host fields are skipped by serde.
use std::collections::BTreeMap;
use std::io;
use std::time::Instant;

use serde::Deserialize;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{http, input, support::{HookConfig, HookUse}};

#[derive(Deserialize)]
struct ClaudeInput {
    rate_limits: Option<ClaudeLimits>,
}

#[derive(Deserialize)]
struct ClaudeLimits {
    five_hour: Option<ClaudeWindow>,
    seven_day: Option<ClaudeWindow>,
}

#[derive(Deserialize)]
struct ClaudeWindow {
    used_percentage: Option<f64>,
    resets_at: Option<i64>,
}

#[derive(Deserialize)]
struct AgyInput {
    quota: Option<BTreeMap<String, Bucket>>,
    agent_state: Option<String>,
}

#[derive(Deserialize)]
struct Bucket {
    remaining_fraction: Option<f64>,
    reset_time: Option<String>,
    reset_in_seconds: Option<i64>,
    disabled: Option<bool>,
}

fn bucket_key(key: &str) -> bool {
    let mut parts = key.split(['-', '_', '.']);
    key.len() <= 48 && matches!(parts.next(), Some("gemini" | "claude" | "gpt" | "3p"))
        && parts.clone().count() <= 6
        && parts.all(|p| (1..=16).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

fn window(key: &str, remaining: f64, reset: Option<i64>) -> Option<Value> {
    if !(0.0..=100.0).contains(&remaining) { return None; }
    let mut result = json!({"key":key, "remaining_percent":remaining});
    if let Some(seconds) = reset.filter(|s| (1..=253402300799).contains(s)) {
        result["reset_at"] = json!(seconds);
    }
    Some(result)
}

fn observation(host: &str, bytes: &[u8], now: i64) -> io::Result<Option<Value>> {
    let mut windows = Vec::new();
    let platform = match host {
        "claude" => {
            let data: ClaudeInput = serde_json::from_slice(bytes)?;
            if let Some(limits) = data.rate_limits {
                for (key, w) in [("five_hour", limits.five_hour), ("seven_day", limits.seven_day)] {
                    if let Some(w) = w && let Some(used) = w.used_percentage {
                        windows.extend(window(key, 100.0 - used, w.resets_at));
                    }
                }
            }
            "claude-code"
        }
        "antigravity" => {
            let data: AgyInput = serde_json::from_slice(bytes)?;
            if data.agent_state.as_deref() == Some("authenticating") {
                return Ok(Some(json!({"platform":host, "clear":true})));
            }
            for (key, b) in data.quota.unwrap_or_default() {
                if !bucket_key(&key) || b.disabled == Some(true) { continue; }
                let Some(fraction) = b.remaining_fraction else { continue; };
                let reset = b.reset_time.and_then(|s| OffsetDateTime::parse(&s, &Rfc3339).ok())
                    .map(|t| t.unix_timestamp())
                    .or_else(|| b.reset_in_seconds.filter(|s| *s >= 0).and_then(|s| now.checked_add(s)));
                windows.extend(window(&key, fraction * 100.0, reset));
                if windows.len() > 16 { return Ok(None); }
            }
            "antigravity"
        }
        _ => return Ok(None),
    };
    Ok((!windows.is_empty()).then(|| json!({"platform":platform,"sample":{"windows":windows}})))
}

pub fn publish(host: &str, fixture: bool, deadline: Instant) -> io::Result<()> {
    let observed = OffsetDateTime::now_utc();
    let config = HookConfig::load(fixture, HookUse::StatusLine)?;
    if !config.quota_enabled(host)? { return Ok(()); }
    let mut connection = http::Connection::open(config.port, &config.token()?, deadline)?;
    if !connection.request(http::Request::QuotaAccess(host == "claude"), &[], deadline)?.accepted() { return Ok(()); }
    let bytes = input::read(deadline)?;
    if let Some(mut event) = observation(host, &bytes, observed.unix_timestamp())? {
        event["observed_at_ms"] = json!((observed.unix_timestamp_nanos() / 1_000_000) as i64);
        connection.request(http::Request::Quota, &serde_json::to_vec(&event)?, deadline)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_pool_names_are_bounded_at_every_separator() {
        let limit = "gemini-aaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-ccccccc";
        assert_eq!(limit.len(), 48);
        for key in ["gemini-3.8-flash-high", "claude-opus-5-5-high", "gemini-3.1-flash-lite",
            "3p-5h", "3p-weekly", "gpt_a-b.c-d_e-f", limit] {
            let input = json!({"quota": { (key): { "remaining_fraction": 0.5 } }}).to_string();
            assert_eq!(observation("antigravity", input.as_bytes(), 1000).unwrap().unwrap()["sample"]["windows"][0]["key"], key);
        }
        for key in ["unknown-3", ".gemini", "gpt-a.", "claude--opus", "gpt_.a", "gpt-a-b-c-d-e-f-g",
            "gpt-aaaaaaaaaaaaaaaaa", &format!("{limit}x")] {
            assert!(!bucket_key(key), "{key}");
        }
    }

    #[test]
    fn projects_only_known_numbers_and_times() {
        let data = br#"{"rate_limits":{"five_hour":{"used_percentage":99.75,"resets_at":2000},"seven_day":{"used_percentage":40}},"other":"ignored"}"#;
        assert_eq!(observation("claude", data, 1000).unwrap().unwrap(), json!({
            "platform":"claude-code","sample":{"windows":[{"key":"five_hour","remaining_percent":0.25,"reset_at":2000},
            {"key":"seven_day","remaining_percent":60.0}]}
        }));
        let data = br#"{"quota":{"gemini-weekly":{"remaining_fraction":0.94,"reset_time":"1970-01-01T00:32:00Z"},
            "claude":{"remaining_fraction":1,"reset_in_seconds":300},"gpt":{"remaining_amount":200},
            "gemini-disabled":{"remaining_fraction":0,"disabled":true}}}"#;
        assert_eq!(observation("antigravity", data, 1000).unwrap().unwrap()["sample"]["windows"],
            json!([{"key":"claude","remaining_percent":100.0,"reset_at":1300},
            {"key":"gemini-weekly","remaining_percent":94.0,"reset_at":1920}]));
        assert!(observation("claude", b"{}", 1000).unwrap().is_none());
    }
}
