use crate::common::{
    make_engine, make_manual_engine, write_private_file, write_private_json,
    MockProcessEnumerator, MockReaderClient, TempDir,
};
use coding_lights_collector::codex_quota::{
    quota_sample_from_wham_usage, CodexQuotaController, CodexQuotaFetcher, QuotaFetchFuture,
    QuotaPollOutcome,
};
use coding_lights_collector::hosts::{CollectorPaths, SampleMeta};
use coding_lights_collector::supervisor::CollectorSupervisor;
use coding_lights_collector::worker::WorkerError;
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::quota::QuotaConsent;
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::QuotaObservation;
use coding_lights_engine::{AuthorizationSnapshot, EngineHandle};
use coding_lights_os_lite::private_files::CodexAuthSnapshot;
use coding_lights_os_lite::process::ProcessRow;
use coding_lights_os_lite::reader_protocol::{ReaderRequest, ReaderResponse};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

struct MidFlightSwitchFetcher {
    auth_path: PathBuf,
    new_auth_json: String,
    swapped: AtomicBool,
}

impl CodexQuotaFetcher for MidFlightSwitchFetcher {
    fn fetch_usage<'a>(&'a self, _auth: &'a CodexAuthSnapshot) -> QuotaFetchFuture<'a> {
        Box::pin(async move {
            // Simulate user switching Codex account in `auth.json` WHILE the HTTPS request is in flight!
            if !self.swapped.swap(true, Ordering::SeqCst) {
                write_private_file(&self.auth_path, self.new_auth_json.as_bytes());
            }
            Ok(json!({
                "rate_limit": {
                    "primary_window": { "used_percent": 95.0, "limit_window_seconds": 18000, "reset_after_seconds": 600 }
                }
            }))
        })
    }
}

#[tokio::test]
async fn codex_mid_flight_account_switch_discards_old_quota() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-codex-switch");
    let auth_path = tmp.path.join("auth.json");
    let auth_a = json!({
        "auth_mode": "chatgpt",
        "tokens": {
            "access_token": "tok-account-A-aaaaaaaaaaaaaaaa",
            "account_id": "acct-A"
        }
    })
    .to_string();
    let auth_b = json!({
        "auth_mode": "chatgpt",
        "tokens": {
            "access_token": "tok-account-B-bbbbbbbbbbbbbbbb",
            "account_id": "acct-B"
        }
    })
    .to_string();
    write_private_file(&auth_path, auth_a.as_bytes());

    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        quota_consent: QuotaConsent {
            claude_status_line: false,
            codex_network: true,
            antigravity_cli_status_line: false,
        },
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    // Pre-populate Account A's prior quota sample in Engine AND assert it is visible BEFORE switch!
    let prior_sample = quota_sample_from_wham_usage(
        &json!({
            "rate_limit": {
                "primary_window": { "used_percent": 85.0, "limit_window_seconds": 18000, "reset_after_seconds": 3600 }
            }
        }),
        start_ms,
    )
    .expect("valid wham sample");
    let seeded_q = engine
        .observe_quota(
            Some(epoch),
            &QuotaObservation {
                platform: "codex-desktop".to_owned(),
                sample: Some(prior_sample),
                in_use: Some(true),
                clear: None,
                observed_at_ms: Some(start_ms),
                source_generation: None,
            },
        )
        .expect("seed account A quota");
    assert!(seeded_q);
    assert!(
        engine
            .snapshot()
            .quotas
            .iter()
            .any(|q| q.platform == "codex-desktop" && !q.windows.is_empty()),
        "Account A's quota must be populated before mid-flight switch"
    );

    let fetcher = Arc::new(MidFlightSwitchFetcher {
        auth_path: auth_path.clone(),
        new_auth_json: auth_b,
        swapped: AtomicBool::new(false),
    });
    let mut ctrl = CodexQuotaController::new(auth_path, fetcher);

    let outcome = ctrl.refresh_once(&engine, epoch, true).await;
    assert_eq!(outcome, QuotaPollOutcome::ClearedAccountSwitched);
    // BOTH Account A's prior quota AND the in-flight 5% response MUST be cleared/discarded!
    assert!(
        engine
            .snapshot()
            .quotas
            .iter()
            .all(|q| q.platform != "codex-desktop" || q.windows.is_empty()),
        "old account A quota must be cleared and never contaminate account B"
    );
}


