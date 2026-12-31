pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod grok_build;
pub mod windows;

use crate::worker::WorkerError;
use coding_lights_core::health::{
    CollectorFailure, FailureCause, FailureStage, MonitorSource, SampleCoverage, SampleReport,
};
use coding_lights_core::types::{
    ConversationPresentation, ConversationRelation, DelegationOrigin,
};
use coding_lights_engine::EngineHandle;
use coding_lights_os_lite::private_files::{inspect_private_runtime_config, RuntimeConfig};
use coding_lights_os_lite::process::ProcessOrchestration;
use std::future::Future;
use std::path::Path;

/// Thin fail-closed guard for optional host enhancers (metadata, read receipts, cold-boot unread).
///
/// Enforces three uniform invariants across every host collector:
/// 1. Pre-check private on-disk `runtime.json` consent ONCE before invoking the async/disk
///    operation, passing that exact single `RuntimeConfig` snapshot into `build_op` so correlated
///    permissions (e.g. session + title consent) can never be pieced together from two separate
///    disk reads. When consent is absent/corrupt/revoked, runs `on_revoked` and returns
///    `GuardedResult::Revoked` without ever invoking `build_op`.
/// 2. Post-check private on-disk consent (and optional scope check, evaluated ONLY while consent
///    still holds so revoked consent never touches account files like `auth.json`) AFTER
///    async or disk I/O in BOTH `Ok` and `Err` branches, returning the verified post-await
///    `RuntimeConfig` snapshot alongside `Ready` so callers can check secondary flags atomically.
/// 3. Classify unconfirmed worker termination (`KillFailed` / `ReapTimeout`) uniformly so
///    callers never swallow stop failures even if consent or account changed mid-flight.
pub struct GuardedEnhancer<'a, F> {
    runtime_config_path: &'a Path,
    consent_check: F,
}

#[derive(Debug)]
pub enum GuardedResult<T, E> {
    Ready {
        value: T,
        post_config: RuntimeConfig,
    },
    Revoked,
    Failed {
        error: E,
        revoked: bool,
        post_config: Option<RuntimeConfig>,
    },
}

pub fn read_runtime_config(path: &Path) -> Option<RuntimeConfig> {
    let cfg = inspect_private_runtime_config(path);
    cfg.ok.then_some(cfg.config)
}

pub fn is_worker_stop_unconfirmed(err: &WorkerError) -> bool {
    matches!(err, WorkerError::KillFailed | WorkerError::ReapTimeout)
}

impl<'a, F> GuardedEnhancer<'a, F>
where
    F: Fn(&RuntimeConfig) -> bool,
{
    pub fn new(runtime_config_path: &'a Path, consent_check: F) -> Self {
        Self {
            runtime_config_path,
            consent_check,
        }
    }

    pub fn read_allowed(&self) -> Option<RuntimeConfig> {
        let cfg = read_runtime_config(self.runtime_config_path)?;
        (self.consent_check)(&cfg).then_some(cfg)
    }

    pub fn is_allowed(&self) -> bool {
        self.read_allowed().is_some()
    }

    pub fn check_or_clear(&self, on_revoked: impl FnOnce()) -> bool {
        if self.is_allowed() {
            true
        } else {
            on_revoked();
            false
        }
    }

    pub async fn run_guarded<T, E, Fut>(
        &self,
        build_op: impl FnOnce(&RuntimeConfig) -> Fut,
        scope_still_valid: impl FnOnce() -> bool,
        on_revoked: impl FnOnce(),
    ) -> GuardedResult<T, E>
    where
        Fut: Future<Output = Result<T, E>>,
    {
        let Some(pre_config) = self.read_allowed() else {
            on_revoked();
            return GuardedResult::Revoked;
        };
        let res = build_op(&pre_config).await;
        let post_config = self.read_allowed();
        let still_valid = post_config.is_some() && scope_still_valid();
        match res {
            Ok(value) => match post_config {
                Some(post_config) if still_valid => GuardedResult::Ready { value, post_config },
                _ => {
                    on_revoked();
                    GuardedResult::Revoked
                }
            },
            Err(error) => {
                if !still_valid {
                    on_revoked();
                }
                GuardedResult::Failed {
                    error,
                    revoked: !still_valid,
                    post_config,
                }
            }
        }
    }
}

pub fn delegation_from_process(
    orch: ProcessOrchestration,
) -> Option<(String, DelegationOrigin)> {
    (orch.delegation_origin == "agent_executor")
        .then(|| (orch.orchestrator_agent.to_owned(), DelegationOrigin::AgentExecutor))
}

