use crate::common::{
    make_engine, make_manual_engine, write_private_file, write_private_json,
    MockProcessEnumerator, MockReaderClient, TempDir,
};
use coding_lights_collector::hosts::grok_build::GrokBuildCollector;
use coding_lights_collector::hosts::{CollectorPaths, SampleMeta};
use coding_lights_collector::worker::{DatabaseReaderClient, SubprocessDatabaseReader, WorkerError};
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::SignalColor;
use coding_lights_engine::AuthorizationSnapshot;
use coding_lights_os_lite::process::ProcessRow;
use coding_lights_os_lite::reader_protocol::{
    GrokBuildMetadataResponse, GrokBuildViewState, ReaderRequest, ReaderResponse,
};
#[cfg(target_os = "macos")]
use coding_lights_os_lite::sqlite_snapshot::create_synthetic_stale_lease_for_test;
use coding_lights_os_lite::sqlite_snapshot::recover_stale_leases;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

#[cfg(unix)]
#[tokio::test]
async fn hanging_worker_sigkill_reap_lease_recovery_and_zero_molten_log() {
    // 1. Slow/hanging worker killed with SIGKILL after hard timeout + child reaped + stale lease cleaned!
    let tmp = TempDir::new("cl-sigkill-13");
    let dummy_db = tmp.path.join("dummy.db");
    fs::write(&dummy_db, b"sqlite-placeholder").unwrap();

    // Simulate a stranded 0700 snapshot lease left by a dead worker PID under scope `grok-build`.
    #[cfg(target_os = "macos")]
    let stale_lease_dir = create_synthetic_stale_lease_for_test("grok-build", 99_999_999)
        .expect("create synthetic stale lease");
    #[cfg(target_os = "macos")]
    assert!(stale_lease_dir.exists());

    // Spawn a hanging `/bin/sh -c "sleep 30"` via SubprocessDatabaseReader with 150ms hard timeout!
    let hanging = SubprocessDatabaseReader::with_args(
        "/bin/sh",
        vec!["-c".to_owned(), "sleep 30".to_owned()],
    );
    let (_tx, rx) = watch::channel(false);
    let t0 = std::time::Instant::now();
    let res = hanging
        .execute(
            "grok-build",
            ReaderRequest::GrokBuildMetadata(
                coding_lights_os_lite::reader_protocol::GrokBuildMetadataRequest {
                    home_dir: tmp.path.to_string_lossy().into_owned(),
                    view_ids: Vec::new(),
                    presentation_ids: Vec::new(),
                },
            ),
            Duration::from_millis(150),
            rx,
        )
        .await;
    assert_eq!(res.unwrap_err(), WorkerError::Timeout);
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "SIGKILL + reap must complete promptly, took {:?}",
        t0.elapsed()
    );
    // Scoped stale 0700 snapshot lease MUST be cleaned up automatically after timeout kill!
    #[cfg(target_os = "macos")]
    assert!(
        !stale_lease_dir.exists(),
        "stale snapshot lease must be recovered after worker kill"
    );
    let _ = recover_stale_leases(Some(&["grok-build"]));

    // 2. Grok Build ZERO `molten.log`: a failed turn remains raw `failed` even if molten.log exists!
    let start_ms = 1_780_308_000_000;
    let (engine, clock) = make_manual_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild]),
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    // Place a synthetic `molten.log` in home_dir claiming approval/quota — must be 100% ignored!
    let molten_dir = tmp.path.join(".grok-build").join("logs");
    fs::create_dir_all(&molten_dir).unwrap();
    fs::write(molten_dir.join("molten.log"), b"RATE_LIMIT_EXCEEDED waiting_approval\n").unwrap();

    let fail_seed = engine
        .process_authorized_event(
            epoch,
            &json!({
                "kind": "turn",
                "op": "fail",
                "failure": "failed",
                "via": "hook",
                "agent": "grok-build",
                "platform": "macos",
                "project_id": "proj-grok-fail",
                "task_id": "grok-build-hook-66666666-6666-4666-8666-666666666666",
                "timestamp": format_iso_ms(start_ms),
                "workspace": { "project_name": "fail-repo", "cwd": "/tmp/fail-repo" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(fail_seed.decision.ok, "fail seed rejected: {:?}", fail_seed.decision.error);

    let support_grok = tmp.path.join("grok-support");
    write_private_file(
        &support_grok.join("runtime.json"),
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "grokBuild": { "conversationMetadataAccessEnabled": true }
        }))
        .unwrap(),
    );
    let mut grok = GrokBuildCollector::new(CollectorPaths::new(&tmp.path, &support_grok));
    let empty_enum = MockProcessEnumerator::complete(Vec::new());
    let (_tx2, rx2) = watch::channel(false);
    grok.poll_once(
        &engine,
        &empty_enum,
        None,
        SampleMeta {
            auth_epoch: epoch,
            run: 1,
            seq: 1,
        },
        rx2,
    )
    .await
    .unwrap();

    let snap_failed = engine.snapshot();
    let failed_task = snap_failed
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == "grok-build-hook-66666666-6666-4666-8666-666666666666")
        .expect("failed grok task remains visible");
    assert_eq!(
        failed_task.current_status, "failed",
        "without molten.log, failed Grok Build turn must stay raw `failed`"
    );

    // 3. Grok Build watermark guard — stale `hasUnread=0` + `selected_agent_id` from Turn 1
    //    MUST NEVER dismiss Turn 2's newer unread reply!
    let conv_id = "99999999-9999-4999-8999-999999999999";
    let hook_tid = format!("grok-build-hook-{conv_id}");
    let desktop_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 4321,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_307_995, 0),
        executable: "/Applications/Cursor.app/Contents/MacOS/Cursor".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);

    // Turn 1 reply at t = start_ms
    let r1 = engine
        .process_authorized_event(
            epoch,
            &json!({
                "kind": "turn",
                "op": "reply",
                "via": "hook",
                "agent": "grok-build",
                "platform": "macos",
                "project_id": "proj-wm",
                "task_id": hook_tid,
                "completion_id": "2222222222222222222222222222222222222222222222222222222222222222",
                "timestamp": format_iso_ms(start_ms),
                "workspace": { "project_name": "wm-repo", "cwd": "/tmp/wm-repo" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(r1.decision.ok);

    // Fresh watermark at start_ms + 1_000 acknowledges Turn 1 cleanly!
    let stale_wm_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            let mut states = BTreeMap::new();
            states.insert(
                conv_id.to_owned(),
                GrokBuildViewState {
                    has_unread_messages: Some(0),
                    last_updated_at_ms: Some(start_ms + 1_000),
                    marks_at_ms: None,
                    is_archived: None,
                },
            );
            Ok(ReaderResponse::GrokBuildMetadata(
                GrokBuildMetadataResponse {
                    states,
                    presentations: BTreeMap::new(),
                    selected_agent_id: Some(conv_id.to_owned()),
                    modern_session_ids: Vec::new(),
                },
            ))
        }),
    };
    let (_tx_wm1, rx_wm1) = watch::channel(false);
    let out_wm1 = grok
        .poll_once(
            &engine,
            &desktop_enum,
            Some(&stale_wm_reader),
            SampleMeta {
                auth_epoch: epoch,
                run: 1,
                seq: 2,
            },
            rx_wm1,
        )
        .await
        .unwrap();
    assert_eq!(out_wm1.applied_receipt_count, 1, "Turn 1 fresh watermark must be accepted");

    // Advance clock to Turn 2 reply at start_ms + 10_000
    let turn2_ms = start_ms + 10_000;
    clock.store(turn2_ms, Ordering::SeqCst);
    let r2 = engine
        .process_authorized_event(
            epoch,
            &json!({
                "kind": "turn",
                "op": "reply",
                "via": "hook",
                "agent": "grok-build",
                "platform": "macos",
                "project_id": "proj-wm",
                "task_id": hook_tid,
                "completion_id": "3333333333333333333333333333333333333333333333333333333333333333",
                "timestamp": format_iso_ms(turn2_ms),
                "workspace": { "project_name": "wm-repo", "cwd": "/tmp/wm-repo" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(r2.decision.ok);

    // Same stale Turn 1 reader state (`last_updated_at_ms = start_ms + 1_000`) arrives after Turn 2:
    // MUST NOT dismiss Turn 2!
    let (_tx_wm2, rx_wm2) = watch::channel(false);
    let out_wm2 = grok
        .poll_once(
            &engine,
            &desktop_enum,
            Some(&stale_wm_reader),
            SampleMeta {
                auth_epoch: epoch,
                run: 1,
                seq: 3,
            },
            rx_wm2,
        )
        .await
        .unwrap();
    assert_eq!(
        out_wm2.applied_receipt_count, 0,
        "stale Turn 1 watermark MUST NOT dismiss Turn 2 reply"
    );
    let turn2_status = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == hook_tid)
        .expect("Turn 2 task present")
        .current_status
        .clone();
    assert_eq!(
        turn2_status, "waiting_confirm",
        "Turn 2 MUST remain waiting_confirm after stale watermark"
    );
}


#[tokio::test]
async fn grok_build_rejects_stale_marks_below_last_updated_and_publishes_presentation_titles() {
    use coding_lights_os_lite::reader_protocol::{
        GrokBuildMetadataResponse, GrokBuildPresentationRow, GrokBuildViewState,
    };

    let tmp = TempDir::new("grok-stale-marks");
    let start_ms = 1_780_400_000_000i64;
    let (engine, _clock) = make_engine(start_ms);
    let mut lanes = BTreeSet::new();
    lanes.insert(BuiltinHostLane::GrokBuild);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: lanes,
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    let runtime_cfg_path = tmp.path.join("runtime.json");
    write_private_json(
        &runtime_cfg_path,
        &json!({
            "schemaVersion": 1,
            "grokBuild": { "conversationMetadataAccessEnabled": true }
        }),
    );

    let conv_id = "00000009-0000-4000-8000-000000000009";
    let task_id = format!("grok-build-hook-{conv_id}");
    let seed = engine
        .process_authorized_event(
            auth_epoch,
            &json!({
                "kind": "turn",
                "op": "reply",
                "via": "hook",
                "agent": "grok-build",
                "platform": "macos",
                "project_id": "proj-grok",
                "task_id": task_id,
                "timestamp": format_iso_ms(start_ms),
                "workspace": { "project_name": "GrokRepo", "cwd": "/tmp/grok" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(seed.decision.ok);

    let proc_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 5500,
        parent_pid: 1,
        started_at_ms: start_ms - 10_000,
        start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
        birth_us: (1_780_399_990, 0),
        executable: "/Applications/Cursor.app/Contents/MacOS/Cursor".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);

    // `marks_at_ms` is within 500ms of reply_at_ms, BUT `last_updated_at_ms` is NEWER than
    // `marks_at_ms` (meaning `marks_at_ms` belonged to the previous turn!). MUST NOT dismiss!
    // Also without a confirmed baseline, `marks_at_ms == reply_at_ms - 1` (even with
    // `last_updated_at_ms <= marks_at_ms`) MUST NOT dismiss via 500ms lag tolerance!
    let pre_baseline_resp = {
        let mut states = BTreeMap::new();
        states.insert(
            conv_id.to_owned(),
            GrokBuildViewState {
                has_unread_messages: Some(0),
                last_updated_at_ms: Some(start_ms - 1),
                is_archived: Some(0),
                marks_at_ms: Some(start_ms - 1),
            },
        );
        let mut presentations = BTreeMap::new();
        presentations.insert(
            conv_id.to_owned(),
            Some(GrokBuildPresentationRow {
                id: conv_id.to_owned(),
                title: Some("Real Grok Title".to_owned()),
                parent_id: None,
                parent_title: None,
                relation: None,
            }),
        );
        GrokBuildMetadataResponse {
            selected_agent_id: Some(conv_id.to_owned()),
            states,
            presentations,
            modern_session_ids: vec![conv_id.to_owned()],
        }
    };
    let pre_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            Ok(ReaderResponse::GrokBuildMetadata(pre_baseline_resp.clone()))
        }),
    };
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let mut collector = GrokBuildCollector::new(CollectorPaths::new(&tmp.path, &tmp.path));
    let pre_out = collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&pre_reader),
            SampleMeta {
                auth_epoch,
                run: 1,
                seq: 1,
            },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        pre_out.applied_receipt_count, 0,
        "without a confirmed baseline, marks_at_ms 1ms before reply MUST NOT dismiss Grok Build reply"
    );
    assert_eq!(engine.snapshot().global_color, SignalColor::Yellow);

    let mut states = BTreeMap::new();
    states.insert(
        conv_id.to_owned(),
        GrokBuildViewState {
            has_unread_messages: Some(0),
            last_updated_at_ms: Some(start_ms + 200),
            is_archived: Some(0),
            marks_at_ms: Some(start_ms - 100),
        },
    );
    let mut presentations = BTreeMap::new();
    presentations.insert(
        conv_id.to_owned(),
        Some(GrokBuildPresentationRow {
            id: conv_id.to_owned(),
            title: Some("Real Grok Title".to_owned()),
            parent_id: None,
            parent_title: None,
            relation: None,
        }),
    );
    let mock_resp = GrokBuildMetadataResponse {
        selected_agent_id: Some(conv_id.to_owned()),
        states,
        presentations,
        modern_session_ids: vec![conv_id.to_owned()],
    };
    let reader = MockReaderClient {
        handler: Arc::new(move |_| Ok(ReaderResponse::GrokBuildMetadata(mock_resp.clone()))),
    };
    let out = collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&reader),
            SampleMeta {
                auth_epoch,
                run: 1,
                seq: 2,
            },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        out.applied_receipt_count, 0,
        "stale marks_at_ms < last_updated_at_ms MUST NOT dismiss newer Grok Build reply"
    );
    assert_eq!(engine.snapshot().global_color, SignalColor::Yellow);
    // Title presentation WAS delivered!
    let task = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == task_id)
        .cloned()
        .unwrap();
    assert_eq!(
        task.conversation.as_ref().and_then(|c| c.title.as_deref()),
        Some("Real Grok Title")
    );

    // counterexample:
    // 1) Confirm Turn 1 (reply at start_ms) with exact read mark at start_ms -> establishes baseline = start_ms.
    let mut turn1_states = BTreeMap::new();
    turn1_states.insert(
        conv_id.to_owned(),
        GrokBuildViewState {
            has_unread_messages: Some(0),
            last_updated_at_ms: Some(start_ms),
            is_archived: Some(0),
            marks_at_ms: Some(start_ms),
        },
    );
    let turn1_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            Ok(ReaderResponse::GrokBuildMetadata(GrokBuildMetadataResponse {
                selected_agent_id: Some(conv_id.to_owned()),
                states: turn1_states.clone(),
                presentations: BTreeMap::new(),
                modern_session_ids: vec![conv_id.to_owned()],
            }))
        }),
    };
    let turn1_out = collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&turn1_reader),
            SampleMeta {
                auth_epoch,
                run: 1,
                seq: 3,
            },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert_eq!(turn1_out.applied_receipt_count, 1, "exact mark at start_ms confirms Turn 1");
    assert_eq!(engine.snapshot().global_color, SignalColor::Green);

    // 2) Turn 2 reply arrives at start_ms + 1_000.
    //    SQLite STILL has old `last_updated_at_ms = start_ms` (did NOT advance!),
    //    even though an old-turn later read mark wrote `marks_at_ms = start_ms + 900` (> baseline, within 500ms of reply!).
    //    Because `last_updated_at_ms` did NOT strictly advance past baseline, 500ms lag tolerance MUST NOT apply!
    _clock.store(start_ms + 1_000, Ordering::SeqCst);
    let turn2_reply = json!({
        "kind": "turn",
        "op": "reply",
        "via": "hook",
        "agent": "grok-build",
        "platform": "macos",
        "project_id": "proj-grok",
        "task_id": task_id,
        "completion_id": "2222222222222222222222222222222222222222222222222222222222222222",
        "timestamp": format_iso_ms(start_ms + 1_000),
        "workspace": { "project_name": "GrokProj", "cwd": "/tmp/grok" },
        "session": { "surface": "desktop" }
    });
    assert!(
        engine
            .process_authorized_event(auth_epoch, &turn2_reply)
            .unwrap()
            .decision
            .ok
    );
    assert_eq!(engine.snapshot().global_color, SignalColor::Yellow);

    let mut old_turn_later_mark = BTreeMap::new();
    old_turn_later_mark.insert(
        conv_id.to_owned(),
        GrokBuildViewState {
            has_unread_messages: Some(0),
            last_updated_at_ms: Some(start_ms),
            is_archived: Some(0),
            marks_at_ms: Some(start_ms + 900),
        },
    );
    let lag_guard_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            Ok(ReaderResponse::GrokBuildMetadata(GrokBuildMetadataResponse {
                selected_agent_id: Some(conv_id.to_owned()),
                states: old_turn_later_mark.clone(),
                presentations: BTreeMap::new(),
                modern_session_ids: vec![conv_id.to_owned()],
            }))
        }),
    };
    let lag_guard_out = collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&lag_guard_reader),
            SampleMeta {
                auth_epoch,
                run: 1,
                seq: 4,
            },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        lag_guard_out.applied_receipt_count, 0,
        "later marks_at_ms on OLD turn (unchanged last_updated_at_ms) MUST NOT unlock 500ms lag for new reply"
    );
    assert_eq!(engine.snapshot().global_color, SignalColor::Yellow);

    // Counterexample: Foreground view establishes baseline while `marks_at_ms < last_updated_at_ms`.
    // Baseline MUST record `max(marks_at_ms, last_updated_at_ms)` = T so a later old-turn mark cannot spoof turn advance!
    let t_fg = start_ms + 5_000;
    let conv_fg = "22222222-2222-4222-8222-222222222223";
    let task_fg = format!("grok-build-hook-{conv_fg}");
    _clock.store(t_fg, Ordering::SeqCst);
    assert!(
        engine
            .process_authorized_event(
                auth_epoch,
                &json!({
                    "kind": "turn", "op": "reply", "via": "hook", "agent": "grok-build", "platform": "macos",
                    "project_id": "proj-grok", "task_id": task_fg,
                    "completion_id": "3333333333333333333333333333333333333333333333333333333333333333",
                    "timestamp": format_iso_ms(t_fg),
                    "workspace": { "project_name": "GrokProj", "cwd": "/tmp/grok" },
                    "session": { "surface": "desktop" }
                })
            )
            .unwrap()
            .decision
            .ok
    );
    // Confirm Turn 1 via foreground observation (so `row.already_viewed == true`) and PROVE it actually applied!
    let fg_cands = engine.foreground_candidates();
    assert!(
        !fg_cands.is_empty(),
        "grok-build-hook task MUST appear in foreground_candidates()"
    );
    assert!(
        engine.acknowledge_foreground_view(&fg_cands, "chat_tab", conv_fg),
        "foreground view MUST confirm Turn 1 for conv_fg"
    );
    let fg_task_after_confirm = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == task_fg)
        .cloned()
        .unwrap();
    assert_eq!(fg_task_after_confirm.current_status, "confirmed");

    let low_mark_called = Arc::new(AtomicBool::new(false));
    let low_mark_called_c = low_mark_called.clone();
    let fg_low_mark_reader = MockReaderClient {
        handler: Arc::new(move |req| {
            if let ReaderRequest::GrokBuildMetadata(r) = req
                && r.view_ids.iter().any(|id| id == conv_fg)
            {
                low_mark_called_c.store(true, Ordering::SeqCst);
            }
            let mut st = BTreeMap::new();
            st.insert(
                conv_fg.to_owned(),
                GrokBuildViewState {
                    has_unread_messages: Some(0),
                    last_updated_at_ms: Some(t_fg),
                    is_archived: Some(0),
                    marks_at_ms: Some(t_fg - 1),
                },
            );
            Ok(ReaderResponse::GrokBuildMetadata(GrokBuildMetadataResponse {
                selected_agent_id: Some(conv_fg.to_owned()),
                states: st,
                presentations: BTreeMap::new(),
                modern_session_ids: vec![conv_fg.to_owned()],
            }))
        }),
    };
    collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&fg_low_mark_reader),
            SampleMeta { auth_epoch, run: 1, seq: 5 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        low_mark_called.load(Ordering::SeqCst),
        "baseline reader MUST actually be queried for conv_fg"
    );

    // Now Turn 2 reply arrives at t_fg + 1_000 while SQLite still shows old turn `updated = t_fg`, `marks = t_fg + 900`.
    _clock.store(t_fg + 1_000, Ordering::SeqCst);
    assert!(
        engine
            .process_authorized_event(
                auth_epoch,
                &json!({
                    "kind": "turn", "op": "reply", "via": "hook", "agent": "grok-build", "platform": "macos",
                    "project_id": "proj-grok", "task_id": task_fg,
                    "completion_id": "4444444444444444444444444444444444444444444444444444444444444444",
                    "timestamp": format_iso_ms(t_fg + 1_000),
                    "workspace": { "project_name": "GrokProj", "cwd": "/tmp/grok" },
                    "session": { "surface": "desktop" }
                })
            )
            .unwrap()
            .decision
            .ok
    );
    let spoof_called = Arc::new(AtomicBool::new(false));
    let spoof_called_c = spoof_called.clone();
    let fg_spoof_reader = MockReaderClient {
        handler: Arc::new(move |req| {
            if let ReaderRequest::GrokBuildMetadata(r) = req
                && r.view_ids.iter().any(|id| id == conv_fg)
            {
                spoof_called_c.store(true, Ordering::SeqCst);
            }
            let mut st = BTreeMap::new();
            st.insert(
                conv_fg.to_owned(),
                GrokBuildViewState {
                    has_unread_messages: Some(0),
                    last_updated_at_ms: Some(t_fg),
                    is_archived: Some(0),
                    marks_at_ms: Some(t_fg + 900),
                },
            );
            Ok(ReaderResponse::GrokBuildMetadata(GrokBuildMetadataResponse {
                selected_agent_id: Some(conv_fg.to_owned()),
                states: st,
                presentations: BTreeMap::new(),
                modern_session_ids: vec![conv_fg.to_owned()],
            }))
        }),
    };
    let fg_spoof_out = collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&fg_spoof_reader),
            SampleMeta { auth_epoch, run: 1, seq: 6 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        spoof_called.load(Ordering::SeqCst),
        "spoof reader MUST actually be queried for conv_fg"
    );
    assert_eq!(
        fg_spoof_out.applied_receipt_count, 0,
        "foreground baseline MUST use max(marks_at_ms, last_updated_at_ms) so old turn cannot fake turn advance"
    );

    // Disk revocation of Grok Build metadata consent DURING async reader call MUST commit 0 receipts & 0 titles!
    let runtime_path_for_revoke = tmp.path.join("runtime.json");
    let revoke_called = Arc::new(AtomicBool::new(false));
    let revoke_called_c = revoke_called.clone();
    let revoke_during_read = MockReaderClient {
        handler: Arc::new(move |req| {
            if let ReaderRequest::GrokBuildMetadata(r) = req
                && r.view_ids.iter().any(|id| id == conv_fg)
            {
                revoke_called_c.store(true, Ordering::SeqCst);
            }
            write_private_json(
                &runtime_path_for_revoke,
                &json!({
                    "schemaVersion": 1,
                    "grokBuild": { "conversationMetadataAccessEnabled": false }
                }),
            );
            let mut st = BTreeMap::new();
            st.insert(
                conv_fg.to_owned(),
                GrokBuildViewState {
                    has_unread_messages: Some(0),
                    last_updated_at_ms: Some(t_fg + 1_000),
                    is_archived: Some(0),
                    marks_at_ms: Some(t_fg + 1_000),
                },
            );
            let mut pres = BTreeMap::new();
            pres.insert(
                conv_fg.to_owned(),
                Some(GrokBuildPresentationRow {
                    id: conv_fg.to_owned(),
                    title: Some("Should Not Publish".to_owned()),
                    parent_id: None,
                    parent_title: None,
                    relation: None,
                }),
            );
            Ok(ReaderResponse::GrokBuildMetadata(GrokBuildMetadataResponse {
                selected_agent_id: Some(conv_fg.to_owned()),
                states: st,
                presentations: pres,
                modern_session_ids: vec![conv_fg.to_owned()],
            }))
        }),
    };
    let revoked_out = collector
        .poll_once(
            &engine,
            &proc_enum,
            Some(&revoke_during_read),
            SampleMeta { auth_epoch, run: 1, seq: 7 },
            cancel_rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        revoke_called.load(Ordering::SeqCst),
        "revoke_during_read MUST actually be queried for conv_fg (anti-tautology)"
    );
    assert_eq!(
        revoked_out.applied_receipt_count, 0,
        "disk revocation during Grok async read MUST discard in-flight receipt"
    );
    let fg_task = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == task_fg)
        .cloned()
        .unwrap();
    assert_eq!(fg_task.current_status, "waiting_confirm");
    assert_eq!(fg_task.conversation.as_ref().and_then(|c| c.title.as_deref()), None);

    // Re-enable metadata, confirm Turn 2 cleanly (establishing baseline t_fg + 1_000),
    // then trigger a reader `Err` while disk consent is revoked -> error branch MUST clear `read_markers`,
    // so after re-enabling metadata, a new reply at t_fg + 2_000 MUST reject lagging mark t_fg + 1_900 (no baseline -> 0ms lag)!
    write_private_json(
        &tmp.path.join("runtime.json"),
        &json!({ "schemaVersion": 1, "grokBuild": { "conversationMetadataAccessEnabled": true } }),
    );
    let confirm_t2_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            let mut st = BTreeMap::new();
            st.insert(
                conv_fg.to_owned(),
                GrokBuildViewState {
                    has_unread_messages: Some(0),
                    last_updated_at_ms: Some(t_fg + 1_000),
                    is_archived: Some(0),
                    marks_at_ms: Some(t_fg + 1_000),
                },
            );
            Ok(ReaderResponse::GrokBuildMetadata(GrokBuildMetadataResponse {
                selected_agent_id: Some(conv_fg.to_owned()),
                states: st,
                presentations: BTreeMap::new(),
                modern_session_ids: vec![conv_fg.to_owned()],
            }))
        }),
    };
    let t2_conf = collector
        .poll_once(&engine, &proc_enum, Some(&confirm_t2_reader), SampleMeta { auth_epoch, run: 1, seq: 8 }, cancel_rx.clone())
        .await
        .unwrap();
    assert_eq!(t2_conf.applied_receipt_count, 1);

    let rt_err_revoke = tmp.path.join("runtime.json");
    let err_revoke_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            write_private_json(
                &rt_err_revoke,
                &json!({ "schemaVersion": 1, "grokBuild": { "conversationMetadataAccessEnabled": false } }),
            );
            Err(WorkerError::ProtocolFailed)
        }),
    };
    let err_out = collector
        .poll_once(&engine, &proc_enum, Some(&err_revoke_reader), SampleMeta { auth_epoch, run: 1, seq: 9 }, cancel_rx.clone())
        .await
        .unwrap();
    assert!(err_out.enhancer_failed);

    // Re-enable metadata and send Turn 3 at t_fg + 2_000; because error branch cleared baseline,
    // a lagging mark at t_fg + 1_900 (-100ms) MUST NOT confirm even though updated = t_fg + 1_900 > old baseline!
    write_private_json(
        &tmp.path.join("runtime.json"),
        &json!({ "schemaVersion": 1, "grokBuild": { "conversationMetadataAccessEnabled": true } }),
    );
    _clock.store(t_fg + 2_000, Ordering::SeqCst);
    assert!(
        engine
            .process_authorized_event(
                auth_epoch,
                &json!({
                    "kind": "turn", "op": "reply", "via": "hook", "agent": "grok-build", "platform": "macos",
                    "project_id": "proj-grok", "task_id": task_fg,
                    "completion_id": "5555555555555555555555555555555555555555555555555555555555555555",
                    "timestamp": format_iso_ms(t_fg + 2_000),
                    "workspace": { "project_name": "GrokProj", "cwd": "/tmp/grok" },
                    "session": { "surface": "desktop" }
                })
            )
            .unwrap()
            .decision
            .ok
    );
    let post_err_reader = MockReaderClient {
        handler: Arc::new(move |_| {
            let mut st = BTreeMap::new();
            st.insert(
                conv_fg.to_owned(),
                GrokBuildViewState {
                    has_unread_messages: Some(0),
                    last_updated_at_ms: Some(t_fg + 1_900),
                    is_archived: Some(0),
                    marks_at_ms: Some(t_fg + 1_900),
                },
            );
            Ok(ReaderResponse::GrokBuildMetadata(GrokBuildMetadataResponse {
                selected_agent_id: Some(conv_fg.to_owned()),
                states: st,
                presentations: BTreeMap::new(),
                modern_session_ids: vec![conv_fg.to_owned()],
            }))
        }),
    };
    let post_err_out = collector
        .poll_once(&engine, &proc_enum, Some(&post_err_reader), SampleMeta { auth_epoch, run: 1, seq: 10 }, cancel_rx)
        .await
        .unwrap();
    assert_eq!(
        post_err_out.applied_receipt_count, 0,
        "reader Err + disk revocation MUST have cleared baseline so lagging mark cannot confirm Turn 3"
    );
}