#[tokio::test]
async fn codex_quota_disk_revocation_and_supervisor_unconfirmed_reap_stop_are_enforced() {
    let tmp = TempDir::new("codex-disk-revoke");
    let start_ms = 1_780_450_000_000i64;
    let (engine, _clock) = make_engine(start_ms);
    let mut lanes = BTreeSet::new();
    lanes.insert(BuiltinHostLane::Codex);
    lanes.insert(BuiltinHostLane::Antigravity);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: lanes,
        quota_consent: QuotaConsent {
            codex_network: true,
            ..Default::default()
        },
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    let auth_path = tmp.path.join("auth.json");
    write_private_json(
        &auth_path,
        &json!({
            "tokens": { "access_token": "tok-1", "account_id": "acct-1" }
        }),
    );
    let cfg_path = tmp.path.join("runtime.json");
    write_private_json(
        &cfg_path,
        &json!({
            "schemaVersion": 1,
            "codex": { "quotaNetworkAccessEnabled": true }
        }),
    );

    // Disk runtime.json is deleted/revoked mid-flight while HTTPS fetch is running!
    let cfg_for_fetch = cfg_path.clone();
    struct RevokingFetcher(std::path::PathBuf);
    impl CodexQuotaFetcher for RevokingFetcher {
        fn fetch_usage<'a>(
            &'a self,
            _auth: &'a coding_lights_os_lite::private_files::CodexAuthSnapshot,
        ) -> coding_lights_collector::codex_quota::QuotaFetchFuture<'a> {
            let p = self.0.clone();
            Box::pin(async move {
                let _ = std::fs::remove_file(&p);
                Ok(json!({
                    "rate_limit": {
                        "allowed": true,
                        "limit_reached": false,
                        "primary_window": { "used_percent": 10.0, "reset_at": 1_900_000_000 }
                    }
                }))
            })
        }
    }

    let mut ctrl = CodexQuotaController::new(auth_path, Arc::new(RevokingFetcher(cfg_for_fetch)))
        .with_runtime_config_path(cfg_path);
    let outcome = ctrl.refresh_once(&engine, auth_epoch, true).await;
    assert_eq!(
        outcome,
        QuotaPollOutcome::ClearedRevoked,
        "revoking on-disk runtime.json mid-flight MUST discard fetched Codex quota"
    );

    // If `database-reader` returns `WorkerError::ReapTimeout` during Antigravity revocation,
    // `reconcile_authorization_report` MUST report `Antigravity` in `unconfirmed_stops`!
    let ag_db = tmp
        .path
        .join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db");
    std::fs::create_dir_all(ag_db.parent().unwrap()).unwrap();
    std::fs::write(&ag_db, b"stub").unwrap();
    let cfg_ag = tmp.path.join("runtime.json");
    write_private_json(
        &cfg_ag,
        &json!({
            "schemaVersion": 1,
            "antigravity": { "hookAccessEnabled": true }
        }),
    );

    let reader_reap_fail = Arc::new(MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::ReapTimeout)),
    });
    let mut sup = CollectorSupervisor::new(
        engine.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path),
        Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
            pid: 7777,
            parent_pid: 1,
            started_at_ms: start_ms - 5_000,
            start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
            birth_us: (1_780_449_995, 0),
            executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        }])),
        reader_reap_fail,
    )
    .with_poll_interval(Duration::from_millis(20));
    let mut ag_only = BTreeSet::new();
    ag_only.insert(BuiltinHostLane::Antigravity);
    sup.reconcile_authorization(AuthorizationSnapshot {
        enabled_lanes: ag_only,
        ..Default::default()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    let report = sup
        .reconcile_authorization_report(AuthorizationSnapshot::default())
        .await;
    assert!(
        report.unconfirmed_stops.contains(&BuiltinHostLane::Antigravity),
        "ReapTimeout during Antigravity reader MUST surface in unconfirmed_stops: {:?}",
        report.unconfirmed_stops
    );
    sup.shutdown().await;
}


#[tokio::test]
async fn codex_quota_revocation_cancels_inflight_network_probe_immediately() {
    use coding_lights_collector::codex_quota::{
        CodexQuotaFetchError, CodexQuotaFetcher, QuotaFetchFuture,
    };
    use coding_lights_os_lite::private_files::CodexAuthSnapshot;
    use std::sync::atomic::AtomicBool;

    struct BlockingFetcher {
        started: Arc<tokio::sync::Notify>,
        dropped_early: Arc<AtomicBool>,
    }

    struct DropGuard(Arc<AtomicBool>);
    impl Drop for DropGuard {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    impl CodexQuotaFetcher for BlockingFetcher {
        fn fetch_usage<'a>(&'a self, _auth: &'a CodexAuthSnapshot) -> QuotaFetchFuture<'a> {
            let started = self.started.clone();
            let dropped = self.dropped_early.clone();
            Box::pin(async move {
                let _guard = DropGuard(dropped);
                started.notify_one();
                tokio::time::sleep(Duration::from_secs(5)).await;
                Err(CodexQuotaFetchError::Network)
            })
        }
    }

    let tmp = TempDir::new("codex-quota-cancel");
    let codex_dir = tmp.path.join(".codex");
    fs::create_dir_all(&codex_dir).unwrap();
    write_private_json(
        &codex_dir.join("auth.json"),
        &json!({
            "tokens": {
                "access_token": "tok-inflight-cancel",
                "account_id": "acct-cancel"
            }
        }),
    );
    write_private_json(
        &tmp.path.join("runtime.json"),
        &json!({
            "schemaVersion": 1,
            "codex": { "quotaNetworkAccessEnabled": true }
        }),
    );

    let engine = EngineHandle::new_live();
    let started = Arc::new(tokio::sync::Notify::new());
    let dropped_early = Arc::new(AtomicBool::new(false));
    let fetcher = Arc::new(BlockingFetcher {
        started: started.clone(),
        dropped_early: dropped_early.clone(),
    });
    let mut sup = CollectorSupervisor::new(
        engine.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path),
        Arc::new(MockProcessEnumerator::complete(Vec::new())),
        Arc::new(MockReaderClient {
            handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
        }),
    )
    .with_poll_interval(Duration::from_secs(60))
    .with_codex_quota_fetcher(fetcher);

    sup.reconcile_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        quota_consent: QuotaConsent {
            codex_network: true,
            ..Default::default()
        },
        ..Default::default()
    })
    .await;

    tokio::time::timeout(Duration::from_secs(2), started.notified())
        .await
        .expect("in-flight quota fetch must start");

    let t0 = std::time::Instant::now();
    sup.reconcile_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        quota_consent: QuotaConsent::default(),
        ..Default::default()
    })
    .await;
    let elapsed = t0.elapsed();
    assert!(
        elapsed < Duration::from_millis(500),
        "revoking codex quota consent must cancel in-flight fetch immediately (took {elapsed:?})"
    );
    assert!(
        dropped_early.load(Ordering::SeqCst),
        "in-flight fetch future must be dropped on revocation"
    );
    sup.shutdown().await;

    // Direct ON-DISK revocation (atomic replace of `runtime.json` WITHOUT calling supervisor
    // `reconcile_authorization`) MUST ALSO immediately cancel & drop the in-flight HTTPS future!
    let started_disk = Arc::new(tokio::sync::Notify::new());
    let dropped_disk = Arc::new(AtomicBool::new(false));
    let fetcher_disk = Arc::new(BlockingFetcher {
        started: started_disk.clone(),
        dropped_early: dropped_disk.clone(),
    });
    let engine_disk = EngineHandle::new_live();
    let plan_disk = engine_disk.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        quota_consent: QuotaConsent {
            codex_network: true,
            ..Default::default()
        },
        ..Default::default()
    });
    let cfg_path = tmp.path.join("runtime-disk-revoke.json");
    write_private_json(
        &cfg_path,
        &json!({
            "schemaVersion": 1,
            "codex": { "quotaNetworkAccessEnabled": true }
        }),
    );
    // Seed a previously published Codex network quota sample using the EXACT real
    // auth file generation (so the pre-fetch `in_use` update preserves it!), verify it is STILL live
    // after probe start AND after concurrent Re-check epoch bump, and ONLY then revoke on disk!
    let real_auth_gen = coding_lights_os_lite::private_files::read_codex_auth(&codex_dir.join("auth.json"))
        .expect("read test codex auth")
        .generation;
    let pre_sample = quota_sample_from_wham_usage(
        &json!({
            "rate_limit": {
                "primary_window": { "used_percent": 50.0, "limit_window_seconds": 18000, "reset_after_seconds": 3600 }
            }
        }),
        engine_disk.now_ms(),
    )
    .expect("valid sample");
    engine_disk
        .observe_quota(
            Some(plan_disk.authorization_epoch),
            &QuotaObservation {
                platform: "codex-desktop".to_owned(),
                sample: Some(pre_sample.clone()),
                in_use: Some(true),
                clear: None,
                observed_at_ms: Some(engine_disk.now_ms()),
                source_generation: Some(real_auth_gen.clone()),
            },
        )
        .unwrap();

    let mut ctrl = CodexQuotaController::new(codex_dir.join("auth.json"), fetcher_disk.clone())
        .with_runtime_config_path(cfg_path.clone());
    let engine_task = engine_disk.clone();
    let epoch_disk = plan_disk.authorization_epoch;
    let probe_task = tokio::spawn(async move {
        ctrl.refresh_once(&engine_task, epoch_disk, true).await
    });
    tokio::time::timeout(Duration::from_secs(1), started_disk.notified())
        .await
        .expect("direct-disk probe should start promptly");

    // Simulate concurrent Re-check bumping authorization_epoch WHILE the fetch is in flight!
    let plan_recheck = engine_disk.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        quota_consent: QuotaConsent {
            codex_network: true,
            ..Default::default()
        },
        ..Default::default()
    });
    assert!(plan_recheck.authorization_epoch > epoch_disk);
    // Anti-tautology guard: prove pre-published quota is STILL live right BEFORE disk revocation!
    assert!(
        engine_disk
            .snapshot()
            .quotas
            .iter()
            .any(|q| q.platform == "codex-desktop"),
        "pre-published codex quota MUST still be live after probe start and Re-check before disk revocation"
    );

    let disk_revoke_started = std::time::Instant::now();
    let tmp_cfg = tmp.path.join("runtime-disk-revoke.json.tmp");
    write_private_json(
        &tmp_cfg,
        &json!({
            "schemaVersion": 1,
            "codex": { "quotaNetworkAccessEnabled": false }
        }),
    );
    fs::rename(&tmp_cfg, &cfg_path).unwrap();

    let outcome = tokio::time::timeout(Duration::from_secs(1), probe_task)
        .await
        .expect("direct on-disk revocation MUST cancel in-flight 5s probe promptly")
        .unwrap();
    let disk_elapsed = disk_revoke_started.elapsed();
    assert_eq!(outcome, QuotaPollOutcome::ClearedRevoked);
    assert!(
        dropped_disk.load(Ordering::SeqCst),
        "in-flight HTTPS future MUST be dropped immediately on direct disk revocation"
    );
    assert!(
        disk_elapsed < Duration::from_millis(500),
        "direct disk revocation took too long: {disk_elapsed:?}"
    );
    assert!(
        !engine_disk
            .snapshot()
            .quotas
            .iter()
            .any(|q| q.platform == "codex-desktop"),
        "pre-published Codex network quota MUST be cleared even after concurrent epoch bump!"
    );

    // entry-point check: stale epoch + disk already revoked BEFORE refresh_once starts
    // MUST still clear published quota instead of returning StaleEpochRejected early!
    engine_disk
        .observe_quota(
            Some(plan_recheck.authorization_epoch),
            &QuotaObservation {
                platform: "codex-desktop".to_owned(),
                sample: Some(pre_sample),
                in_use: Some(true),
                clear: None,
                observed_at_ms: Some(engine_disk.now_ms()),
                source_generation: Some(real_auth_gen),
            },
        )
        .unwrap();
    assert!(engine_disk.snapshot().quotas.iter().any(|q| q.platform == "codex-desktop"));
    let mut ctrl_entry = CodexQuotaController::new(codex_dir.join("auth.json"), fetcher_disk)
        .with_runtime_config_path(cfg_path);
    let entry_out = ctrl_entry
        .refresh_once(&engine_disk, epoch_disk, true)
        .await;
    assert_eq!(entry_out, QuotaPollOutcome::Disabled);
    assert!(
        !engine_disk.snapshot().quotas.iter().any(|q| q.platform == "codex-desktop"),
        "entry-point stale epoch with disk revoked MUST still clear published quota"
    );
}