pub fn conversation_presentation_from_parts(
    id: String,
    title: Option<String>,
    parent_id: Option<String>,
    parent_title: Option<String>,
    relation: Option<&str>,
) -> Option<ConversationPresentation> {
    let parsed_relation = match relation {
        None => None,
        Some(raw) => Some(ConversationRelation::parse(raw)?),
    };
    Some(ConversationPresentation {
        id,
        title,
        parent_id,
        parent_title,
        relation: parsed_relation,
    })
}

#[derive(Debug, Clone)]
pub struct CollectorPaths {
    pub home_dir: std::path::PathBuf,
    pub support_dir: std::path::PathBuf,
    pub runtime_config_path: std::path::PathBuf,
    pub codex_home: std::path::PathBuf,
}

impl CollectorPaths {
    pub fn new(home_dir: &Path, support_dir: &Path) -> Self {
        Self {
            home_dir: home_dir.to_path_buf(),
            support_dir: support_dir.to_path_buf(),
            runtime_config_path: support_dir.join("runtime.json"),
            codex_home: home_dir.join(".codex"),
        }
    }

    pub fn with_runtime_config_path(mut self, runtime_config_path: std::path::PathBuf) -> Self {
        self.runtime_config_path = runtime_config_path;
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SampleMeta {
    pub auth_epoch: u64,
    pub run: u64,
    pub seq: u64,
}

pub fn submit_core_sample(
    engine: &EngineHandle,
    meta: SampleMeta,
    source: MonitorSource,
    coverage: SampleCoverage,
    failure: Option<CollectorFailure>,
    duration_ms: i64,
) -> Result<bool, &'static str> {
    engine.submit_sample(
        meta.auth_epoch,
        SampleReport {
            source,
            run: meta.run,
            seq: meta.seq,
            coverage,
            failure,
        },
        Some(duration_ms),
    )
}

pub fn process_incomplete_failure() -> CollectorFailure {
    CollectorFailure {
        stage: FailureStage::Process,
        cause: FailureCause::Incomplete,
    }
}

pub fn process_failed_failure() -> CollectorFailure {
    CollectorFailure {
        stage: FailureStage::Process,
        cause: FailureCause::Failed,
    }
}

/// Bounded read-marker baseline book preventing stale focus/mark timestamps from
/// dismissing a newly completed reply.
///
/// Rule (matching the original `read-markers` contract):
/// - Future timestamps (`> now_ms + 5_000`) are rejected.
/// - Without a previously confirmed baseline for `key`, ZERO hook-lag tolerance is
///   granted: `read_at_ms` MUST be `>= reply_at_ms`.
/// - With a confirmed baseline `prev`, `read_at_ms` MUST strictly exceed `prev`,
///   and the `hook_lag_ms` skew tolerance applies ONLY when `turn_at_ms` is present
///   and strictly advances past `prev`.
#[derive(Debug, Default)]
pub struct ReadMarkerBook {
    confirmed: Vec<(String, i64)>,
}

const READ_MARKER_FUTURE_SKEW_MS: i64 = 5_000;
const READ_MARKER_CAPACITY: usize = 128;

impl ReadMarkerBook {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.confirmed.clear();
    }

    pub fn remember(&mut self, key: &str, marker_ms: i64, now_ms: i64) {
        if marker_ms > now_ms.saturating_add(READ_MARKER_FUTURE_SKEW_MS) {
            return;
        }
        if let Some(pos) = self.confirmed.iter().position(|(k, _)| k == key) {
            if marker_ms <= self.confirmed[pos].1 {
                return;
            }
            self.confirmed.remove(pos);
        }
        self.confirmed.push((key.to_owned(), marker_ms));
        if self.confirmed.len() > READ_MARKER_CAPACITY {
            self.confirmed.remove(0);
        }
    }

    pub fn is_current(
        &self,
        key: &str,
        reply_at_ms: i64,
        read_at_ms: i64,
        turn_at_ms: Option<i64>,
        hook_lag_ms: i64,
        now_ms: i64,
    ) -> bool {
        if read_at_ms > now_ms.saturating_add(READ_MARKER_FUTURE_SKEW_MS) {
            return false;
        }
        let previous = self
            .confirmed
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| *v);
        if let Some(prev) = previous
            && read_at_ms <= prev
        {
            return false;
        }
        let advanced = matches!((previous, turn_at_ms), (Some(prev), Some(turn)) if turn > prev);
        let allowed_lag = if advanced { hook_lag_ms.max(0) } else { 0 };
        read_at_ms >= reply_at_ms.saturating_sub(allowed_lag)
    }
}

#[cfg(test)]
mod tests {
    use super::ReadMarkerBook;

