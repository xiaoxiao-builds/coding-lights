use crate::common::{make_manual_engine, write_private_file, MockProcessEnumerator, MockReaderClient, TempDir};
use coding_lights_collector::hosts::antigravity::AntigravityCollector;
use coding_lights_collector::hosts::{CollectorPaths, SampleMeta};
use coding_lights_core::health::SampleCoverage;
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::SignalColor;
use coding_lights_engine::AuthorizationSnapshot;
use coding_lights_os_lite::process::ProcessRow;
use coding_lights_os_lite::reader_protocol::{
    AntigravityAttentionFinding, AntigravityAttentionKind, AntigravityAttentionResponse,
    AntigravityNewRunning, AntigravityPartialReasons, ReaderResponse,
};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::sync::Arc;
use tokio::sync::watch;

#[tokio::test]
async fn collector_antigravity_partial_accepts_new_waiting_forbids_clear_and_red_lights() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-ag-col-12");
    let support = tmp.path.join("support");
    fs::create_dir_all(&support).unwrap();
    write_private_file(
        &support.join("runtime.json"),
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": { "hookAccessEnabled": true }
        }))
        .unwrap(),
    );
    let paths = CollectorPaths::new(&tmp.path, &support);

    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
        antigravity_attention_expected: true,
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    let existing_waiting = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let new_waiting = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let gated_running = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    // Seed an existing waiting_approval conversation.
    let seed_ag = engine
        .process_authorized_internal_event(
            epoch,
            coding_lights_core::internal_event::InternalEvent::TurnAttention(
                coding_lights_core::internal_event::InternalTurnAttentionEvent {
                    agent: "antigravity".to_owned(),
                    platform: coding_lights_core::types::EventPlatform::Macos,
                    project_id: "antigravity-unlinked".to_owned(),
                    task_id: existing_waiting.to_owned(),
                    attention: coding_lights_core::types::AttentionKind::Approval,
                    expected_generation: None,
                    timestamp: Some(format_iso_ms(start_ms)),
                    workspace: coding_lights_core::internal_event::InternalWorkspace::named(
                        "未关联项目",
                        "",
                    ),
                    surface: Some(coding_lights_core::types::ClientSurface::Desktop),
                    snapshot_interaction: false,
                },
            ),
        )
        .unwrap();
    assert!(seed_ag.decision.ok, "seed ag failed: {:?}", seed_ag.decision.error);

    // Under Partial coverage:
    // 1. A finding with `WaitingInput` on the SAME `existing_waiting` session MUST NOT overwrite its
    //    existing `waiting_approval` (no replacement `interaction: { op: "snapshot" }` under Partial!).
    // 2. Positive `new_waiting` finding MUST still be accepted!
    // 3. Negative clearances (`cleared_waiting_ids`, `idle_ids`) MUST be ignored!
    // 4. `new_running` with `requires_delegation: true` MUST NOT fabricate a running task when no
    //    active delegation exists!
    let partial_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Partial,
                    error_code: None,
                    partial_reasons: AntigravityPartialReasons {
                        active_rows_overflow: true,
                        summary_truncated: false,
                        descendant_overflow: false,
                        unknown_waiting_field: false,
                        missing_lifecycle_column: false,
                        batch_overflow: false,
                    },
                    attention_findings: vec![
                        AntigravityAttentionFinding {
                            conversation_id: existing_waiting.to_owned(),
                            attention: AntigravityAttentionKind::WaitingInput,
                            workspace_root: None,
                            sidebar_project_id: None,
                            from_descendant: false,
                        },
                        AntigravityAttentionFinding {
                            conversation_id: new_waiting.to_owned(),
                            attention: AntigravityAttentionKind::WaitingApproval,
                            workspace_root: None,
                            sidebar_project_id: None,
                            from_descendant: false,
                        },
                    ],
                    cleared_waiting_ids: vec![existing_waiting.to_owned()],
                    resumed_running_ids: Vec::new(),
                    idle_ids: vec![existing_waiting.to_owned()],
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    viewed_ids: Vec::new(),
                    new_running: vec![AntigravityNewRunning {
                        conversation_id: gated_running.to_owned(),
                        workspace_root: None,
                        sidebar_project_id: None,
                        requires_delegation: true,
                    }],
                    unread: Vec::new(),
                    titles: BTreeMap::new(),
                    sidebar_projects: BTreeMap::new(),
                    workspace_assignments: BTreeMap::new(),
                },
            )))
        }),
    };
    let desktop_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 8888,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "Mon Jun 1 10:00:00 2026".to_owned(),
        birth_us: (1_780_307_995, 0),
        executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);

    let mut ag = AntigravityCollector::new(paths);
    let (_tx, rx) = watch::channel(false);
    let out = ag
        .poll_once(
            &engine,
            &desktop_enum,
            &partial_reader,
            SampleMeta {
                auth_epoch: epoch,
                run: 1,
                seq: 1,
            },
            rx,
        )
        .await
        .unwrap();
    assert_eq!(out.attention_coverage, Some(SampleCoverage::Partial));

    let snap = engine.snapshot();
    // Core monitoring MUST turn Red on Partial!
    assert!(snap.monitoring_incomplete);
    assert_eq!(snap.global_color, SignalColor::Red);

    let tasks: BTreeMap<&str, &str> = snap
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .map(|t| (t.task_id.as_str(), t.current_status.as_str()))
        .collect();
    // Existing waiting_approval MUST NOT be cleared OR downgraded to waiting_input under Partial!
    assert_eq!(tasks.get(existing_waiting), Some(&"waiting_approval"));
    // New waiting MUST still be accepted under Partial!
    assert_eq!(tasks.get(new_waiting), Some(&"waiting_approval"));
    // Delegation-gated running session MUST NOT be fabricated when no delegation exists!
    assert!(!tasks.contains_key(gated_running));
}