#[tokio::test]
async fn codex_receipt_causality_and_cold_boot_global_state_project_assignment() {
    use coding_lights_collector::hosts::codex::CodexCollector;
    use coding_lights_os_lite::reader_protocol::{
        CodexColdBootUnread, CodexGlobalStateResponse, CodexStateDbResponse, CodexTurnReadReceipt,
    };
    use std::sync::Mutex;

    let tmp = TempDir::new("codex-causality");
    let start_ms = 1_780_600_000_000i64;
    let (engine, clock) = make_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    let codex_dir = tmp.path.join(".codex");
    let support_dir = tmp.path.join("support");
    let repo_dir = tmp.path.join("work").join("assigned-repo");
    fs::create_dir_all(&codex_dir).unwrap();
    fs::create_dir_all(&support_dir).unwrap();
    fs::create_dir_all(&repo_dir).unwrap();
    let canon_repo = fs::canonicalize(&repo_dir).unwrap();
    let b64url = |bytes: &[u8]| -> String {
        const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
            let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            }
            if chunk.len() > 2 {
                out.push(TABLE[(n & 0x3f) as usize] as char);
            }
        }
        out
    };
    let jwt_payload = json!({
        "exp": (start_ms / 1000) + 3600,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-causality",
            "user_id": "user-causality"
        }
    });
    let fake_jwt = format!(
        "{}.{}.sig",
        b64url(br#"{"alg":"none"}"#),
        b64url(jwt_payload.to_string().as_bytes())
    );
    write_private_json(
        &codex_dir.join("auth.json"),
        &json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "access_token": fake_jwt,
                "account_id": "acct-causality"
            }
        }),
    );
    // Create placeholder SQLite files so collector invokes the reader mock.
    fs::write(codex_dir.join("state_5.sqlite"), b"placeholder").unwrap();
    fs::write(codex_dir.join(".codex-global-state.sqlite"), b"placeholder").unwrap();
    write_private_json(
        &support_dir.join("runtime.json"),
        &json!({
            "schemaVersion": 1,
            "codex": { "sessionAccessEnabled": true }
        }),
    );

    let thread_a = "00000000-0000-4000-8000-0000000000a1";
    let thread_b = "00000000-0000-4000-8000-0000000000b2";
    let cold_thread = "00000000-0000-4000-8000-0000000000c3";
    let hash_b1 = "1111111111111111111111111111111111111111111111111111111111111111";
    let hash_b2 = "2222222222222222222222222222222222222222222222222222222222222222";
    let hash_a1 = "3333333333333333333333333333333333333333333333333333333333333333";
    let hash_cold = "4444444444444444444444444444444444444444444444444444444444444444";

    let receipts_state: Arc<Mutex<BTreeMap<String, CodexTurnReadReceipt>>> =
        Arc::new(Mutex::new(BTreeMap::new()));
    let receipts_clone = receipts_state.clone();
    let repo_str = canon_repo.to_string_lossy().into_owned();
    let reader = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(r) => Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                loaded: true,
                error_code: None,
                receipts_table_available: true,
                cold_boot_available: r.include_cold_boot_unread,
                receipts_by_thread: receipts_clone.lock().unwrap().clone(),
                non_interactive_thread_ids: Vec::new(),
                cold_boot_unread: if r.include_cold_boot_unread {
                    vec![CodexColdBootUnread {
                        thread_id: cold_thread.to_owned(),
                        last_published_turn_hash: hash_cold.to_owned(),
                        revision: "rev-cold-init".to_owned(),
                    }]
                } else {
                    Vec::new()
                },
                presentations: None,
                presentations_failed: false,
            })),
            ReaderRequest::CodexGlobalState(_) => {
                let mut roots = BTreeMap::new();
                roots.insert(
                    "local-00000000000000000000000000000001".to_owned(),
                    vec![repo_str.clone()],
                );
                let mut assignments = BTreeMap::new();
                assignments.insert(
                    cold_thread.to_owned(),
                    "local-00000000000000000000000000000001".to_owned(),
                );
                Ok(ReaderResponse::CodexGlobalState(CodexGlobalStateResponse {
                    loaded: true,
                    error_code: None,
                    local_projects_loaded: true,
                    thread_project_assignments_loaded: true,
                    thread_project_mappings_complete: true,
                    project_roots_by_id: roots,
                    thread_project_ids: assignments,
                    projectless_thread_ids: Vec::new(),
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };

    let proc_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 9901,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
        birth_us: (1_780_599_995, 0),
        executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let (_tx, cancel_rx) = watch::channel(false);
    let mut collector = CodexCollector::new(CollectorPaths::new(&tmp.path, &support_dir));

    // Poll 1: Cold-boot unread thread MUST be assigned to `assigned-repo` via `.codex-global-state.sqlite`!
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 1 }, cancel_rx.clone())
        .await
        .unwrap();
    let cold_task = engine
        .snapshot()
        .projects
        .iter()
        .find(|p| p.project_name == "assigned-repo")
        .and_then(|p| p.tasks.iter().find(|t| t.task_id == cold_thread))
        .cloned();
    assert!(
        cold_task.as_ref().is_some_and(|t| t.current_status == "waiting_confirm"),
        "cold-boot unread thread must resolve its project from .codex-global-state.sqlite and light yellow"
    );
    // Mark cold_thread read so subsequent assertions focus purely on thread_b causality AND prove backfill read receipt clears it!
    receipts_state.lock().unwrap().insert(
        cold_thread.to_owned(),
        CodexTurnReadReceipt::Read {
            last_published_turn_hash: hash_cold.to_owned(),
            revision: "rev-cold".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 2 }, cancel_rx.clone())
        .await
        .unwrap();
    let cold_after = engine
        .snapshot()
        .projects
        .iter()
        .find(|p| p.project_name == "assigned-repo")
        .and_then(|p| p.tasks.iter().find(|t| t.task_id == cold_thread))
        .cloned()
        .unwrap();
    assert_eq!(
        cold_after.current_status, "confirmed",
        "cold-boot unread thread must transition to confirmed via codex_unread_completion_id read receipt proof"
    );

    // Seed sibling thread_a (running) and thread_b (Stop #1 on turn b1).
    let send_ev = |ev: serde_json::Value| {
        assert!(engine.process_authorized_event(auth_epoch, &ev).unwrap().decision.ok);
    };
    send_ev(json!({
        "kind": "turn", "op": "begin", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_a, "timestamp": format_iso_ms(start_ms + 100),
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    send_ev(json!({
        "kind": "turn", "op": "reply", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_b, "timestamp": format_iso_ms(start_ms + 200),
        "completion_id": "a".repeat(64),
        "order": { "turn_id": hash_b1 },
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    // Settle Codex 750ms reply timer.
    clock.store(start_ms + 1_100, Ordering::SeqCst);
    engine.tick();
    let find_b = || {
        engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == thread_b)
            .cloned()
            .unwrap()
    };
    assert_eq!(find_b().current_status, "waiting_confirm");

    // 1. Confirm Stop #1 on turn b1 with rev-1.
    receipts_state.lock().unwrap().insert(
        thread_b.to_owned(),
        CodexTurnReadReceipt::Read {
            last_published_turn_hash: hash_b1.to_owned(),
            revision: "rev-1".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 3 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(find_b().current_status, "confirmed");

    // 2. Continue SAME turn b1 (progress + Stop #2 with fresh completion_id).
    //    Stale rev-1 and sibling thread_a receipt MUST NOT confirm Stop #2!
    clock.store(start_ms + 2_000, Ordering::SeqCst);
    send_ev(json!({
        "kind": "turn", "op": "progress", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_b, "timestamp": format_iso_ms(start_ms + 2_000),
        "order": { "turn_id": hash_b1 },
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    send_ev(json!({
        "kind": "turn", "op": "reply", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_b, "timestamp": format_iso_ms(start_ms + 2_100),
        "completion_id": "b".repeat(64),
        "order": { "turn_id": hash_b1 },
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    clock.store(start_ms + 3_000, Ordering::SeqCst);
    engine.tick();
    assert_eq!(find_b().current_status, "waiting_confirm");
    receipts_state.lock().unwrap().insert(
        thread_a.to_owned(),
        CodexTurnReadReceipt::Read {
            last_published_turn_hash: hash_a1.to_owned(),
            revision: "rev-a".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 4 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(
        find_b().current_status,
        "waiting_confirm",
        "consumed rev-1 and sibling thread_a receipt MUST NOT clear Stop #2 on same turn b1"
    );

    // 3. Fresh rev-2 confirms Stop #2 on turn b1.
    receipts_state.lock().unwrap().insert(
        thread_b.to_owned(),
        CodexTurnReadReceipt::Read {
            last_published_turn_hash: hash_b1.to_owned(),
            revision: "rev-2".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 5 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(find_b().current_status, "confirmed");

    // 3b. Stop #3 on SAME turn b1 — if revision rolls back to already-consumed `rev-1`
    //     after `rev-2` was consumed (`rev-1 -> rev-2 -> rev-1`), `rev-1` MUST STILL be rejected!
    clock.store(start_ms + 3_200, Ordering::SeqCst);
    send_ev(json!({
        "kind": "turn", "op": "progress", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_b, "timestamp": format_iso_ms(start_ms + 3_200),
        "order": { "turn_id": hash_b1 },
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    send_ev(json!({
        "kind": "turn", "op": "reply", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_b, "timestamp": format_iso_ms(start_ms + 3_250),
        "completion_id": "d".repeat(64),
        "order": { "turn_id": hash_b1 },
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    clock.store(start_ms + 3_950, Ordering::SeqCst);
    engine.tick();
    assert_eq!(find_b().current_status, "waiting_confirm");
    receipts_state.lock().unwrap().insert(
        thread_b.to_owned(),
        CodexTurnReadReceipt::Read {
            last_published_turn_hash: hash_b1.to_owned(),
            revision: "rev-1".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 50 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(
        find_b().current_status,
        "waiting_confirm",
        "previously consumed rev-1 MUST remain rejected after rev-2 was consumed"
    );
    // Confirm Stop #3 with fresh rev-2b before continuing to turn b2.
    receipts_state.lock().unwrap().insert(
        thread_b.to_owned(),
        CodexTurnReadReceipt::Read {
            last_published_turn_hash: hash_b1.to_owned(),
            revision: "rev-2b".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 51 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(find_b().current_status, "confirmed");

    // 4. New turn b2 finishes; lagging read receipt still referencing old turn b1 MUST NOT clear b2!
    clock.store(start_ms + 4_000, Ordering::SeqCst);
    send_ev(json!({
        "kind": "turn", "op": "begin", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_b, "timestamp": format_iso_ms(start_ms + 4_000),
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    send_ev(json!({
        "kind": "turn", "op": "reply", "via": "hook", "agent": "codex-desktop", "platform": "macos",
        "project_id": "proj-codex", "task_id": thread_b, "timestamp": format_iso_ms(start_ms + 4_100),
        "completion_id": "c".repeat(64),
        "order": { "turn_id": hash_b2 },
        "workspace": { "project_name": "CodexProj", "cwd": canon_repo },
        "session": { "surface": "desktop" }
    }));
    clock.store(start_ms + 5_000, Ordering::SeqCst);
    engine.tick();
    assert_eq!(find_b().current_status, "waiting_confirm");
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 6 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(
        find_b().current_status,
        "waiting_confirm",
        "lagging receipt for old turn b1 MUST NOT clear turn b2"
    );

    // 5. Unread receipt for b2 keeps b2 yellow; fresh Read receipt (rev-4) clears b2!
    receipts_state.lock().unwrap().insert(
        thread_b.to_owned(),
        CodexTurnReadReceipt::Unread {
            last_published_turn_hash: hash_b2.to_owned(),
            revision: "rev-3".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 7 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(find_b().current_status, "waiting_confirm");

    receipts_state.lock().unwrap().insert(
        thread_b.to_owned(),
        CodexTurnReadReceipt::Read {
            last_published_turn_hash: hash_b2.to_owned(),
            revision: "rev-4".to_owned(),
        },
    );
    collector
        .poll_once(&engine, &proc_enum, Some(&reader), SampleMeta { auth_epoch, run: 1, seq: 8 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(find_b().current_status, "confirmed");

    // 6. Corrupt `.codex-global-state.json` (invalid projectId) fails closed WITHOUT
    //    fabricating `未关联项目` or freezing cold-boot state, and recovers cleanly once valid!
    fs::remove_file(codex_dir.join(".codex-global-state.sqlite")).unwrap();
    let json_repo = tmp.path.join("work").join("json-fallback-repo");
    fs::create_dir_all(&json_repo).unwrap();
    let canon_json_repo = fs::canonicalize(&json_repo).unwrap();
    write_private_json(
        &codex_dir.join(".codex-global-state.json"),
        &json!({
            "local-projects": {
                "bad-project-id": {
                    "id": "bad-project-id",
                    "rootPaths": [canon_json_repo.to_string_lossy()]
                }
            },
            "thread-project-assignments": {
                cold_thread: {
                    "projectKind": "local",
                    "projectId": "bad-project-id"
                }
            }
        }),
    );
    let (engine2, _) = make_engine(start_ms);
    let plan2 = engine2.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let mut collector2 = CodexCollector::new(CollectorPaths::new(&tmp.path, &support_dir));
    let corrupt_out = collector2
        .poll_once(
            &engine2,
            &proc_enum,
            Some(&reader),
            SampleMeta {
                auth_epoch: plan2.authorization_epoch,
                run: 1,
                seq: 1,
            },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert!(corrupt_out.enhancer_failed, "invalid local projectId must fail closed");
    assert!(
        engine2.snapshot().projects.iter().all(|p| p.tasks.iter().all(|t| t.task_id != cold_thread)),
        "failed project assignment read MUST NOT fabricate an unlinked task"
    );

    // Repair `.codex-global-state.json` with a valid 32-hex `local-` projectId -> retries and succeeds!
    let valid_json_pid = "local-00000000000000000000000000000002";
    write_private_json(
        &codex_dir.join(".codex-global-state.json"),
        &json!({
            "local-projects": {
                valid_json_pid: {
                    "id": valid_json_pid,
                    "rootPaths": [canon_json_repo.to_string_lossy()]
                }
            },
            "thread-project-assignments": {
                cold_thread: {
                    "projectKind": "local",
                    "projectId": valid_json_pid
                }
            }
        }),
    );
    collector2
        .poll_once(
            &engine2,
            &proc_enum,
            Some(&reader),
            SampleMeta {
                auth_epoch: plan2.authorization_epoch,
                run: 1,
                seq: 2,
            },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    let json_cold_task = engine2
        .snapshot()
        .projects
        .iter()
        .find(|p| p.project_name == "json-fallback-repo")
        .and_then(|p| p.tasks.iter().find(|t| t.task_id == cold_thread))
        .cloned();
    assert!(
        json_cold_task.is_some(),
        "cold-boot unread thread must fall back to .codex-global-state.json when sqlite is absent"
    );

    // 7. Account switch during the 2nd async DB read (CodexGlobalState) MUST drop Account A's
    //    cold-boot unread completely and NOT commit any event!
    fs::write(codex_dir.join(".codex-global-state.sqlite"), b"placeholder").unwrap();
    let auth_path_for_switch = codex_dir.join("auth.json");
    let jwt_b_payload = json!({
        "exp": (start_ms / 1000) + 3600,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-B-switched",
            "user_id": "user-B-switched"
        }
    });
    let fake_jwt_b = format!(
        "{}.{}.sig",
        b64url(br#"{"alg":"none"}"#),
        b64url(jwt_b_payload.to_string().as_bytes())
    );
    let repo_str_switch = canon_repo.to_string_lossy().into_owned();
    let switch_reader = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(r) => Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                loaded: true,
                error_code: None,
                receipts_table_available: true,
                cold_boot_available: r.include_cold_boot_unread,
                receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                cold_boot_unread: vec![CodexColdBootUnread {
                    thread_id: cold_thread.to_owned(),
                    last_published_turn_hash: hash_cold.to_owned(),
                    revision: "rev-a-switch".to_owned(),
                }],
                presentations: None,
                presentations_failed: false,
            })),
            ReaderRequest::CodexGlobalState(_) => {
                // Switch account on disk WHILE the 2nd async DB read is in flight!
                write_private_json(
                    &auth_path_for_switch,
                    &json!({
                        "auth_mode": "chatgpt",
                        "tokens": {
                            "access_token": fake_jwt_b,
                            "account_id": "acct-B-switched"
                        }
                    }),
                );
                let mut roots = BTreeMap::new();
                roots.insert(
                    "local-00000000000000000000000000000001".to_owned(),
                    vec![repo_str_switch.clone()],
                );
                let mut assignments = BTreeMap::new();
                assignments.insert(
                    cold_thread.to_owned(),
                    "local-00000000000000000000000000000001".to_owned(),
                );
                Ok(ReaderResponse::CodexGlobalState(CodexGlobalStateResponse {
                    loaded: true,
                    error_code: None,
                    local_projects_loaded: true,
                    thread_project_assignments_loaded: true,
                    thread_project_mappings_complete: true,
                    project_roots_by_id: roots,
                    thread_project_ids: assignments,
                    projectless_thread_ids: Vec::new(),
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };
    let (engine3, _) = make_engine(start_ms);
    let plan3 = engine3.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let mut collector3 = CodexCollector::new(CollectorPaths::new(&tmp.path, &support_dir));
    collector3
        .poll_once(
            &engine3,
            &proc_enum,
            Some(&switch_reader),
            SampleMeta {
                auth_epoch: plan3.authorization_epoch,
                run: 1,
                seq: 1,
            },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        engine3.snapshot().projects.iter().all(|p| p.tasks.iter().all(|t| t.task_id != cold_thread)),
        "account switch during 2nd async DB read MUST prevent committing old account's cold-boot unread"
    );

    // 8. `CodexGlobalState` returning `WorkerError::ReapTimeout` MUST propagate
    //    `worker_stop_unconfirmed` through `CodexCollector` AND `CollectorSupervisor::shutdown_report()`!
    let reap_fail_reader = Arc::new(MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(r) => Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                loaded: true,
                error_code: None,
                receipts_table_available: true,
                cold_boot_available: r.include_cold_boot_unread,
                receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                cold_boot_unread: vec![CodexColdBootUnread {
                    thread_id: cold_thread.to_owned(),
                    last_published_turn_hash: hash_cold.to_owned(),
                    revision: "rev-reap".to_owned(),
                }],
                presentations: None,
                presentations_failed: false,
            })),
            ReaderRequest::CodexGlobalState(_) => Err(WorkerError::ReapTimeout),
            _ => Err(WorkerError::ProtocolFailed),
        }),
    });
    let (engine4, _) = make_engine(start_ms);
    let mut sup4 = CollectorSupervisor::new(
        engine4,
        CollectorPaths::new(&tmp.path, &support_dir),
        Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
            pid: 9901,
            parent_pid: 1,
            started_at_ms: start_ms - 5_000,
            start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
            birth_us: (1_780_599_995, 0),
            executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        }])),
        reap_fail_reader,
    )
    .with_poll_interval(Duration::from_secs(60));
    sup4.reconcile_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let unconfirmed_on_shutdown = sup4.shutdown_report().await;
    assert_eq!(
        unconfirmed_on_shutdown,
        vec![BuiltinHostLane::Codex],
        "CodexGlobalState ReapTimeout MUST surface via shutdown_report()"
    );

    // 9. (unmapped thread does NOT freeze cold-boot), (`Partial` does NOT
    //    wipe backfill sessions), and (account switch while `state_5.sqlite` is missing
    //    STILL retires old account's backfill sessions)!
    fs::remove_file(codex_dir.join(".codex-global-state.sqlite")).unwrap();
    // Write valid empty global state dicts (cold_thread not yet written!).
    write_private_json(
        &codex_dir.join(".codex-global-state.json"),
        &json!({
            "local-projects": {},
            "thread-project-assignments": {}
        }),
    );
    let (engine5, _) = make_engine(start_ms);
    let plan5 = engine5.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let mut collector5 = CodexCollector::new(CollectorPaths::new(&tmp.path, &support_dir));
    let unmapped_out = collector5
        .poll_once(
            &engine5,
            &proc_enum,
            Some(&reader),
            SampleMeta { auth_epoch: plan5.authorization_epoch, run: 1, seq: 1 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        unmapped_out.enhancer_failed,
        "unmapped cold-boot thread must fail-closed without freezing cold_boot_initialized"
    );
    // Next poll after assignment is written MUST succeed (proving cold_boot_initialized was NOT frozen!).
    write_private_json(
        &codex_dir.join(".codex-global-state.json"),
        &json!({
            "local-projects": {
                valid_json_pid: {
                    "id": valid_json_pid,
                    "rootPaths": [canon_json_repo.to_string_lossy()]
                }
            },
            "thread-project-assignments": {
                cold_thread: { "projectKind": "local", "projectId": valid_json_pid }
            }
        }),
    );
    collector5
        .poll_once(
            &engine5,
            &proc_enum,
            Some(&reader),
            SampleMeta { auth_epoch: plan5.authorization_epoch, run: 1, seq: 2 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        engine5
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == cold_thread),
        "retry after assignment appears MUST emit cold-boot unread task"
    );

    // BOTH empty Partial AND non-empty truncated Partial (2 Desktop PIDs -> 1 Desktop PID)
    // MUST NOT retire active backfill sessions!
    let two_desktops = MockProcessEnumerator::complete(vec![
        ProcessRow {
            pid: 9901,
            parent_pid: 1,
            started_at_ms: start_ms - 5_000,
            start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
            birth_us: (1_780_599_995, 0),
            executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        },
        ProcessRow {
            pid: 9902,
            parent_pid: 1,
            started_at_ms: start_ms - 4_000,
            start_identity: "Mon Jun  1 10:00:01 2026".to_owned(),
            birth_us: (1_780_599_996, 0),
            executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        },
    ]);
    collector5
        .poll_once(
            &engine5,
            &two_desktops,
            Some(&reader),
            SampleMeta { auth_epoch: plan5.authorization_epoch, run: 1, seq: 3 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    // Establish cold_thread under two_desktops and capture its EXACT generation (anti-re-emit proof!).
    let orig_cold_gen = engine5
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == cold_thread)
        .map(|t| t.generation.clone())
        .expect("cold_thread must be active under two_desktops");
    let partial_one_desktop = MockProcessEnumerator::partial(vec![ProcessRow {
        pid: 9901,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
        birth_us: (1_780_599_995, 0),
        executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let forbid_cold_rescan = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(r) => {
                assert!(
                    !r.include_cold_boot_unread,
                    "non-empty Partial MUST NOT reset cold_boot_initialized or trigger cold rescan"
                );
                Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                    loaded: true,
                    error_code: None,
                    receipts_table_available: true,
                    cold_boot_available: false,
                    receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                    cold_boot_unread: Vec::new(),
                    presentations: None,
                    presentations_failed: false,
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };
    collector5
        .poll_once(
            &engine5,
            &partial_one_desktop,
            Some(&forbid_cold_rescan),
            SampleMeta { auth_epoch: plan5.authorization_epoch, run: 1, seq: 4 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    let gen_after_nonempty_partial = engine5
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == cold_thread)
        .map(|t| t.generation.clone());
    assert_eq!(
        gen_after_nonempty_partial.as_deref(),
        Some(orig_cold_gen.as_str()),
        "non-empty truncated Partial MUST preserve exact backfill task generation without retiring"
    );
    let partial_empty = MockProcessEnumerator::partial(Vec::new());
    collector5
        .poll_once(
            &engine5,
            &partial_empty,
            Some(&forbid_cold_rescan),
            SampleMeta { auth_epoch: plan5.authorization_epoch, run: 1, seq: 5 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        engine5
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == cold_thread)
            .map(|t| t.generation.clone())
            .as_deref(),
        Some(orig_cold_gen.as_str()),
        "empty Partial process snapshot MUST preserve exact backfill task generation"
    );

    // Switch to Account C AND bump authorization_epoch MID-POLL (inside
    // `CodexStateDb` reader AFTER core presence/sample already succeeded at `plan5.authorization_epoch`!).
    // `retire_active_backfill_sessions` is ACTUALLY REACHED and REJECTED by stale epoch -> collector
    // MUST preserve old account scope so the next poll at `plan5_bumped` retries even after `state_5.sqlite` is removed!
    let jwt_c_payload = json!({
        "exp": (start_ms / 1000) + 3600,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-C-missing-db",
            "user_id": "user-C-missing-db"
        }
    });
    let fake_jwt_c = format!(
        "{}.{}.sig",
        b64url(br#"{"alg":"none"}"#),
        b64url(jwt_c_payload.to_string().as_bytes())
    );
    let auth_path_c = codex_dir.join("auth.json");
    let engine5_for_bump = engine5.clone();
    let bumped_epoch_slot = Arc::new(Mutex::new(0u64));
    let bumped_epoch_slot_c = bumped_epoch_slot.clone();
    let mid_poll_switch_and_bump_reader = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(_) => {
                write_private_json(
                    &auth_path_c,
                    &json!({
                        "auth_mode": "chatgpt",
                        "tokens": { "access_token": fake_jwt_c, "account_id": "acct-C-missing-db" }
                    }),
                );
                let plan_b = engine5_for_bump.commit_authorization(AuthorizationSnapshot {
                    enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                    ..Default::default()
                });
                *bumped_epoch_slot_c.lock().unwrap() = plan_b.authorization_epoch;
                Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                    loaded: true,
                    error_code: None,
                    receipts_table_available: true,
                    cold_boot_available: false,
                    receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                    cold_boot_unread: Vec::new(),
                    presentations: None,
                    presentations_failed: false,
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };
    collector5
        .poll_once(
            &engine5,
            &two_desktops,
            Some(&mid_poll_switch_and_bump_reader),
            SampleMeta { auth_epoch: plan5.authorization_epoch, run: 1, seq: 6 },
            cancel_rx.clone(),
        )
        .await
        .expect("core sample succeeded before mid-poll epoch bump");
    let bumped_epoch = *bumped_epoch_slot.lock().unwrap();
    assert!(bumped_epoch > plan5.authorization_epoch);
    // Verify retirement WAS rejected on the mid-poll attempt so cold_thread is STILL present right now!
    assert!(
        engine5
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == cold_thread),
        "setup proof: stale-epoch retirement inside mid-poll switch MUST have been rejected"
    );

    // Now remove `state_5.sqlite` and run next poll at `bumped_epoch` -> MUST retry retirement and clear cold_thread!
    fs::remove_file(codex_dir.join("state_5.sqlite")).unwrap();
    collector5
        .poll_once(
            &engine5,
            &two_desktops,
            Some(&forbid_cold_rescan),
            SampleMeta { auth_epoch: bumped_epoch, run: 1, seq: 7 },
            cancel_rx,
        )
        .await
        .unwrap();
    assert!(
        engine5
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .all(|t| t.task_id != cold_thread),
        "account switch across concurrent Re-check with missing state_5.sqlite MUST retry and retire old backfill tasks"
    );
}

#[tokio::test]
async fn codex_p0_01_atomic_runtime_snapshot_and_p1_01_title_revocation_and_p1_02_capacity_retry() {
    use coding_lights_collector::hosts::codex::CodexCollector;
    use coding_lights_core::limits::MAX_SESSIONS;
    use coding_lights_os_lite::reader_protocol::{
        CodexColdBootUnread, CodexGlobalStateResponse, CodexPresentationRow, CodexStateDbResponse,
    };
    use std::sync::Mutex;

    fn b64url(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = *chunk.get(1).unwrap_or(&0) as u32;
            let b2 = *chunk.get(2).unwrap_or(&0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((n >> 6) & 63) as usize] as char);
            }
            if chunk.len() > 2 {
                out.push(TABLE[(n & 63) as usize] as char);
            }
        }
        out
    }

    let start_ms = 1_780_510_000_000i64;
    let (engine, _) = make_manual_engine(start_ms);
    let mut enabled = BTreeSet::new();
    enabled.insert(BuiltinHostLane::Codex);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: enabled.clone(),
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    let tmp = TempDir::new("codex-consent-scope");
    let support = tmp.path.join("support");
    let codex_dir = tmp.path.join(".codex");
    let proj_dir = tmp.path.join("proj-a");
    fs::create_dir_all(&support).unwrap();
    fs::create_dir_all(&codex_dir).unwrap();
    fs::create_dir_all(&proj_dir).unwrap();
    let jwt_payload = json!({
        "exp": (start_ms / 1000) + 3600,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-scope-a",
            "user_id": "user-scope-a"
        }
    });
    let fake_jwt = format!(
        "{}.{}.sig",
        b64url(br#"{"alg":"none"}"#),
        b64url(jwt_payload.to_string().as_bytes())
    );
    write_private_json(
        &codex_dir.join("auth.json"),
        &json!({
            "auth_mode": "chatgpt",
            "tokens": { "access_token": fake_jwt, "account_id": "acct-scope-a" }
        }),
    );
    fs::write(codex_dir.join("state_5.sqlite"), b"stub").unwrap();
    fs::write(codex_dir.join(".codex-global-state.sqlite"), b"stub").unwrap();
    let rt_path = support.join("runtime.json");
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": {
                "sessionAccessEnabled": true,
                "conversationMetadataAccessEnabled": true
            }
        }),
    );

    let thread_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let hook_open = json!({
        "kind": "turn",
        "op": "begin",
        "via": "hook",
        "agent": "codex-desktop",
        "platform": "macos",
        "project_id": "proj-codex-p0",
        "task_id": thread_id,
        "timestamp": format_iso_ms(start_ms),
        "workspace": { "project_name": "ProjA", "cwd": proj_dir.to_str().unwrap() },
        "session": { "surface": "desktop" }
    });
    assert!(engine.process_raw_event_http(&hook_open).decision.ok);

    let desktop_row = ProcessRow {
        pid: 4100,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "Mon Jun 1 10:00:00 2026".to_owned(),
        birth_us: (1_780_509_995, 0),
        executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    };
    let proc_enum = MockProcessEnumerator::complete(vec![desktop_row.clone()]);

    let seen_title_queries = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
    let seen_clone = seen_title_queries.clone();
    let reader = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(r) => {
                seen_clone.lock().unwrap().push(r.title_thread_ids.clone());
                let mut presentations = BTreeMap::new();
                if !r.title_thread_ids.is_empty() {
                    presentations.insert(
                        thread_id.to_owned(),
                        Some(CodexPresentationRow {
                            id: thread_id.to_owned(),
                            title: Some("Secret Codex Title".to_owned()),
                            parent_id: None,
                            parent_title: None,
                            relation: None,
                        }),
                    );
                }
                Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                    loaded: true,
                    error_code: None,
                    cold_boot_available: true,
                    receipts_table_available: true,
                    receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                    cold_boot_unread: Vec::new(),
                    presentations: Some(presentations),
                    presentations_failed: false,
                }))
            }
            ReaderRequest::CodexGlobalState(_) => Ok(ReaderResponse::CodexGlobalState(
                CodexGlobalStateResponse {
                    loaded: true,
                    error_code: None,
                    local_projects_loaded: true,
                    thread_project_assignments_loaded: true,
                    thread_project_mappings_complete: true,
                    project_roots_by_id: BTreeMap::new(),
                    thread_project_ids: BTreeMap::new(),
                    projectless_thread_ids: Vec::new(),
                },
            )),
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };

    let mut collector = CodexCollector::new(CollectorPaths::new(&tmp.path, &support));
    let (_tx, rx) = watch::channel(false);

    // 1. Both session + metadata enabled -> title is fetched and displayed.
    collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&reader),
            SampleMeta { auth_epoch: epoch, run: 1, seq: 1 },
            rx.clone(),
        )
        .await
        .unwrap();
    let title_now = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == thread_id)
        .and_then(|t| t.conversation.as_ref().and_then(|c| c.title.clone()));
    assert_eq!(title_now.as_deref(), Some("Secret Codex Title"));

    // 2. Seed a pending reply so `codex_state_db` IS actually queried when metadata
    //    consent is revoked (proving the query ran with empty `title_thread_ids` AND cleared the title!).
    let hook_reply = json!({
        "kind": "turn",
        "op": "reply",
        "via": "hook",
        "agent": "codex-desktop",
        "platform": "macos",
        "project_id": "proj-codex-p0",
        "task_id": thread_id,
        "completion_id": "c".repeat(64),
        "timestamp": format_iso_ms(start_ms + 50),
        "workspace": { "project_name": "ProjA", "cwd": proj_dir.to_str().unwrap() },
        "session": { "surface": "desktop" }
    });
    assert!(engine.process_raw_event_http(&hook_reply).decision.ok);
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": {
                "sessionAccessEnabled": true,
                "conversationMetadataAccessEnabled": false
            }
        }),
    );
    seen_title_queries.lock().unwrap().clear();
    collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&reader),
            SampleMeta { auth_epoch: epoch, run: 1, seq: 2 },
            rx.clone(),
        )
        .await
        .unwrap();
    let title_after_revoke = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == thread_id)
        .and_then(|t| t.conversation.as_ref().and_then(|c| c.title.clone()));
    assert_eq!(
        title_after_revoke, None,
        "revoking metadata consent MUST clear already-stored title from desktop snapshot"
    );
    let recorded_queries = seen_title_queries.lock().unwrap().clone();
    assert!(
        !recorded_queries.is_empty() && recorded_queries.iter().all(|ids| ids.is_empty()),
        "codex_state_db MUST have been invoked for pending receipt with ZERO title_thread_ids: {recorded_queries:?}"
    );

    // 3. Flip runtime.json from `(session=on, title=off)` to `(session=off, title=on)`
    //    during the poll. Because `run_guarded` reads ONE atomic snapshot right before calling
    //    `codex_state_db`, the DB reader MUST NEVER be invoked with `title_thread_ids`!
    struct FlippingEnumerator {
        row: ProcessRow,
        rt_path: PathBuf,
    }
    impl coding_lights_os_lite::process::ProcessEnumerator for FlippingEnumerator {
        fn enumerate_snapshot(&self, now_ms: i64) -> coding_lights_os_lite::process::ProcessSnapshot {
            write_private_json(
                &self.rt_path,
                &json!({
                    "schemaVersion": 1,
                    "codex": {
                        "sessionAccessEnabled": false,
                        "conversationMetadataAccessEnabled": true
                    }
                }),
            );
            coding_lights_os_lite::process::ProcessSnapshot {
                collected_at_ms: now_ms,
                completed_at_ms: now_ms,
                coverage: coding_lights_os_lite::process::ProcessSnapshotCoverage::Complete,
                rows: vec![self.row.clone()],
            }
        }
        fn observe_cwd(&self, _row: &ProcessRow) -> coding_lights_os_lite::process::CwdObservation {
            coding_lights_os_lite::process::CwdObservation::WindowsCwdUnavailable
        }
        fn is_pid_alive(&self, _pid: u32) -> bool {
            true
        }
    }
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": {
                "sessionAccessEnabled": true,
                "conversationMetadataAccessEnabled": false
            }
        }),
    );
    seen_title_queries.lock().unwrap().clear();
    let flipping = FlippingEnumerator {
        row: desktop_row.clone(),
        rt_path: rt_path.clone(),
    };
    collector
        .poll_once(
            &engine,
            &flipping,
            Some(&reader),
            SampleMeta { auth_epoch: epoch, run: 1, seq: 3 },
            rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        seen_title_queries.lock().unwrap().is_empty(),
        "switching (session=on,title=off) -> (session=off,title=on) MUST NEVER query DB titles!"
    );

    // 4. Cold-boot unread rejected by engine capacity limit (`!out.decision.ok`) MUST NOT
    //    freeze `cold_boot_initialized = true`, so unread recovers cleanly once capacity opens up!
    let (cap_engine, _) = make_manual_engine(start_ms);
    let mut cap_lanes = enabled;
    cap_lanes.insert(BuiltinHostLane::Claude);
    let cap_plan = cap_engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: cap_lanes,
        ..Default::default()
    });
    let cap_epoch = cap_plan.authorization_epoch;
    // Fill every live slot up to MAX_SESSIONS so new cold-boot backfill is capacity-rejected!
    for i in 0..MAX_SESSIONS {
        let filler = json!({
            "kind": "turn",
            "op": "begin",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": format!("proj-filler-{i}"),
            "task_id": format!("filler-{i}"),
            "workspace": { "project_name": "Filler", "cwd": proj_dir.to_str().unwrap() }
        });
        assert!(cap_engine.process_raw_event_http(&filler).decision.ok);
    }

    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": { "sessionAccessEnabled": true }
        }),
    );
    let cold_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let proj_str = proj_dir.to_string_lossy().into_owned();
    let cold_reader = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(_) => Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                loaded: true,
                error_code: None,
                cold_boot_available: true,
                receipts_table_available: true,
                receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                cold_boot_unread: vec![CodexColdBootUnread {
                    thread_id: cold_id.to_owned(),
                    last_published_turn_hash: "h".repeat(64),
                    revision: "rev-cap-1".to_owned(),
                }],
                presentations: None,
                presentations_failed: false,
            })),
            ReaderRequest::CodexGlobalState(_) => {
                let mut roots = BTreeMap::new();
                roots.insert("local-cap-1".to_owned(), vec![proj_str.clone()]);
                let mut assigns = BTreeMap::new();
                assigns.insert(cold_id.to_owned(), "local-cap-1".to_owned());
                Ok(ReaderResponse::CodexGlobalState(CodexGlobalStateResponse {
                    loaded: true,
                    error_code: None,
                    local_projects_loaded: true,
                    thread_project_assignments_loaded: true,
                    thread_project_mappings_complete: true,
                    project_roots_by_id: roots,
                    thread_project_ids: assigns,
                    projectless_thread_ids: Vec::new(),
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };
    let mut cold_collector = CodexCollector::new(CollectorPaths::new(&tmp.path, &support));
    // Poll 1: capacity full -> backfill rejected (`!out.decision.ok`) -> enhancer_failed = true!
    let out1 = cold_collector
        .poll_once(
            &cap_engine,
            &proc_enum,
            Some(&cold_reader),
            SampleMeta { auth_epoch: cap_epoch, run: 1, seq: 1 },
            rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        out1.enhancer_failed,
        "capacity-rejected cold-boot unread MUST signal enhancer_failed and stay uninitialized"
    );
    assert!(
        cap_engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .all(|t| t.task_id != cold_id)
    );

    // Poll 2: end two filler tasks to free slots for Codex presence + recovered unread thread!
    for i in 0..2 {
        let end_filler = json!({
            "kind": "session",
            "op": "end",
            "via": "hook",
            "agent": "claude-code",
            "platform": "macos",
            "project_id": format!("proj-filler-{i}"),
            "task_id": format!("filler-{i}")
        });
        assert!(cap_engine.process_raw_event_http(&end_filler).decision.ok);
    }
    let out2 = cold_collector
        .poll_once(
            &cap_engine,
            &proc_enum,
            Some(&cold_reader),
            SampleMeta { auth_epoch: cap_epoch, run: 1, seq: 2 },
            rx,
        )
        .await
        .unwrap();
    assert!(!out2.enhancer_failed);
    assert!(
        cap_engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == cold_id && t.current_status == "waiting_confirm"),
        "cold-boot unread MUST recover on next poll once capacity frees up"
    );

    // Regression cases:
    //    (a) 1st DB read (`codex_state_db`) returns title for session A + cold-boot unread B;
    //        during 2nd DB read (`codex_global_state`), user disables ONLY title consent and the
    //        2nd read returns Timeout (and separately `loaded: false`). A's title MUST NOT be written,
    //        any pre-existing title MUST be cleared, and cold-boot MUST stay retryable!
    //    (b) 1st DB read itself fails with Timeout while title consent flips off -> cached title clears!
    for (idx, mode) in [(1u64, "second_timeout"), (2, "second_unloaded")] {
        let (p02_engine, _) = make_manual_engine(start_ms);
        let p02_plan = p02_engine.commit_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        });
        let p02_epoch = p02_plan.authorization_epoch;
        let sess_a = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
        let sess_b = "ffffffff-ffff-4fff-8fff-ffffffffffff";
        let open_a = json!({
            "kind": "turn",
            "op": "begin",
            "via": "hook",
            "agent": "codex-desktop",
            "platform": "macos",
            "project_id": "proj-codex-p02",
            "task_id": sess_a,
            "timestamp": format_iso_ms(start_ms),
            "workspace": { "project_name": "ProjP02", "cwd": proj_dir.to_str().unwrap() },
            "session": { "surface": "desktop" }
        });
        assert!(p02_engine.process_raw_event_http(&open_a).decision.ok);
        // Pre-seed a cached title on sess_a so we verify BOTH non-write AND clearing!
        let gen_a = p02_engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == sess_a)
            .unwrap()
            .generation
            .clone();
        assert!(
            p02_engine
                .process_authorized_internal_event(
                    p02_epoch,
                    coding_lights_core::internal_event::InternalEvent::Presentation(
                        coding_lights_core::internal_event::InternalPresentationEvent {
                            agent: "codex-desktop".to_owned(),
                            platform: coding_lights_core::types::EventPlatform::Macos,
                            project_id: "proj-codex-p02".to_owned(),
                            task_id: sess_a.to_owned(),
                            expected_generation: gen_a,
                            host_session_id: None,
                            timestamp: None,
                            conversation: Some(coding_lights_core::types::ConversationPresentation {
                                id: sess_a.to_owned(),
                                title: Some("Old Cached Title".to_owned()),
                                parent_id: None,
                                parent_title: None,
                                relation: None,
                            }),
                        }
                    )
                )
                .unwrap()
                .decision
                .ok
        );

        write_private_json(
            &rt_path,
            &json!({
                "schemaVersion": 1,
                "codex": {
                    "sessionAccessEnabled": true,
                    "conversationMetadataAccessEnabled": true
                }
            }),
        );
        let rt_second = rt_path.clone();
        let p02_reader = MockReaderClient {
            handler: Arc::new(move |req| match req {
                ReaderRequest::CodexStateDb(_) => {
                    let mut presentations = BTreeMap::new();
                    presentations.insert(
                        sess_a.to_owned(),
                        Some(CodexPresentationRow {
                            id: sess_a.to_owned(),
                            title: Some("Leaked Post-Revoke Title".to_owned()),
                            parent_id: None,
                            parent_title: None,
                            relation: None,
                        }),
                    );
                    Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                        loaded: true,
                        error_code: None,
                        cold_boot_available: true,
                        receipts_table_available: true,
                        receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                        cold_boot_unread: vec![CodexColdBootUnread {
                            thread_id: sess_b.to_owned(),
                            last_published_turn_hash: "d".repeat(64),
                            revision: "rev-p02".to_owned(),
                        }],
                        presentations: Some(presentations),
                        presentations_failed: false,
                    }))
                }
                ReaderRequest::CodexGlobalState(_) => {
                    // Revoke ONLY title consent during the 2nd DB read!
                    write_private_json(
                        &rt_second,
                        &json!({
                            "schemaVersion": 1,
                            "codex": {
                                "sessionAccessEnabled": true,
                                "conversationMetadataAccessEnabled": false
                            }
                        }),
                    );
                    if mode == "second_timeout" {
                        Err(WorkerError::Timeout)
                    } else {
                        Ok(ReaderResponse::CodexGlobalState(CodexGlobalStateResponse {
                            loaded: false,
                            error_code: Some("busy".to_owned()),
                            local_projects_loaded: false,
                            thread_project_assignments_loaded: false,
                            thread_project_mappings_complete: false,
                            project_roots_by_id: BTreeMap::new(),
                            thread_project_ids: BTreeMap::new(),
                            projectless_thread_ids: Vec::new(),
                        }))
                    }
                }
                _ => Err(WorkerError::ProtocolFailed),
            }),
        };
        let mut p02_collector = CodexCollector::new(CollectorPaths::new(&tmp.path, &support));
        let (_tx2, rx2) = watch::channel(false);
        let p02_out = p02_collector
            .poll_once(
                &p02_engine,
                &proc_enum,
                Some(&p02_reader),
                SampleMeta { auth_epoch: p02_epoch, run: idx, seq: 1 },
                rx2,
            )
            .await
            .unwrap();
        assert!(p02_out.enhancer_failed, "case {mode}: 2nd DB failure must mark enhancer_failed");
        let title_a = p02_engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == sess_a)
            .and_then(|t| t.conversation.as_ref().and_then(|c| c.title.clone()));
        assert_eq!(
            title_a, None,
            "title consent revoked during 2nd DB failure MUST NOT write new title AND must clear old cached title!"
        );
    }

    // 1st DB read fails with Timeout while title consent flips off mid-flight -> cached title clears!
    let (p1_engine, _) = make_manual_engine(start_ms);
    let p1_plan = p1_engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let p1_epoch = p1_plan.authorization_epoch;
    assert!(p1_engine.process_raw_event_http(&hook_open).decision.ok);
    let gen_p1 = p1_engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == thread_id)
        .unwrap()
        .generation
        .clone();
    assert!(
        p1_engine
            .process_authorized_internal_event(
                p1_epoch,
                coding_lights_core::internal_event::InternalEvent::Presentation(
                    coding_lights_core::internal_event::InternalPresentationEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: coding_lights_core::types::EventPlatform::Macos,
                        project_id: "proj-codex-p0".to_owned(),
                        task_id: thread_id.to_owned(),
                        expected_generation: gen_p1,
                        host_session_id: None,
                        timestamp: None,
                        conversation: Some(coding_lights_core::types::ConversationPresentation {
                            id: thread_id.to_owned(),
                            title: Some("Pre-Timeout Title".to_owned()),
                            parent_id: None,
                            parent_title: None,
                            relation: None,
                        }),
                    }
                )
            )
            .unwrap()
            .decision
            .ok
    );
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": {
                "sessionAccessEnabled": true,
                "conversationMetadataAccessEnabled": true
            }
        }),
    );
    let rt_first_fail = rt_path.clone();
    let first_fail_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            write_private_json(
                &rt_first_fail,
                &json!({
                    "schemaVersion": 1,
                    "codex": {
                        "sessionAccessEnabled": true,
                        "conversationMetadataAccessEnabled": false
                    }
                }),
            );
            Err(WorkerError::Timeout)
        }),
    };
    let mut p1_collector = CodexCollector::new(CollectorPaths::new(&tmp.path, &support));
    let (_tx3, rx3) = watch::channel(false);
    p1_collector
        .poll_once(
            &p1_engine,
            &proc_enum,
            Some(&first_fail_reader),
            SampleMeta { auth_epoch: p1_epoch, run: 1, seq: 1 },
            rx3,
        )
        .await
        .unwrap();
    let title_p1 = p1_engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == thread_id)
        .and_then(|t| t.conversation.as_ref().and_then(|c| c.title.clone()));
    assert_eq!(
        title_p1, None,
        "1st DB timeout after mid-flight title revocation MUST clear cached title"
    );
}