    #[test]
    fn read_marker_book_forbids_lag_tolerance_without_confirmed_baseline() {
        let now = 1_780_500_060_000i64;
        let reply_at = 1_780_500_000_000i64;
        let mut book = ReadMarkerBook::new();

        // Without a baseline, even 1ms earlier than reply MUST be rejected (with or without turn_at).
        assert!(!book.is_current("k", reply_at, reply_at - 1, None, 500, now));
        assert!(!book.is_current("k", reply_at, reply_at - 1, Some(reply_at - 1), 500, now));
        // Future timestamps (> now + 5s) MUST be rejected.
        assert!(!book.is_current("k", reply_at, now + 5_001, Some(now + 5_001), 500, now));
        // Exact reply_at passes without baseline.
        assert!(book.is_current("k", reply_at, reply_at, Some(reply_at), 500, now));

        // After confirming Turn 1 at `reply_at`:
        book.remember("k", reply_at, now);
        // Same timestamp cannot confirm Turn 2.
        assert!(!book.is_current("k", reply_at + 1_000, reply_at, Some(reply_at), 500, now));
        // Missing turn_at gets ZERO lag tolerance even with a baseline.
        assert!(!book.is_current("k", reply_at + 1_000, reply_at + 999, None, 500, now));
        // Unadvanced turn_at gets ZERO lag tolerance.
        assert!(!book.is_current("k", reply_at + 1_000, reply_at + 999, Some(reply_at), 500, now));
        // Strictly advanced turn_at (> prev) unlocks bounded hook_lag_ms tolerance.
        assert!(book.is_current(
            "k",
            reply_at + 1_000,
            reply_at + 600,
            Some(reply_at + 600),
            500,
            now
        ));
        // Beyond hook_lag_ms is still rejected.
        assert!(!book.is_current(
            "k",
            reply_at + 1_000,
            reply_at + 499,
            Some(reply_at + 499),
            500,
            now
        ));
    }

    #[tokio::test]
    async fn guarded_enhancer_atomic_precheck_rejects_split_session_and_title_snapshots() {
        use super::{GuardedEnhancer, GuardedResult};
        use std::fs;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("cl-guard-test-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let rt = dir.join("runtime.json");
        let write_rt = |session: bool, titles: bool| {
            let body = format!(
                r#"{{"schemaVersion":1,"codex":{{"sessionAccessEnabled":{session},"conversationMetadataAccessEnabled":{titles}}}}}"#
            );
            fs::write(&rt, body).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
                fs::set_permissions(&rt, fs::Permissions::from_mode(0o600)).unwrap();
            }
        };

        // T1: (session=on, title=off) passes outer pre-check.
        write_rt(true, false);
        let guard = GuardedEnhancer::new(&rt, |cfg| cfg.codex_session_access_enabled);
        assert!(guard.read_allowed().is_some());

        // T2: Before `run_guarded` launches DB op, config switches to (session=off, title=on).
        // `run_guarded` MUST read ONE atomic snapshot, refuse to invoke `build_op`, and run `on_revoked`.
        write_rt(false, true);
        let op_calls = AtomicUsize::new(0);
        let revoked_called = AtomicBool::new(false);
        let res = guard
            .run_guarded(
                |_snap| {
                    op_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok::<(), &'static str>(()) }
                },
                || true,
                || revoked_called.store(true, Ordering::SeqCst),
            )
            .await;
        assert!(matches!(res, GuardedResult::Revoked));
        assert_eq!(op_calls.load(Ordering::SeqCst), 0);
        assert!(revoked_called.load(Ordering::SeqCst));

        // T3: When op fails while session stays on and title turns off mid-flight,
        // `GuardedResult::Failed` preserves `post_config` with title=false so callers clear titles.
        write_rt(true, true);
        let rt_clone = rt.clone();
        let fail_res = guard
            .run_guarded(
                move |pre_snap| {
                    assert!(pre_snap.codex_conversation_metadata_access_enabled);
                    async move {
                        let body = r#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":true,"conversationMetadataAccessEnabled":false}}"#;
                        fs::write(&rt_clone, body).unwrap();
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            fs::set_permissions(&rt_clone, fs::Permissions::from_mode(0o600))
                                .unwrap();
                        }
                        Err::<(), &'static str>("timeout")
                    }
                },
                || true,
                || panic!("session stayed enabled; should not revoke session"),
            )
            .await;
        match fail_res {
            GuardedResult::Failed {
                error: "timeout",
                revoked: false,
                post_config: Some(cfg),
            } => {
                assert!(cfg.codex_session_access_enabled);
                assert!(!cfg.codex_conversation_metadata_access_enabled);
            }
            other => panic!("unexpected result: {other:?}"),
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
