use crate::hosts::GuardedEnhancer;
use coding_lights_core::types::{QuotaObservation, QuotaSample, RemainingWindow};
use coding_lights_engine::EngineHandle;
use coding_lights_os_lite::private_files::{read_codex_auth, CodexAuthSnapshot};
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ACCEPT_ENCODING, AUTHORIZATION};
use reqwest::redirect::Policy;
use serde_json::Value;
use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

pub const CODEX_USAGE_URL: &str = "https://chatgpt.com/backend-api/wham/usage";
pub const CODEX_QUOTA_TIMEOUT: Duration = Duration::from_secs(6);
pub const CODEX_QUOTA_MAX_BODY_BYTES: usize = 256 * 1024;
pub const CODEX_QUOTA_SUCCESS_TTL_MS: i64 = 120_000;
pub const CODEX_QUOTA_IDLE_TTL_MS: i64 = 15 * 60_000;
pub const CODEX_QUOTA_FAILURE_BASE_MS: i64 = 120_000;
pub const CODEX_QUOTA_FAILURE_MAX_MS: i64 = 30 * 60_000;
const DISK_CONSENT_POLL_INTERVAL: Duration = Duration::from_millis(25);

async fn wait_disk_consent_revoked(cfg_path: &Path) {
    let guard = GuardedEnhancer::new(cfg_path, |cfg| cfg.codex_quota_network_access_enabled);
    loop {
        tokio::time::sleep(DISK_CONSENT_POLL_INTERVAL).await;
        if !guard.is_allowed() {
            return;
        }
    }
}

pub type QuotaFetchFuture<'a> = Pin<Box<dyn Future<Output = Result<Value, CodexQuotaFetchError>> + Send + 'a>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexQuotaFetchError {
    Network,
    Status(u16),
    ResponseTooLarge,
    InvalidJson,
}

pub trait CodexQuotaFetcher: Send + Sync {
    fn fetch_usage<'a>(&'a self, auth: &'a CodexAuthSnapshot) -> QuotaFetchFuture<'a>;
}

/// Hardened reqwest HTTPS client (`native-tls` + `system-proxy`, zero redirects, zero cookies,
/// whitelisted headers only, 6s timeout, streaming 256 KiB cap, zero token logging).
pub struct ReqwestCodexQuotaFetcher {
    client: reqwest::Client,
}

impl ReqwestCodexQuotaFetcher {
    pub fn new() -> Result<Self, reqwest::Error> {
        let client = reqwest::Client::builder()
            .redirect(Policy::none())
            .timeout(CODEX_QUOTA_TIMEOUT)
            .connect_timeout(CODEX_QUOTA_TIMEOUT)
            .pool_max_idle_per_host(1)
            .build()?;
        Ok(Self { client })
    }
}

impl CodexQuotaFetcher for ReqwestCodexQuotaFetcher {
    fn fetch_usage<'a>(&'a self, auth: &'a CodexAuthSnapshot) -> QuotaFetchFuture<'a> {
        Box::pin(async move {
            let mut headers = HeaderMap::new();
            headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
            headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
            let bearer = format!("Bearer {}", auth.access_token);
            let auth_val =
                HeaderValue::from_str(&bearer).map_err(|_| CodexQuotaFetchError::Network)?;
            headers.insert(AUTHORIZATION, auth_val);
            if let Some(ref acct) = auth.account_id
                && let Ok(val) = HeaderValue::from_str(acct)
            {
                headers.insert("ChatGPT-Account-ID", val);
            }

            let mut resp = self
                .client
                .get(CODEX_USAGE_URL)
                .headers(headers)
                .send()
                .await
                .map_err(|_| CodexQuotaFetchError::Network)?;

            let status = resp.status().as_u16();
            if !(200..300).contains(&status) {
                return Err(CodexQuotaFetchError::Status(status));
            }
            if let Some(cl) = resp.content_length()
                && cl > CODEX_QUOTA_MAX_BODY_BYTES as u64
            {
                return Err(CodexQuotaFetchError::ResponseTooLarge);
            }

            let mut body = Vec::new();
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|_| CodexQuotaFetchError::Network)?
            {
                if body.len().saturating_add(chunk.len()) > CODEX_QUOTA_MAX_BODY_BYTES {
                    return Err(CodexQuotaFetchError::ResponseTooLarge);
                }
                body.extend_from_slice(&chunk);
            }

            serde_json::from_slice::<Value>(&body).map_err(|_| CodexQuotaFetchError::InvalidJson)
        })
    }
}