#[tokio::test]
async fn antigravity_p0_02_mid_flight_disk_revocation_and_p1_01_title_clear_and_p0_03_reap_timeout() {
    use coding_lights_collector::supervisor::CollectorSupervisor;
    use coding_lights_collector::worker::{BoxFuture, DatabaseReaderClient, WorkerError};
    use coding_lights_os_lite::reader_protocol::ReaderRequest;
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::sync::Notify;

    let start_ms = 1_780_520_000_000i64;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-ag-disk-revoke");
    let support = tmp.path.join("support");
    let rt_path = support.join("runtime.json");
    fs::create_dir_all(&support).unwrap();
    let db_path = tmp
        .path
        .join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db");
    fs::create_dir_all(db_path.parent().unwrap()).unwrap();
    fs::write(&db_path, b"stub").unwrap();

    let mut enabled = BTreeSet::new();
    enabled.insert(BuiltinHostLane::Antigravity);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: enabled.clone(),
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    let conv_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let hook_ev = json!({
        "kind": "turn",
        "op": "attention",
        "attention": "approval",
        "via": "hook",
        "agent": "antigravity",
        "platform": "macos",
        "project_id": "proj-ag-p0",
        "task_id": conv_id,
        "workspace": { "project_name": "AgProj", "cwd": "/tmp/ag-proj" },
        "session": { "surface": "desktop" },
        "timestamp": format_iso_ms(start_ms - 1_000)
    });
    assert!(engine.process_raw_event_http(&hook_ev).decision.ok);

    let desktop_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 8899,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "Mon Jun 1 10:00:00 2026".to_owned(),
        birth_us: (1_780_519_995, 0),
        executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let mut ag = AntigravityCollector::new(CollectorPaths::new(&tmp.path, &support));
    let (_tx, rx) = watch::channel(false);

    fn empty_partial_reasons() -> AntigravityPartialReasons {
        AntigravityPartialReasons {
            active_rows_overflow: false,
            summary_truncated: false,
            descendant_overflow: false,
            unknown_waiting_field: false,
            missing_lifecycle_column: false,
            batch_overflow: false,
        }
    }

    // 1. Seed a title while both hook + metadata consent are enabled.
    write_private_file(
        &rt_path,
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": {
                "hookAccessEnabled": true,
                "conversationMetadataAccessEnabled": true
            }
        }))
        .unwrap(),
    );
    let seed_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            let mut titles = BTreeMap::new();
            titles.insert(conv_id.to_owned(), Some("AG Secret Title".to_owned()));
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Complete,
                    error_code: None,
                    partial_reasons: empty_partial_reasons(),
                    attention_findings: vec![AntigravityAttentionFinding {
                        conversation_id: conv_id.to_owned(),
                        attention: AntigravityAttentionKind::WaitingApproval,
                        workspace_root: None,
                        sidebar_project_id: None,
                        from_descendant: false,
                    }],
                    cleared_waiting_ids: Vec::new(),
                    resumed_running_ids: Vec::new(),
                    idle_ids: Vec::new(),
                    viewed_ids: Vec::new(),
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    new_running: Vec::new(),
                    unread: Vec::new(),
                    titles,
                    sidebar_projects: BTreeMap::new(),
                    workspace_assignments: BTreeMap::new(),
                },
            )))
        }),
    };
    ag.poll_once(
        &engine,
        &desktop_enum,
        &seed_reader,
        SampleMeta { auth_epoch: epoch, run: 1, seq: 1 },
        rx.clone(),
    )
    .await
    .unwrap();
    let seeded_title = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == conv_id)
        .and_then(|t| t.conversation.as_ref().and_then(|c| c.title.clone()));
    assert_eq!(seeded_title.as_deref(), Some("AG Secret Title"));

    // 2. Disable only title consent -> cached title cleared immediately AND reader never receives `current_title`!
    write_private_file(
        &rt_path,
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": {
                "hookAccessEnabled": true,
                "conversationMetadataAccessEnabled": false
            }
        }))
        .unwrap(),
    );
    let observed_req_titles = Arc::new(Mutex::new(Vec::<(bool, Option<String>)>::new()));
    let observed_clone = observed_req_titles.clone();
    let no_title_reader = MockReaderClient {
        handler: Arc::new(move |req| {
            if let ReaderRequest::AntigravityAttention(r) = req {
                let first_title = r.tracked_tasks.first().and_then(|t| t.current_title.clone());
                observed_clone.lock().unwrap().push((r.include_titles, first_title));
            }
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Complete,
                    error_code: None,
                    partial_reasons: empty_partial_reasons(),
                    attention_findings: vec![AntigravityAttentionFinding {
                        conversation_id: conv_id.to_owned(),
                        attention: AntigravityAttentionKind::WaitingApproval,
                        workspace_root: None,
                        sidebar_project_id: None,
                        from_descendant: false,
                    }],
                    cleared_waiting_ids: Vec::new(),
                    resumed_running_ids: Vec::new(),
                    idle_ids: Vec::new(),
                    viewed_ids: Vec::new(),
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    new_running: Vec::new(),
                    unread: Vec::new(),
                    titles: BTreeMap::new(),
                    sidebar_projects: BTreeMap::new(),
                    workspace_assignments: BTreeMap::new(),
                },
            )))
        }),
    };
    ag.poll_once(
        &engine,
        &desktop_enum,
        &no_title_reader,
        SampleMeta { auth_epoch: epoch, run: 1, seq: 2 },
        rx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(*observed_req_titles.lock().unwrap(), vec![(false, None)]);
    let title_after_off = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == conv_id)
        .and_then(|t| t.conversation.as_ref().and_then(|c| c.title.clone()));
    assert_eq!(title_after_off, None);

    // 3. Mid-flight disk revocation (disabled / corrupt / deleted+timeout)
    //    with UNCHANGED host `auth_epoch` MUST discard the DB result, preserve waiting_approval,
    //    and NOT turn the light red!
    for (seq, mode) in [(3u64, "disable"), (4, "corrupt"), (5, "delete_timeout")] {
        write_private_file(
            &rt_path,
            &serde_json::to_vec(&json!({
                "schemaVersion": 1,
                "antigravity": { "hookAccessEnabled": true }
            }))
            .unwrap(),
        );
        let rt_clone = rt_path.clone();
        let revoking_reader = MockReaderClient {
            handler: Arc::new(move |_| {
                match mode {
                    "disable" => write_private_file(
                        &rt_clone,
                        &serde_json::to_vec(&json!({
                            "schemaVersion": 1,
                            "antigravity": { "hookAccessEnabled": false }
                        }))
                        .unwrap(),
                    ),
                    "corrupt" => write_private_file(&rt_clone, b"{not-json"),
                    "delete_timeout" => {
                        let _ = fs::remove_file(&rt_clone);
                        return Err(WorkerError::Timeout);
                    }
                    _ => unreachable!(),
                }
                Ok(ReaderResponse::AntigravityAttention(Box::new(
                    AntigravityAttentionResponse {
                        coverage: SampleCoverage::Complete,
                        error_code: None,
                        partial_reasons: empty_partial_reasons(),
                        attention_findings: Vec::new(),
                        cleared_waiting_ids: Vec::new(),
                        resumed_running_ids: Vec::new(),
                        idle_ids: vec![conv_id.to_owned()],
                        viewed_ids: vec![conv_id.to_owned()],
                        retired_ids: vec![conv_id.to_owned()],
                        archived_ids: Vec::new(),
                        new_running: Vec::new(),
                        unread: Vec::new(),
                        titles: BTreeMap::new(),
                        sidebar_projects: BTreeMap::new(),
                        workspace_assignments: BTreeMap::new(),
                    },
                )))
            }),
        };
        let out = ag
            .poll_once(
                &engine,
                &desktop_enum,
                &revoking_reader,
                SampleMeta { auth_epoch: epoch, run: 1, seq },
                rx.clone(),
            )
            .await
            .unwrap();
        assert!(!out.attention_expected, "case {mode}: expected attention disabled after revoke");
        let snap = engine.snapshot();
        assert!(
            !snap.monitoring_incomplete,
            "case {mode}: revoked hook must not turn monitoring red"
        );
        let status = snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == conv_id)
            .map(|t| t.current_status.as_str());
        assert_eq!(
            status,
            Some("waiting_approval"),
            "({mode}): stale DB batch after mid-flight disk revocation MUST NOT clear waiting approval or retire session"
        );
    }

    // 4. True Antigravity host revocation while DB reader is IN FLIGHT — reader blocks
    //    until supervisor signals cancel (after bumping auth_epoch!) and then returns ReapTimeout.
    //    `reconcile_authorization_report` MUST report `Antigravity` in `unconfirmed_stops`!
    struct CancelThenReapTimeoutReader {
        entered: Arc<Notify>,
    }
    impl DatabaseReaderClient for CancelThenReapTimeoutReader {
        fn execute<'a>(
            &'a self,
            _scope: &'static str,
            _req: ReaderRequest,
            _timeout: Duration,
            mut cancel: watch::Receiver<bool>,
        ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
            let entered = self.entered.clone();
            Box::pin(async move {
                entered.notify_one();
                if !*cancel.borrow() {
                    let _ = cancel.changed().await;
                }
                Err(WorkerError::ReapTimeout)
            })
        }
    }

    write_private_file(
        &rt_path,
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": { "hookAccessEnabled": true }
        }))
        .unwrap(),
    );
    let entered = Arc::new(Notify::new());
    let (sup_engine, _) = make_manual_engine(start_ms);
    let mut sup = CollectorSupervisor::new(
        sup_engine,
        CollectorPaths::new(&tmp.path, &support),
        Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
            pid: 8899,
            parent_pid: 1,
            started_at_ms: start_ms - 5_000,
            start_identity: "Mon Jun 1 10:00:00 2026".to_owned(),
            birth_us: (1_780_519_995, 0),
            executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        }])),
        Arc::new(CancelThenReapTimeoutReader {
            entered: entered.clone(),
        }),
    )
    .with_poll_interval(Duration::from_millis(20));

    sup.reconcile_authorization(AuthorizationSnapshot {
        enabled_lanes: enabled,
        ..Default::default()
    })
    .await;
    // Wait until the Antigravity DB reader call is genuinely in flight!
    tokio::time::timeout(Duration::from_secs(2), entered.notified())
        .await
        .expect("antigravity reader entered");

    // Now revoke Antigravity -> supervisor bumps epoch, cancels reader, reader returns ReapTimeout!
    let report = sup
        .reconcile_authorization_report(AuthorizationSnapshot::default())
        .await;
    assert!(
        report
            .unconfirmed_stops
            .contains(&BuiltinHostLane::Antigravity),
        "ReapTimeout returned AFTER revocation epoch bump MUST NOT be swallowed by stale-epoch submit_core_sample: {:?}",
        report.unconfirmed_stops
    );
    sup.shutdown().await;

    // Regression cases:
    //    (a) When a `running` task receives BOTH `attention_findings: [WaitingApproval]` AND
    //        `idle_ids: [task]` AND `titles: {task: "Approval Title"}` in the SAME `Complete` poll,
    //        `TurnIdle` MUST use pre-poll G0 (rejected -> waiting_approval preserved!) while
    //        `Presentation` uses `presentation_gens` G1 (title updated!).
    //    (b) When title consent is revoked mid-flight while `hookAccessEnabled` stays true and the
    //        reader returns `Err(Timeout)` or `SampleCoverage::Failed`, cached titles MUST clear!
    let (p0_engine, _) = make_manual_engine(start_ms);
    let p0_plan = p0_engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
        ..Default::default()
    });
    let p0_epoch = p0_plan.authorization_epoch;
    let run_id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    let begin_ev = json!({
        "kind": "turn",
        "op": "begin",
        "via": "hook",
        "agent": "antigravity",
        "platform": "macos",
        "project_id": "proj-ag-conflict",
        "task_id": run_id,
        "workspace": { "project_name": "AgConflict", "cwd": "/tmp/ag-conflict" },
        "session": { "surface": "desktop" },
        "timestamp": format_iso_ms(start_ms - 10_000)
    });
    assert!(p0_engine.process_raw_event_http(&begin_ev).decision.ok);
    write_private_file(
        &rt_path,
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": {
                "hookAccessEnabled": true,
                "conversationMetadataAccessEnabled": true
            }
        }))
        .unwrap(),
    );
    let conflict_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            let mut titles = BTreeMap::new();
            titles.insert(run_id.to_owned(), Some("Approval Title".to_owned()));
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Complete,
                    error_code: None,
                    partial_reasons: empty_partial_reasons(),
                    attention_findings: vec![AntigravityAttentionFinding {
                        conversation_id: run_id.to_owned(),
                        attention: AntigravityAttentionKind::WaitingApproval,
                        workspace_root: None,
                        sidebar_project_id: None,
                        from_descendant: false,
                    }],
                    cleared_waiting_ids: Vec::new(),
                    resumed_running_ids: Vec::new(),
                    idle_ids: vec![run_id.to_owned()],
                    viewed_ids: Vec::new(),
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    new_running: Vec::new(),
                    unread: Vec::new(),
                    titles,
                    sidebar_projects: BTreeMap::new(),
                    workspace_assignments: BTreeMap::new(),
                },
            )))
        }),
    };
    let mut ag_p0 = AntigravityCollector::new(CollectorPaths::new(&tmp.path, &support));
    ag_p0
        .poll_once(
            &p0_engine,
            &desktop_enum,
            &conflict_reader,
            SampleMeta { auth_epoch: p0_epoch, run: 1, seq: 1 },
            rx.clone(),
        )
        .await
        .unwrap();
    let task_after_conflict = p0_engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == run_id)
        .cloned()
        .expect("task exists");
    assert_eq!(
        task_after_conflict.current_status, "waiting_approval",
        "same-poll idle_ids MUST NOT wipe real waiting_approval!"
    );
    assert_eq!(
        task_after_conflict
            .conversation
            .as_ref()
            .and_then(|c| c.title.as_deref()),
        Some("Approval Title"),
        "presentation title MUST still apply via presentation_gens!"
    );

    // Now revoke ONLY title consent mid-flight during a Timeout failure -> cached title MUST clear!
    let rt_timeout = rt_path.clone();
    let timeout_revoke_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            write_private_file(
                &rt_timeout,
                &serde_json::to_vec(&json!({
                    "schemaVersion": 1,
                    "antigravity": {
                        "hookAccessEnabled": true,
                        "conversationMetadataAccessEnabled": false
                    }
                }))
                .unwrap(),
            );
            Err(WorkerError::Timeout)
        }),
    };
    ag_p0
        .poll_once(
            &p0_engine,
            &desktop_enum,
            &timeout_revoke_reader,
            SampleMeta { auth_epoch: p0_epoch, run: 1, seq: 2 },
            rx,
        )
        .await
        .unwrap();
    let title_after_timeout = p0_engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == run_id)
        .and_then(|t| t.conversation.as_ref().and_then(|c| c.title.clone()));
    assert_eq!(
        title_after_timeout, None,
        "mid-flight title revocation during Timeout MUST clear cached Antigravity title"
    );
}