#[tokio::test]
async fn supervisor_title_only_revocation_preserves_codex_account_ownership_across_account_switch() {
    use coding_lights_os_lite::reader_protocol::{
        CodexColdBootUnread, CodexGlobalStateResponse, CodexPresentationRow, CodexStateDbResponse,
    };

    fn b64url(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = *chunk.get(1).unwrap_or(&0) as u32;
            let b2 = *chunk.get(2).unwrap_or(&0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((n >> 6) & 63) as usize] as char);
            }
            if chunk.len() > 2 {
                out.push(TABLE[(n & 63) as usize] as char);
            }
        }
        out
    }

    let tmp = TempDir::new("codex-title-vs-account");
    let support = tmp.path.join("support");
    let codex_dir = tmp.path.join(".codex");
    std::fs::create_dir_all(&support).unwrap();
    std::fs::create_dir_all(&codex_dir).unwrap();
    let rt_path = support.join("runtime.json");
    let auth_path = codex_dir.join("auth.json");
    let state_db = codex_dir.join("state_5.sqlite");
    std::fs::write(&state_db, b"stub").unwrap();
    std::fs::write(codex_dir.join(".codex-global-state.sqlite"), b"stub").unwrap();
    let repo_a = tmp.path.join("acct-a-repo");
    std::fs::create_dir_all(&repo_a).unwrap();
    let repo_a_str = repo_a.to_string_lossy().into_owned();
    let acct_a_thread = "44444444-4444-4444-8444-444444444401";
    let local_proj_id = "local-00000000000000000000000000000001";

    let start_ms = 1_780_700_000_000i64;
    let make_jwt = |acct: &str| {
        let payload = json!({
            "exp": (start_ms / 1000) + 3600,
            "https://api.openai.com/auth": {
                "chatgpt_account_id": acct,
                "user_id": format!("user-{acct}")
            }
        });
        format!(
            "{}.{}.sig",
            b64url(br#"{"alg":"none"}"#),
            b64url(payload.to_string().as_bytes())
        )
    };
    write_private_json(
        &auth_path,
        &json!({
            "auth_mode": "chatgpt",
            "tokens": { "access_token": make_jwt("acct-A"), "account_id": "acct-A" }
        }),
    );
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": {
                "sessionAccessEnabled": true,
                "conversationMetadataAccessEnabled": true
            }
        }),
    );

    let (engine, _clock) = make_engine(start_ms);
    let proc_enum = Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 61001,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_699_995, 0),
        executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]));
    let reader = Arc::new(MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(_) => {
                let mut presentations = BTreeMap::new();
                presentations.insert(
                    acct_a_thread.to_owned(),
                    Some(CodexPresentationRow {
                        id: acct_a_thread.to_owned(),
                        title: Some("Account A Title".to_owned()),
                        parent_id: None,
                        parent_title: None,
                        relation: None,
                    }),
                );
                Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                    loaded: true,
                    error_code: None,
                    receipts_table_available: true,
                    cold_boot_available: true,
                    receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                    cold_boot_unread: vec![CodexColdBootUnread {
                        thread_id: acct_a_thread.to_owned(),
                        last_published_turn_hash: "a".repeat(64),
                        revision: "rev-1".to_owned(),
                    }],
                    presentations: Some(presentations),
                    presentations_failed: false,
                }))
            }
            ReaderRequest::CodexGlobalState(_) => {
                let mut project_roots_by_id = BTreeMap::new();
                project_roots_by_id.insert(local_proj_id.to_owned(), vec![repo_a_str.clone()]);
                let mut thread_project_ids = BTreeMap::new();
                thread_project_ids.insert(acct_a_thread.to_owned(), local_proj_id.to_owned());
                Ok(ReaderResponse::CodexGlobalState(CodexGlobalStateResponse {
                    loaded: true,
                    error_code: None,
                    local_projects_loaded: true,
                    thread_project_assignments_loaded: true,
                    thread_project_mappings_complete: true,
                    project_roots_by_id,
                    thread_project_ids,
                    projectless_thread_ids: Vec::new(),
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    });

    let mut sup = CollectorSupervisor::new(
        engine.clone(),
        CollectorPaths::new(&tmp.path, &support),
        proc_enum,
        reader,
    )
    .with_poll_interval(Duration::from_secs(60));
    let _ = sup
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        })
        .await;

    // Wait for Account A's cold-boot unread session + title to appear.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        let has_a = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == acct_a_thread);
        if has_a {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == acct_a_thread),
        "setup: Account A cold-boot unread session must be present before title revocation"
    );

    // Step 2: Revoke ONLY titles (sessionAccessEnabled remains true!), then switch to Account B
    //         and remove state_5.sqlite before the next poll!
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": {
                "sessionAccessEnabled": true,
                "conversationMetadataAccessEnabled": false
            }
        }),
    );
    write_private_json(
        &auth_path,
        &json!({
            "auth_mode": "chatgpt",
            "tokens": { "access_token": make_jwt("acct-B"), "account_id": "acct-B" }
        }),
    );
    let _ = std::fs::remove_file(&state_db);

    let _ = sup
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        })
        .await;

    // Wait for collector wake to detect Account A -> Account B switch and retire Account A's session!
    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline2 {
        let still_a = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == acct_a_thread);
        if !still_a {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        !engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == acct_a_thread),
        "revoking ONLY titles via supervisor MUST preserve cold_boot_account_key so switching to Account B still retires Account A's session even when state_5.sqlite is absent"
    );
    sup.shutdown().await;
}