/// Parses Codex WHAM usage JSON into a validated `QuotaSample`
/// Maps Codex WHAM usage JSON to normalized quota status and remaining windows.
pub fn quota_sample_from_wham_usage(usage: &Value, now_ms: i64) -> Option<QuotaSample> {
    let root = usage.as_object()?;
    let rate = root.get("rate_limit").and_then(Value::as_object);
    let spend = root.get("spend_control").and_then(Value::as_object);

    let mut by_key: BTreeMap<String, RemainingWindow> = BTreeMap::new();
    for (fallback, input) in [
        ("five_hour", rate.and_then(|r| r.get("primary_window"))),
        ("seven_day", rate.and_then(|r| r.get("secondary_window"))),
    ] {
        let Some(obj) = input.and_then(Value::as_object) else {
            continue;
        };
        let seconds = obj
            .get("limit_window_seconds")
            .or_else(|| obj.get("limitWindowSeconds"))
            .and_then(Value::as_f64);
        let key = match seconds {
            Some(s) if s.is_finite() && s > 0.0 => {
                if s <= 2.0 * 86_400.0 {
                    "five_hour"
                } else {
                    "seven_day"
                }
            }
            _ => fallback,
        };
        let Some(win) = parse_remaining_window(key, obj, now_ms) else {
            continue;
        };
        let replace = match by_key.get(key) {
            None => true,
            Some(prior) => {
                win.remaining_percent < prior.remaining_percent
                    || (win.remaining_percent == prior.remaining_percent
                        && win.reset_at.unwrap_or(0) > prior.reset_at.unwrap_or(0))
            }
        };
        if replace {
            by_key.insert(key.to_owned(), win);
        }
    }

    let mut windows: Vec<RemainingWindow> = by_key.into_values().collect();
    if let Some(ind) = spend
        .and_then(|s| s.get("individual_limit"))
        .and_then(Value::as_object)
        && let Some(w) = parse_remaining_window("spend", ind, now_ms)
    {
        windows.push(w);
    }

    let blocked = wham_is_blocked(root)
        || spend.and_then(|s| s.get("reached")).and_then(Value::as_bool) == Some(true);

    let additional = root
        .get("additional_rate_limits")
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter().any(|entry| {
                let Some(item) = entry.as_object() else {
                    return false;
                };
                let lim = item.get("rate_limit").and_then(Value::as_object);
                rate_limit_obj_blocked(item)
                    || lim.is_some_and(rate_limit_obj_blocked)
                    || [
                        lim.and_then(|l| l.get("primary_window")),
                        lim.and_then(|l| l.get("secondary_window")),
                    ]
                    .iter()
                    .any(|w| {
                        w.and_then(Value::as_object)
                            .and_then(|o| parse_remaining_window("", o, now_ms))
                            .is_some_and(|rw| rw.remaining_percent <= 10.0)
                    })
            })
        });

    if windows.is_empty() && !blocked && !additional {
        return None;
    }
    Some(QuotaSample {
        windows,
        blocked: blocked.then_some(true),
        additional_limited: additional.then_some(true),
    })
}

fn parse_remaining_window(
    key: &str,
    obj: &serde_json::Map<String, Value>,
    now_ms: i64,
) -> Option<RemainingWindow> {
    let used = obj
        .get("used_percent")
        .or_else(|| obj.get("usedPercent"))
        .and_then(Value::as_f64);
    let remaining = obj
        .get("remaining_percent")
        .or_else(|| obj.get("remainingPercent"))
        .and_then(Value::as_f64)
        .or_else(|| used.map(|u| 100.0 - u))?;
    if !remaining.is_finite() || !(0.0..=100.0).contains(&remaining) {
        return None;
    }
    let delay = obj
        .get("reset_after_seconds")
        .or_else(|| obj.get("resetAfterSeconds"))
        .and_then(Value::as_f64);
    let reset = obj
        .get("reset_at")
        .or_else(|| obj.get("resetAt"))
        .or_else(|| obj.get("resetsAt"))
        .and_then(Value::as_i64)
        .or_else(|| {
            delay
                .filter(|d| d.is_finite() && *d >= 0.0)
                .map(|d| (now_ms / 1000) + (d.floor() as i64))
        })
        .filter(|&r| r > 0 && r <= 253_402_300_799);
    Some(RemainingWindow {
        key: key.to_owned(),
        remaining_percent: remaining,
        reset_at: reset,
    })
}

fn wham_is_blocked(root: &serde_json::Map<String, Value>) -> bool {
    rate_limit_obj_blocked(root)
        || root
            .get("rate_limit")
            .and_then(Value::as_object)
            .is_some_and(rate_limit_obj_blocked)
}