#[tokio::test]
async fn antigravity_syncs_sidebar_project_and_workspace_metadata_for_collapsed_folder_jump() {
    let tmp = TempDir::new("ag-sidebar-sync");
    let support = tmp.path.join("support");
    std::fs::create_dir_all(&support).unwrap();
    let repo_dir = tmp.path.join("demo_repo");
    std::fs::create_dir_all(repo_dir.join(".git")).unwrap();
    let repo_str = std::fs::canonicalize(&repo_dir)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let rt_path = support.join("runtime.json");
    write_private_file(
        &rt_path,
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": {
                "hookAccessEnabled": true,
                "conversationMetadataAccessEnabled": true
            }
        }))
        .unwrap(),
    );
    let db_dir = tmp.path.join(".gemini/antigravity");
    std::fs::create_dir_all(&db_dir).unwrap();
    std::fs::write(db_dir.join("conversation_summaries.db"), b"stub").unwrap();

    let now = 1_780_560_000_000i64;
    let (engine, _) = make_manual_engine(now);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
        antigravity_attention_expected: true,
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    // 1. Hook creates a live Antigravity conversation initially in `antigravity-unlinked` with no sidebar UUID.
    let hook_conv = "44444444-4444-4444-8444-444444444441";
    let new_run_conv = "44444444-4444-4444-8444-444444444442";
    let sidebar_uuid = "99999999-9999-4999-8999-999999999991";
    let new_run_sidebar = "99999999-9999-4999-8999-999999999992";
    assert!(
        engine
            .process_authorized_event(
                auth_epoch,
                &json!({
                    "kind": "turn",
                    "op": "begin",
                    "agent": "antigravity",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "antigravity-unlinked",
                    "task_id": hook_conv,
                    "timestamp": format_iso_ms(now),
                    "session": { "surface": "desktop" }
                }),
            )
            .unwrap()
            .decision
            .ok
    );

    let desktop_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 9100,
        parent_pid: 1,
        terminal_tty: String::new(),
        executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
        cwd: None,
        state: "S".to_owned(),
        start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
        started_at_ms: now - 5_000,
        birth_us: (1_780_559_995, 0),
    }]);

    let clean_partial = || AntigravityPartialReasons {
        active_rows_overflow: false,
        summary_truncated: false,
        descendant_overflow: false,
        unknown_waiting_field: false,
        missing_lifecycle_column: false,
        batch_overflow: false,
    };

    // 2. First poll syncs authoritative workspace assignment + sidebar_project_id + title on the Hook session,
    //    AND preserves sidebar_project_id on `new_running`.
    let repo_for_reader = repo_str.clone();
    let reader = MockReaderClient {
        handler: Arc::new(move |_| {
            let mut sidebar_projects = BTreeMap::new();
            sidebar_projects.insert(hook_conv.to_owned(), Some(sidebar_uuid.to_owned()));
            let mut workspace_assignments = BTreeMap::new();
            workspace_assignments.insert(hook_conv.to_owned(), Some(repo_for_reader.clone()));
            let mut titles = BTreeMap::new();
            titles.insert(hook_conv.to_owned(), Some("Collapsed Folder Chat".to_owned()));
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Complete,
                    error_code: None,
                    partial_reasons: clean_partial(),
                    attention_findings: Vec::new(),
                    cleared_waiting_ids: Vec::new(),
                    resumed_running_ids: Vec::new(),
                    idle_ids: Vec::new(),
                    viewed_ids: Vec::new(),
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    new_running: vec![AntigravityNewRunning {
                        conversation_id: new_run_conv.to_owned(),
                        workspace_root: Some(repo_for_reader.clone()),
                        sidebar_project_id: Some(new_run_sidebar.to_owned()),
                        requires_delegation: false,
                    }],
                    unread: Vec::new(),
                    titles,
                    sidebar_projects,
                    workspace_assignments,
                },
            )))
        }),
    };
    let (_tx, rx) = watch::channel(false);
    let mut collector = AntigravityCollector::new(CollectorPaths::new(&tmp.path, &support));
    collector
        .poll_once(
            &engine,
            &desktop_enum,
            &reader,
            SampleMeta { auth_epoch, run: 1, seq: 1 },
            rx.clone(),
        )
        .await
        .unwrap();

    let snap = engine.snapshot();
    let hook_task = snap
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == hook_conv)
        .cloned()
        .expect("hook task present after authoritative workspace assignment");
    assert_ne!(hook_task.project_id, "antigravity-unlinked");
    assert_eq!(
        hook_task.conversation.as_ref().and_then(|c| c.title.as_deref()),
        Some("Collapsed Folder Chat"),
        "title must still commit on the reparented project_id + refreshed generation"
    );
    let resolved_hook = engine
        .resolve_jump_handle(&hook_task.opaque_jump_handle)
        .expect("hook jump handle resolves");
    assert_eq!(resolved_hook.sidebar_project_id.as_deref(), Some(sidebar_uuid));

    let run_task = snap
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == new_run_conv)
        .cloned()
        .expect("new_running task present");
    let resolved_run = engine
        .resolve_jump_handle(&run_task.opaque_jump_handle)
        .expect("new_running jump handle resolves");
    assert_eq!(resolved_run.sidebar_project_id.as_deref(), Some(new_run_sidebar));

    // 3. Updating ONLY sidebar_project_id on a stable project must NOT invalidate the live jump handle!
    let updated_sidebar = "99999999-9999-4999-8999-999999999993";
    let handle_before = hook_task.opaque_jump_handle.clone();
    let sidebar_only_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            let mut sidebar_projects = BTreeMap::new();
            sidebar_projects.insert(hook_conv.to_owned(), Some(updated_sidebar.to_owned()));
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Complete,
                    error_code: None,
                    partial_reasons: clean_partial(),
                    attention_findings: Vec::new(),
                    cleared_waiting_ids: Vec::new(),
                    resumed_running_ids: Vec::new(),
                    idle_ids: Vec::new(),
                    viewed_ids: Vec::new(),
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    new_running: Vec::new(),
                    unread: Vec::new(),
                    titles: BTreeMap::new(),
                    sidebar_projects,
                    workspace_assignments: BTreeMap::new(),
                },
            )))
        }),
    };
    collector
        .poll_once(
            &engine,
            &desktop_enum,
            &sidebar_only_reader,
            SampleMeta { auth_epoch, run: 1, seq: 2 },
            rx,
        )
        .await
        .unwrap();
    let resolved_updated = engine
        .resolve_jump_handle(&handle_before)
        .expect("sidebar-only metadata update must keep live jump handle valid");
    assert_eq!(resolved_updated.sidebar_project_id.as_deref(), Some(updated_sidebar));
}