fn b64url(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        }
    }
    out
}

#[tokio::test]
async fn codex_mid_flight_session_revocation_during_roots_and_tail_retires_db_sessions_and_bumps_revocation() {
    use coding_lights_collector::hosts::codex::CodexCollector;
    use coding_lights_core::health::MonitorSource;
    use coding_lights_os_lite::reader_protocol::{
        CodexColdBootUnread, CodexGlobalStateResponse, CodexStateDbResponse,
    };

    let tmp = TempDir::new("codex-tail-revoke");
    let start_ms = 1_780_620_000_000i64;
    let (engine, clock) = make_manual_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    let rt_path = tmp.path.join("runtime.json");
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": {
                "sessionAccessEnabled": true,
                "conversationMetadataAccessEnabled": true
            }
        }),
    );
    let codex_home = tmp.path.join(".codex");
    std::fs::create_dir_all(&codex_home).unwrap();
    let payload = json!({
        "exp": (start_ms / 1000) + 7200,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-tail",
            "user_id": "user-tail"
        }
    });
    let jwt = format!(
        "{}.{}.sig",
        b64url(br#"{"alg":"none"}"#),
        b64url(payload.to_string().as_bytes())
    );
    write_private_json(
        &codex_home.join("auth.json"),
        &json!({
            "auth_mode": "chatgpt",
            "tokens": { "access_token": jwt, "account_id": "acct-tail" }
        }),
    );
    std::fs::write(codex_home.join("state_5.sqlite"), b"stub").unwrap();

    // Seed an existing Codex DB cold-boot session AND a Hook session with a cached title.
    let db_tid = "55555555-5555-4555-8555-555555555001";
    let hook_tid = "55555555-5555-4555-8555-555555555002";
    assert!(
        engine
            .process_collector_event(
                auth_epoch,
                &MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Codex,
                },
                1,
                coding_lights_core::internal_event::InternalEvent::TurnReplyBackfill(
                    coding_lights_core::internal_event::InternalTurnReplyBackfillEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: coding_lights_core::types::EventPlatform::Macos,
                        project_id: "proj-codex-tail-db".to_owned(),
                        task_id: db_tid.to_owned(),
                        completion_id: "9".repeat(64),
                        expected_generation: None,
                        timestamp: format_iso_ms(start_ms),
                        workspace: coding_lights_core::internal_event::InternalWorkspace::named(
                            "Tail DB",
                            "/tmp/tail-db",
                        ),
                        surface: Some(coding_lights_core::types::ClientSurface::Desktop),
                    },
                ),
            )
            .unwrap()
            .decision
            .ok
    );
    assert!(
        engine
            .process_authorized_event(
                auth_epoch,
                &json!({
                    "agent": "codex-desktop",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "proj-codex-tail-hook",
                    "task_id": hook_tid,
                    "kind": "turn",
                    "op": "begin",
                    "workspace": { "project_name": "Tail Hook", "cwd": "/tmp/tail-hook" },
                    "session": { "surface": "desktop" },
                    "timestamp": format_iso_ms(start_ms)
                }),
            )
            .unwrap()
            .decision
            .ok
    );
    let hook_gen = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == hook_tid)
        .unwrap()
        .generation
        .clone();
    assert!(
        engine
            .process_collector_event(
                auth_epoch,
                &MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Codex,
                },
                1,
                coding_lights_core::internal_event::InternalEvent::Presentation(
                    coding_lights_core::internal_event::InternalPresentationEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: coding_lights_core::types::EventPlatform::Macos,
                        project_id: "proj-codex-tail-hook".to_owned(),
                        task_id: hook_tid.to_owned(),
                        expected_generation: hook_gen,
                        host_session_id: None,
                        timestamp: None,
                        conversation: Some(
                            coding_lights_core::types::ConversationPresentation {
                                id: hook_tid.to_owned(),
                                title: Some("Old Cached Title".to_owned()),
                                parent_id: None,
                                parent_title: None,
                                relation: None,
                            },
                        ),
                    },
                ),
            )
            .unwrap()
            .decision
            .ok
    );

    // Reader flips `sessionAccessEnabled: false` on disk during `codex_global_state` (2nd DB read),
    // verifying BOTH DB session retirement AND title clearing AND single `revocation_epoch` bump!
    let rt_clone = rt_path.clone();
    let global_state_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let global_state_calls_clone = Arc::clone(&global_state_calls);
    let reader = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(_) => Ok(ReaderResponse::CodexStateDb(
                CodexStateDbResponse {
                    loaded: true,
                    error_code: None,
                    receipts_table_available: true,
                    cold_boot_available: true,
                    receipts_by_thread: BTreeMap::new(),
                non_interactive_thread_ids: Vec::new(),
                    cold_boot_unread: vec![CodexColdBootUnread {
                        thread_id: db_tid.to_owned(),
                        last_published_turn_hash: "h1".to_owned(),
                        revision: "r1".to_owned(),
                    }],
                    presentations: Some(BTreeMap::new()),
                    presentations_failed: false,
                },
            )),
            ReaderRequest::CodexGlobalState(_) => {
                global_state_calls_clone.fetch_add(1, Ordering::SeqCst);
                write_private_json(
                    &rt_clone,
                    &json!({
                        "schemaVersion": 1,
                        "codex": {
                            "sessionAccessEnabled": false,
                            "conversationMetadataAccessEnabled": true
                        }
                    }),
                );
                Ok(ReaderResponse::CodexGlobalState(CodexGlobalStateResponse {
                    loaded: true,
                    error_code: None,
                    local_projects_loaded: true,
                    thread_project_assignments_loaded: true,
                    thread_project_mappings_complete: true,
                    project_roots_by_id: BTreeMap::new(),
                    thread_project_ids: BTreeMap::new(),
                    projectless_thread_ids: vec![db_tid.to_owned()],
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };
    std::fs::write(codex_home.join(".codex-global-state.sqlite"), b"stub").unwrap();

    let proc_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 62001,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_619_995, 0),
        executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let mut collector = CodexCollector::new(
        CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(rt_path),
    );
    let rev_before = engine.snapshot().version().revocation_epoch;
    clock.store(start_ms + 2_000, Ordering::SeqCst);
    let (_tx, rx) = watch::channel(false);
    collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&reader),
            SampleMeta {
                auth_epoch,
                run: 1,
                seq: 1,
            },
            rx,
        )
        .await
        .unwrap();

    assert_eq!(
        global_state_calls.load(Ordering::SeqCst),
        1,
        "mock CodexGlobalState MUST have executed mid-flight revocation"
    );
    let snap = engine.snapshot();
    assert_eq!(
        snap.version().revocation_epoch,
        rev_before + 1,
        "mid-flight session revocation MUST bump revocation_epoch exactly once"
    );
    assert!(
        !snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == db_tid),
        "Codex DB session MUST be retired on mid-flight session revocation"
    );
    let surviving_hook = snap
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == hook_tid)
        .expect("genuine Hook session must survive");
    assert!(
        surviving_hook.conversation.is_none(),
        "cached Codex title MUST be cleared when sessionAccessEnabled flips false"
    );
}