fn rate_limit_obj_blocked(obj: &serde_json::Map<String, Value>) -> bool {
    obj.get("limit_reached").and_then(Value::as_bool) == Some(true)
        || obj.get("allowed").and_then(Value::as_bool) == Some(false)
        || matches!(
            obj.get("rate_limit_reached_type")
                .and_then(|v| v.get("type"))
                .and_then(Value::as_str),
            Some(
                "rate_limit_reached"
                    | "workspace_owner_credits_depleted"
                    | "workspace_member_credits_depleted"
                    | "workspace_owner_usage_limit_reached"
                    | "workspace_member_usage_limit_reached"
            )
        )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaPollOutcome {
    Disabled,
    Unchanged,
    Updated,
    ClearedAccountSwitched,
    ClearedRevoked,
    StaleEpochRejected,
    FetchFailed,
}

/// Independent async Codex network quota controller with strict pre/post verification of
/// `authorization_epoch`, `codex_network` consent, and `auth_key_hash` (preventing mid-flight
/// account switch contamination).
pub struct CodexQuotaController {
    auth_path: PathBuf,
    runtime_config_path: Option<PathBuf>,
    fetcher: Arc<dyn CodexQuotaFetcher>,
    last_auth_key: Option<String>,
    last_attempt_ms: Option<i64>,
    retry_at_ms: i64,
    consecutive_failures: u32,
}

impl CodexQuotaController {
    pub fn new(auth_path: PathBuf, fetcher: Arc<dyn CodexQuotaFetcher>) -> Self {
        Self {
            auth_path,
            runtime_config_path: None,
            fetcher,
            last_auth_key: None,
            last_attempt_ms: None,
            retry_at_ms: 0,
            consecutive_failures: 0,
        }
    }

    pub fn with_runtime_config_path(mut self, runtime_config_path: PathBuf) -> Self {
        self.runtime_config_path = Some(runtime_config_path);
        self
    }

    /// Re-verifies real on-disk private `runtime.json` consent (missing, corrupt, unsafe
    /// permissions, or toggled-off config immediately disables & clears Codex network quota).
    fn disk_consent_enabled(&self) -> bool {
        let Some(ref cfg_path) = self.runtime_config_path else {
            return true;
        };
        GuardedEnhancer::new(cfg_path, |cfg| cfg.codex_quota_network_access_enabled).is_allowed()
    }

    pub fn reset(&mut self) {
        self.last_auth_key = None;
        self.last_attempt_ms = None;
        self.retry_at_ms = 0;
        self.consecutive_failures = 0;
    }

    /// Executes one guarded network quota refresh step.
    /// Re-verifies authorization epoch, quota consent, AND auth account hash BOTH before and after
    /// the async HTTP request! Never degrades core monitoring health on failure.
    pub async fn refresh_once(
        &mut self,
        engine: &EngineHandle,
        auth_epoch: u64,
        in_use: bool,
    ) -> QuotaPollOutcome {
        let (epoch_ok, consent_ok) = engine.with_engine(|e| {
            (
                e.authorization_epoch() == auth_epoch,
                e.authorization().quota_consent.codex_network,
            )
        });
        // Always check consent & on-disk revocation BEFORE checking `epoch_ok`, and clear
        // unconditionally (`None` epoch) so a concurrent Re-check epoch bump can never skip clearing!
        if !consent_ok || !self.disk_consent_enabled() {
            let _ = engine.observe_quota(
                None,
                &QuotaObservation {
                    platform: "codex-desktop".to_owned(),
                    sample: None,
                    in_use: None,
                    clear: Some(true),
                    observed_at_ms: None,
                    source_generation: None,
                },
            );
            self.reset();
            return QuotaPollOutcome::Disabled;
        }
        if !epoch_ok {
            self.reset();
            return QuotaPollOutcome::StaleEpochRejected;
        }

        let auth_before = read_codex_auth(&self.auth_path);
        let key_before = auth_before.as_ref().map(|a| a.auth_key_hash.clone());
        if key_before != self.last_auth_key {
            if auth_before.is_none() || self.last_auth_key.is_some() {
                let _ = engine.observe_quota(
                    Some(auth_epoch),
                    &QuotaObservation {
                        platform: "codex-desktop".to_owned(),
                        sample: None,
                        in_use: None,
                        clear: Some(true),
                        observed_at_ms: None,
                        source_generation: None,
                    },
                );
            }
            self.reset();
            self.last_auth_key = key_before.clone();
        }

        let Some(auth) = auth_before else {
            return QuotaPollOutcome::Unchanged;
        };

        let _ = engine.observe_quota(
            Some(auth_epoch),
            &QuotaObservation {
                platform: "codex-desktop".to_owned(),
                sample: None,
                in_use: Some(in_use),
                clear: None,
                observed_at_ms: None,
                source_generation: Some(auth.generation.clone()),
            },
        );

        let now_ms = engine.now_ms();
        let ttl = if in_use {
            CODEX_QUOTA_SUCCESS_TTL_MS
        } else {
            CODEX_QUOTA_IDLE_TTL_MS
        };
        if now_ms < self.retry_at_ms
            || self
                .last_attempt_ms
                .is_some_and(|prev| now_ms - prev < ttl)
        {
            return QuotaPollOutcome::Unchanged;
        }
        self.last_attempt_ms = Some(now_ms);

        // Async HTTPS fetch (yields while in flight; account or authorization can change here!).
        // Actively watch private `runtime.json` while the HTTPS probe is in flight so
        // direct disk edit, atomic replacement, deletion, or unsafe permissions cancel and drop
        // the network future immediately instead of waiting for the 6s timeout!
        let fetched = if let Some(ref cfg_path) = self.runtime_config_path {
            tokio::select! {
                res = self.fetcher.fetch_usage(&auth) => res,
                _ = wait_disk_consent_revoked(cfg_path) => {
                    // Clear unconditionally (`None` epoch) so an interleaved Re-check epoch bump
                    // can never reject the revocation clear and leave stale network quota displayed.
                    let _ = engine.observe_quota(
                        None,
                        &QuotaObservation {
                            platform: "codex-desktop".to_owned(),
                            sample: None,
                            in_use: None,
                            clear: Some(true),
                            observed_at_ms: None,
                            source_generation: None,
                        },
                    );
                    self.reset();
                    return QuotaPollOutcome::ClearedRevoked;
                }
            }
        } else {
            self.fetcher.fetch_usage(&auth).await
        };

        // Post-flight DOUBLE VERIFICATION:
        // 1. Authorization epoch & consent still valid?
        let (post_epoch_ok, post_consent_ok) = engine.with_engine(|e| {
            (
                e.authorization_epoch() == auth_epoch,
                e.authorization().quota_consent.codex_network,
            )
        });
        if !post_consent_ok || !self.disk_consent_enabled() {
            let _ = engine.observe_quota(
                None,
                &QuotaObservation {
                    platform: "codex-desktop".to_owned(),
                    sample: None,
                    in_use: None,
                    clear: Some(true),
                    observed_at_ms: None,
                    source_generation: None,
                },
            );
            self.reset();
            return QuotaPollOutcome::ClearedRevoked;
        }
        if !post_epoch_ok {
            self.reset();
            return QuotaPollOutcome::StaleEpochRejected;
        }

        // 2. Codex account/auth generation unchanged during the async request?
        let auth_after = read_codex_auth(&self.auth_path);
        if auth_after.as_ref().map(|a| a.auth_key_hash.as_str()) != Some(auth.auth_key_hash.as_str())
        {
            let _ = engine.observe_quota(
                Some(auth_epoch),
                &QuotaObservation {
                    platform: "codex-desktop".to_owned(),
                    sample: None,
                    in_use: None,
                    clear: Some(true),
                    observed_at_ms: None,
                    source_generation: None,
                },
            );
            self.reset();
            self.last_auth_key = auth_after.map(|a| a.auth_key_hash);
            return QuotaPollOutcome::ClearedAccountSwitched;
        }

        match fetched {
            Ok(usage_json) => {
                self.consecutive_failures = 0;
                self.retry_at_ms = 0;
                let sample = quota_sample_from_wham_usage(&usage_json, engine.now_ms());
                if let Some(sample) = sample {
                    let res = engine.observe_quota(
                        Some(auth_epoch),
                        &QuotaObservation {
                            platform: "codex-desktop".to_owned(),
                            sample: Some(sample),
                            in_use: None,
                            clear: None,
                            observed_at_ms: None,
                            source_generation: Some(auth.generation),
                        },
                    );
                    if res.is_err() {
                        return QuotaPollOutcome::StaleEpochRejected;
                    }
                    return QuotaPollOutcome::Updated;
                }
                QuotaPollOutcome::Unchanged
            }
            Err(_) => {
                self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                let shift = self.consecutive_failures.saturating_sub(1).min(8);
                let backoff = CODEX_QUOTA_FAILURE_BASE_MS
                    .saturating_mul(1i64 << shift)
                    .min(CODEX_QUOTA_FAILURE_MAX_MS);
                self.retry_at_ms = engine.now_ms().saturating_add(backoff);
                QuotaPollOutcome::FetchFailed
            }
        }
    }
}