#[tokio::test]
async fn antigravity_backfill_yellow_light_clears_on_direct_host_view_with_matching_completion_id_and_changed_at_ms() {
    use coding_lights_os_lite::reader_protocol::{AntigravityUnreadItem, ReaderRequest};
    use std::sync::atomic::Ordering;
    use std::sync::Mutex;

    let start_ms = 1_780_630_000_000i64;
    let reply_ms = start_ms - 10_000;
    let (engine, clock) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-ag-viewed-backfill");
    let support = tmp.path.join("support");
    fs::create_dir_all(&support).unwrap();
    write_private_file(
        &support.join("runtime.json"),
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": { "hookAccessEnabled": true }
        }))
        .unwrap(),
    );
    let db_path = tmp
        .path
        .join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db");
    fs::create_dir_all(db_path.parent().unwrap()).unwrap();
    fs::write(&db_path, b"stub").unwrap();

    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
        antigravity_attention_expected: true,
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;
    let conv_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa77";
    let cid = "7".repeat(64);

    let desktop_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 8911,
        parent_pid: 1,
        started_at_ms: start_ms - 20_000,
        start_identity: "Mon Jun 1 10:00:00 2026".to_owned(),
        birth_us: (1_780_629_980, 0),
        executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);

    let clean_partial = || AntigravityPartialReasons {
        active_rows_overflow: false,
        summary_truncated: false,
        descendant_overflow: false,
        unknown_waiting_field: false,
        missing_lifecycle_column: false,
        batch_overflow: false,
    };

    // Poll 1: DB discovers an unread backfill reply (`completion_id = Some(cid)`).
    let cid_p1 = cid.clone();
    let unread_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Complete,
                    error_code: None,
                    partial_reasons: clean_partial(),
                    attention_findings: Vec::new(),
                    cleared_waiting_ids: Vec::new(),
                    resumed_running_ids: Vec::new(),
                    idle_ids: Vec::new(),
                    viewed_ids: Vec::new(),
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    new_running: Vec::new(),
                    unread: vec![AntigravityUnreadItem {
                        conversation_id: conv_id.to_owned(),
                        completion_id: cid_p1.clone(),
                        modified_ms: reply_ms,
                        workspace_root: None,
                        sidebar_project_id: None,
                    }],
                    titles: BTreeMap::new(),
                    sidebar_projects: BTreeMap::new(),
                    workspace_assignments: BTreeMap::new(),
                },
            )))
        }),
    };
    let mut collector = AntigravityCollector::new(CollectorPaths::new(&tmp.path, &support));
    let (_tx, rx) = watch::channel(false);
    collector
        .poll_once(
            &engine,
            &desktop_enum,
            &unread_reader,
            SampleMeta { auth_epoch, run: 1, seq: 1 },
            rx.clone(),
        )
        .await
        .unwrap();
    assert_eq!(engine.snapshot().global_color, SignalColor::Yellow);

    // Advance wall clock by 20s and poll again: `updated_at_ms` passed to database-reader MUST stay
    // pinned to `changed_at_ms` (`reply_ms`), NOT advance to poll wall clock, AND `viewed_ids` MUST
    // pass the matching `completion_id` so the yellow backfill light clears to Green!
    clock.store(start_ms + 20_000, Ordering::SeqCst);
    let observed_updated_at = Arc::new(Mutex::new(None::<i64>));
    let obs_clone = Arc::clone(&observed_updated_at);
    let viewed_reader = MockReaderClient {
        handler: Arc::new(move |req| {
            if let ReaderRequest::AntigravityAttention(r) = req {
                *obs_clone.lock().unwrap() = r.tracked_tasks.first().map(|t| t.updated_at_ms);
            }
            Ok(ReaderResponse::AntigravityAttention(Box::new(
                AntigravityAttentionResponse {
                    coverage: SampleCoverage::Complete,
                    error_code: None,
                    partial_reasons: clean_partial(),
                    attention_findings: Vec::new(),
                    cleared_waiting_ids: Vec::new(),
                    resumed_running_ids: Vec::new(),
                    idle_ids: Vec::new(),
                    viewed_ids: vec![conv_id.to_owned()],
                    retired_ids: Vec::new(),
                    archived_ids: Vec::new(),
                    new_running: Vec::new(),
                    unread: Vec::new(),
                    titles: BTreeMap::new(),
                    sidebar_projects: BTreeMap::new(),
                    workspace_assignments: BTreeMap::new(),
                },
            )))
        }),
    };
    collector
        .poll_once(
            &engine,
            &desktop_enum,
            &viewed_reader,
            SampleMeta { auth_epoch, run: 1, seq: 2 },
            rx,
        )
        .await
        .unwrap();

    assert_eq!(
        *observed_updated_at.lock().unwrap(),
        Some(reply_ms),
        "tracked task updated_at_ms MUST stay pinned to changed_at_ms (reply occurrence time), not poll wall clock"
    );
    assert_eq!(
        engine.snapshot().global_color,
        SignalColor::Green,
        "direct host view on a backfill unread Antigravity conversation MUST clear the yellow light"
    );
}