#[tokio::test]
async fn codex_collector_retires_non_interactive_desktop_threads_proven_by_state_db() {
    use coding_lights_collector::hosts::codex::CodexCollector;
    use coding_lights_os_lite::reader_protocol::CodexStateDbResponse;

    let tmp = TempDir::new("codex-retire-non-interactive");
    let start_ms = 1_780_625_000_000i64;
    let (engine, clock) = make_manual_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    let codex_home = tmp.path.join(".codex");
    fs::create_dir_all(&codex_home).unwrap();
    let payload = json!({
        "exp": (start_ms / 1000) + 7200,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-ni",
            "user_id": "user-ni"
        }
    });
    let jwt = format!(
        "{}.{}.sig",
        b64url(br#"{"alg":"none"}"#),
        b64url(payload.to_string().as_bytes())
    );
    write_private_json(
        &codex_home.join("auth.json"),
        &json!({
            "auth_mode": "chatgpt",
            "tokens": { "access_token": jwt, "account_id": "acct-ni" }
        }),
    );
    fs::write(codex_home.join("state_5.sqlite"), b"stub").unwrap();
    let rt_path = tmp.path.join("runtime.json");
    write_private_json(
        &rt_path,
        &json!({
            "schemaVersion": 1,
            "codex": { "sessionAccessEnabled": true, "conversationMetadataAccessEnabled": false }
        }),
    );

    let phantom_tid = "88888888-8888-4888-8888-888888888001";
    let real_tid = "88888888-8888-4888-8888-888888888002";
    for tid in [phantom_tid, real_tid] {
        assert!(
            engine
                .process_authorized_event(
                    auth_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-codex-ni",
                        "task_id": tid,
                        "kind": "turn",
                        "op": "reply",
                        "workspace": { "project_name": "CodexNI", "cwd": "/tmp/codex-ni" },
                        "session": { "surface": "desktop" },
                        "order": { "turn_id": "a".repeat(64) },
                        "timestamp": format_iso_ms(start_ms)
                    }),
                )
                .unwrap()
                .decision
                .ok
        );
    }

    // Advance past Codex's 750ms reply settle window so watcher retirement can reconcile settled sessions.
    clock.store(start_ms + 1_100, Ordering::SeqCst);
    engine.tick();

    let reader = MockReaderClient {
        handler: Arc::new(move |req| match req {
            ReaderRequest::CodexStateDb(r) => {
                assert!(r.tracked_desktop_thread_ids.contains(&phantom_tid.to_owned()));
                assert!(r.tracked_desktop_thread_ids.contains(&real_tid.to_owned()));
                Ok(ReaderResponse::CodexStateDb(CodexStateDbResponse {
                    loaded: true,
                    error_code: None,
                    receipts_table_available: true,
                    cold_boot_available: false,
                    receipts_by_thread: BTreeMap::new(),
                    non_interactive_thread_ids: vec![phantom_tid.to_owned()],
                    cold_boot_unread: Vec::new(),
                    presentations: None,
                    presentations_failed: false,
                }))
            }
            _ => Err(WorkerError::ProtocolFailed),
        }),
    };
    let proc_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 62002,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_624_995, 0),
        executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let mut collector = CodexCollector::new(
        CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(rt_path),
    );
    let (_tx, rx) = watch::channel(false);
    collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&reader),
            SampleMeta { auth_epoch, run: 1, seq: 1 },
            rx,
        )
        .await
        .unwrap();

    let snap = engine.snapshot();
    assert!(
        !snap.projects.iter().flat_map(|p| p.tasks.iter()).any(|t| t.task_id == phantom_tid),
        "non-interactive/exec/subagent Codex thread MUST be retired by collector"
    );
    assert!(
        snap.projects.iter().flat_map(|p| p.tasks.iter()).any(|t| t.task_id == real_tid),
        "interactive Codex desktop thread MUST remain tracked"
    );
}
