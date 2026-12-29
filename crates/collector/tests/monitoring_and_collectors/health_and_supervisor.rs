use crate::common::{
    make_manual_engine, write_private_file, MockProcessEnumerator, MockReaderClient, TempDir,
};
use coding_lights_collector::accelerator::{
    AcceleratorHealth, FileWatchAccelerator, GrokWakeSocketServer,
};
use coding_lights_collector::hosts::grok_build::GrokBuildCollector;
use coding_lights_collector::hosts::{CollectorPaths, SampleMeta};
use coding_lights_collector::supervisor::{CollectorSupervisor, RuntimeHost, StartupMode};
use coding_lights_collector::worker::WorkerError;
use coding_lights_core::health::{
    CollectorFailure, FailureCause, FailureStage, MonitorSource, MonitoringIssue, SampleCoverage,
    SampleReport, DEFAULT_INITIAL_SAMPLE_TIMEOUT_MS, WAKE_GAP_MS, WAKE_GRACE_MS,
};
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::SignalColor;
use coding_lights_engine::http_server::LoopbackServerConfig;
use coding_lights_engine::{AuthorizationSnapshot, CustomConnectorSpec, EngineHandle};
use coding_lights_os_lite::private_files::inspect_private_runtime_config;
use coding_lights_os_lite::process::{
    CwdObservation, ProcessEnumerator, ProcessRow, ProcessSnapshot, ProcessSnapshotCoverage,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{watch, Notify};

#[test]
fn startup_awaiting_sample_no_false_green_and_first_failure_red() {
    let start_ms = 1_780_308_000_000;
    let (engine, clock) = make_manual_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    // #1a: Immediately after startup, before any sample arrives, monitoring is NOT ready (AwaitingSample),
    // AND external color is None ("offline" on HTTP /global-color — NEVER false green!).
    assert!(!engine.monitoring_ready());
    assert_eq!(engine.effective_external_color(), None);

    // #1b: If initial sample deadline elapses without a sample -> CollectorStalled -> Red!
    clock.store(
        start_ms + DEFAULT_INITIAL_SAMPLE_TIMEOUT_MS + 100,
        Ordering::SeqCst,
    );
    engine.tick();
    let stalled_snap = engine.snapshot();
    assert!(stalled_snap.monitoring_incomplete);
    assert_eq!(stalled_snap.global_color, SignalColor::Red);
    assert_eq!(engine.effective_external_color(), Some(SignalColor::Red));
    assert!(stalled_snap
        .monitoring_issues
        .iter()
        .any(|i| matches!(i, MonitoringIssue::CollectorStalled { .. })));

    // #1c: First Complete sample arrives -> monitoring_ready() == true and global_color == Green!
    let now1 = clock.load(Ordering::SeqCst);
    engine
        .submit_sample(
            epoch,
            SampleReport {
                source: MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Claude,
                },
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            Some(12),
        )
        .expect("submit complete");
    assert!(engine.monitoring_ready());
    assert_eq!(engine.snapshot().global_color, SignalColor::Green);
    assert_eq!(engine.effective_external_color(), Some(SignalColor::Green));

    // #2a: Duplicate (run=1, seq=1) NEVER refreshes heartbeat!
    clock.store(now1 + 5_000, Ordering::SeqCst);
    let accepted = engine
        .submit_sample(
            epoch,
            SampleReport {
                source: MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Claude,
                },
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            Some(5),
        )
        .expect("duplicate submit returns Ok(false)");
    assert!(!accepted, "duplicate (run, seq) must be rejected");

    // #2b: First confirmed core Partial/Failed turns Red IMMEDIATELY (no 2-failure threshold)!
    engine
        .submit_sample(
            epoch,
            SampleReport {
                source: MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Claude,
                },
                run: 1,
                seq: 2,
                coverage: SampleCoverage::Partial,
                failure: Some(CollectorFailure {
                    stage: FailureStage::Process,
                    cause: FailureCause::Incomplete,
                }),
            },
            Some(8),
        )
        .expect("submit partial");
    let red_snap = engine.snapshot();
    assert!(red_snap.monitoring_incomplete);
    assert_eq!(red_snap.global_color, SignalColor::Red);
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runtime_host_background_tick_loop_and_no_false_green_over_http() {
    use std::io::{Read as _, Write as _};
    use std::net::TcpStream;

    let start_ms = 1_780_308_000_000;
    let (engine, clock) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-runtime-host");
    let paths = CollectorPaths::new(&tmp.path, &tmp.path);
    let enum_mock = Arc::new(MockProcessEnumerator::complete(Vec::new()));
    let reader_mock = Arc::new(MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
    });
    let sup = CollectorSupervisor::new(engine.clone(), paths, enum_mock, reader_mock)
        .with_poll_interval(Duration::from_secs(60));
    let token = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let host = RuntimeHost::start(
        engine.clone(),
        LoopbackServerConfig::new(0, token),
        sup,
        AuthorizationSnapshot::default(),
    )
    .await
    .expect("start RuntimeHost");
    let addr = host.server.addr();

    let fetch_global_color = || -> String {
        let mut s = TcpStream::connect(addr).expect("connect");
        let req = format!(
            "GET /global-color HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n",
            addr.port()
        );
        s.write_all(req.as_bytes()).expect("write");
        let mut raw = String::new();
        s.read_to_string(&mut raw).expect("read");
        let (_, body) = raw.split_once("\r\n\r\n").expect("http split");
        let v: Value = serde_json::from_str(body).expect("json");
        v["data"]["color"].as_str().expect("color str").to_owned()
    };

    // Register an expected monitoring source with no sample yet -> HTTP /global-color MUST return "offline"!
    host.engine.set_external_collector_expected("windows", true);
    assert!(!host.engine.monitoring_ready());
    assert_eq!(fetch_global_color(), "offline");

    // Advance clock past initial sample deadline WITHOUT calling `engine.tick()` manually:
    // RuntimeHost's background deadline tick loop MUST automatically transition the snapshot to Red!
    clock.store(
        start_ms + DEFAULT_INITIAL_SAMPLE_TIMEOUT_MS + 500,
        Ordering::SeqCst,
    );
    let mut turned_red = false;
    for _ in 0..80 {
        tokio::time::sleep(Duration::from_millis(25)).await;
        if host.engine.snapshot().monitoring_incomplete
            && host.engine.snapshot().global_color == SignalColor::Red
        {
            turned_red = true;
            break;
        }
    }
    assert!(
        turned_red,
        "RuntimeHost background tick loop MUST automatically mark stalled initial sample Red"
    );
    assert_eq!(fetch_global_color(), "red");

    host.shutdown().await;
}


#[tokio::test]
async fn single_bounded_wake_grace_and_wake_all_lanes() {
    let start_ms = 1_780_308_000_000;
    let (engine, clock) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-wake");
    let paths = CollectorPaths::new(&tmp.path, &tmp.path);
    let enum_mock = Arc::new(MockProcessEnumerator::complete(Vec::new()));
    let reader_mock = Arc::new(MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
    });
    let mut sup = CollectorSupervisor::new(engine.clone(), paths, enum_mock, reader_mock)
        .with_poll_interval(Duration::from_secs(60));

    let plan = sup
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild]),
            ..Default::default()
        })
        .await;

    // Wait briefly for initial poll to complete cleanly (cross-platform: GrokBuild requires no Unix flock).
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(engine.monitoring_ready(), "initial GrokBuild poll should make monitoring ready");

    // Jump wall clock forward by > WAKE_GAP_MS (e.g., 120s laptop sleep).
    let wake_ms = start_ms + WAKE_GAP_MS + 60_000;
    clock.store(wake_ms, Ordering::SeqCst);
    engine.tick();
    // Single bounded 75s wake grace suppresses immediate false red!
    assert!(!engine.snapshot().monitoring_incomplete);

    // Calling wake again during the same grace window MUST NOT infinitely extend grace!
    clock.store(wake_ms + WAKE_GRACE_MS - 1_000, Ordering::SeqCst);
    assert!(!engine.note_system_wake());
    // Passing WAKE_GRACE_MS without a fresh sample turns Red!
    clock.store(wake_ms + WAKE_GRACE_MS + 1_000, Ordering::SeqCst);
    engine.tick();
    assert!(engine.snapshot().monitoring_incomplete);
    assert_eq!(engine.snapshot().global_color, SignalColor::Red);

    // Now trigger `wake_all_enabled_lanes()` -> wakes sleeping Claude lane to publish fresh Complete sample!
    let _ = plan;
    sup.wake_all_enabled_lanes();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        !engine.snapshot().monitoring_incomplete,
        "wake_all_enabled_lanes must promptly trigger lane re-poll and restore Green"
    );

    sup.shutdown().await;
}


#[tokio::test]
async fn enhancer_and_accelerator_failures_never_turn_light_red() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-enhancer");
    let support = tmp.path.join("support");
    fs::create_dir_all(&support).unwrap();
    // Enable metadata enhancer in runtime.json while reader ALWAYS fails!
    write_private_file(
        &support.join("runtime.json"),
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "grokBuild": { "conversationMetadataAccessEnabled": true }
        }))
        .unwrap(),
    );
    let paths = CollectorPaths::new(&tmp.path, &support);

    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild]),
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    // Seed a Grok hook session with unread completion (64-hex completion_id) so Enhancer calls database-reader.
    let seed_grok = engine
        .process_authorized_event(
            epoch,
            &json!({
                "kind": "turn",
                "op": "reply",
                "via": "hook",
                "agent": "grok-build",
                "platform": "macos",
                "project_id": "proj-grok-enh",
                "task_id": "grok-build-hook-55555555-5555-4555-8555-555555555555",
                "completion_id": "1111111111111111111111111111111111111111111111111111111111111111",
                "workspace": { "project_name": "enh-repo", "cwd": "/tmp/enh-repo" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(seed_grok.decision.ok, "seed grok failed: {:?}", seed_grok.decision.error);

    // Failing database-reader (Enhancer failure).
    let failing_reader = MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::Timeout)),
    };
    let enumerator = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 4200,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_307_995, 0),
        executable: "/Applications/Cursor.app/Contents/MacOS/Cursor".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);

    let mut grok = GrokBuildCollector::new(paths);
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let outcome = grok
        .poll_once(
            &engine,
            &enumerator,
            Some(&failing_reader),
            SampleMeta {
                auth_epoch: epoch,
                run: 1,
                seq: 1,
            },
            cancel_rx,
        )
        .await
        .expect("poll_once succeeds");
    assert!(outcome.enhancer_failed, "enhancer failure must be recorded");
    assert_eq!(outcome.coverage, SampleCoverage::Complete);
    assert!(
        !engine.snapshot().monitoring_incomplete,
        "Enhancer failure MUST NOT turn global monitoring incomplete / red"
    );

    // Accelerator failure: FileWatchAccelerator on missing path + GrokWakeSocketServer on missing
    // dir degrade cleanly (`Idle`/`Unavailable`) without EVER turning core monitoring red!
    let mut file_accel = FileWatchAccelerator::new(Arc::new(Notify::new()));
    file_accel.sync_files(&[tmp.path.join("does-not-exist")]);
    assert!(matches!(
        file_accel.health(),
        AcceleratorHealth::Idle | AcceleratorHealth::Unavailable
    ));
    let wake_srv =
        GrokWakeSocketServer::start(&tmp.path.join("missing-support"), Arc::new(Notify::new()))
            .await;
    assert_eq!(wake_srv.health(), AcceleratorHealth::Unavailable);
    assert!(!engine.snapshot().monitoring_incomplete);
}


#[test]
fn capacity_limit_and_zero_sensitive_leak_in_diagnostics() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    // Seed sensitive-looking path/title/session ID into engine and VERIFY they actually land in
    // CoreStore (no false-green silent rejection!) BEFORE asserting diagnostics redaction!
    let secret_path = "/Users/example/secret-merger-project-xyz";
    let secret_session = "55555555-5555-4555-8555-555555555559";
    let secret_title = "Confidential Board Memo Title";
    let turn_out = engine
        .process_authorized_event(
            epoch,
            &json!({
                "kind": "turn",
                "op": "begin",
                "via": "hook",
                "agent": "antigravity",
                "platform": "macos",
                "project_id": "proj-secret",
                "task_id": secret_session,
                "timestamp": format_iso_ms(start_ms),
                "workspace": {
                    "project_name": "secret-merger",
                    "cwd": secret_path
                },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(
        turn_out.decision.ok,
        "turn seed MUST succeed before testing redaction: {:?}",
        turn_out.decision.error
    );
    let session_gen = engine.with_engine(|e| {
        e.store()
            .sessions
            .values()
            .find(|s| s.task_id == secret_session)
            .expect("seeded session must exist in CoreStore")
            .generation
            .clone()
    });
    let pres_out = engine
        .process_authorized_internal_event(
            epoch,
            coding_lights_core::internal_event::InternalEvent::Presentation(
                coding_lights_core::internal_event::InternalPresentationEvent {
                    agent: "antigravity".to_owned(),
                    platform: coding_lights_core::types::EventPlatform::Macos,
                    project_id: "proj-secret".to_owned(),
                    task_id: secret_session.to_owned(),
                    expected_generation: session_gen,
                    host_session_id: None,
                    timestamp: Some(format_iso_ms(start_ms + 100)),
                    conversation: Some(coding_lights_core::types::ConversationPresentation {
                        id: secret_session.to_owned(),
                        title: Some(secret_title.to_owned()),
                        parent_id: None,
                        parent_title: None,
                        relation: None,
                    }),
                },
            ),
        )
        .unwrap();
    assert!(
        pres_out.decision.ok,
        "presentation seed MUST succeed before testing redaction: {:?}",
        pres_out.decision.error
    );
    let seeded_snap = engine.snapshot();
    assert!(
        seeded_snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| {
                t.task_id == secret_session
                    && t.conversation
                        .as_ref()
                        .and_then(|c| c.title.as_deref())
                        == Some(secret_title)
            }),
        "secret_title MUST actually be stored in snapshot before testing redaction"
    );

    // Mark missed tasks capacity incomplete and submit a Complete sample so CapacityLimit is visible.
    engine.with_engine(|e| {
        e.set_missed_tasks_incomplete(true, start_ms);
    });
    engine
        .submit_sample(
            epoch,
            SampleReport {
                source: MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Antigravity,
                },
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            Some(10),
        )
        .unwrap();

    let snap = engine.snapshot();
    assert!(snap.monitoring_incomplete);
    assert_eq!(snap.global_color, SignalColor::Red);
    assert!(snap
        .monitoring_issues
        .iter()
        .any(|i| matches!(i, MonitoringIssue::CapacityLimit)));
    assert!(!snap.capacity_sub_reasons.is_empty());

    // Serialize redacted diagnostics and assert ZERO sensitive leaks!
    let diag = engine.with_engine(|e| e.redacted_diagnostics(start_ms));
    let diag_json = serde_json::to_string(&diag).expect("serialize diagnostics");
    for forbidden in [secret_path, secret_session, secret_title, "/Users/example", "merger"] {
        assert!(
            !diag_json.contains(forbidden),
            "redacted diagnostics leaked `{forbidden}`: {diag_json}"
        );
    }
}


#[tokio::test]
async fn revocation_epoch_gate_awaits_lane_stop_and_preserves_healthy_hosts() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-revoke");
    let paths = CollectorPaths::new(&tmp.path, &tmp.path);
    let enum_mock = Arc::new(MockProcessEnumerator::complete(Vec::new()));
    let reader_mock = Arc::new(MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
    });
    let mut sup = CollectorSupervisor::new(engine.clone(), paths, enum_mock, reader_mock)
        .with_poll_interval(Duration::from_secs(60));

    // Authorize BOTH GrokBuild and Codex (cross-platform: neither lane requires Unix flock).
    let plan1 = sup
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild, BuiltinHostLane::Codex]),
            ..Default::default()
        })
        .await;
    let epoch1 = plan1.authorization_epoch;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(engine.monitoring_ready());

    // Seed valid tasks on BOTH GrokBuild and Codex and ASSERT both actually land in snapshot!
    let codex_tid = "77777777-7777-4777-8777-777777777778";
    let grok_out = engine
        .process_authorized_event(
            epoch1,
            &json!({
                "kind": "turn",
                "op": "begin",
                "via": "hook",
                "agent": "grok-build",
                "platform": "macos",
                "project_id": "proj-keep",
                "task_id": "grok-keep-1",
                "timestamp": format_iso_ms(start_ms),
                "workspace": { "project_name": "keep", "cwd": "/tmp/keep" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(grok_out.decision.ok, "grok-build seed failed: {:?}", grok_out.decision.error);

    let codex_out = engine
        .process_authorized_event(
            epoch1,
            &json!({
                "kind": "turn",
                "op": "begin",
                "via": "hook",
                "agent": "codex-desktop",
                "platform": "macos",
                "project_id": "proj-revoke",
                "task_id": codex_tid,
                "timestamp": format_iso_ms(start_ms),
                "workspace": { "project_name": "rev", "cwd": "/tmp/rev" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(codex_out.decision.ok, "codex seed failed: {:?}", codex_out.decision.error);

    let before_revoke = engine.snapshot();
    assert!(
        before_revoke
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == "grok-keep-1"),
        "GrokBuild task must be visible before revocation"
    );
    assert!(
        before_revoke
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == codex_tid),
        "Codex task MUST actually be visible before revocation (anti-false-green guard)"
    );

    // Revoke ONLY Codex -> reconcile_authorization MUST await Codex lane stop BEFORE returning!
    let plan2 = sup
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild]),
            ..Default::default()
        })
        .await;
    assert!(plan2.authorization_epoch > epoch1);
    assert_eq!(sup.active_lanes(), BTreeSet::from([BuiltinHostLane::GrokBuild]));

    // Verify Codex state purged, GrokBuild healthy state UNTOUCHED!
    let snap = engine.snapshot();
    assert!(
        snap.projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == "grok-keep-1"),
        "healthy GrokBuild lane task must remain untouched"
    );
    assert!(
        !snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.agent == "codex-desktop"),
        "revoked Codex tasks must be purged immediately"
    );
    assert!(
        engine.monitoring_ready(),
        "retaining GrokBuild must preserve its healthy heartbeat without flashing red"
    );

    // Late arrival with old `epoch1` MUST be rejected!
    let late = engine.process_authorized_internal_event(
        epoch1,
        coding_lights_core::internal_event::InternalEvent::TurnBegin(
            coding_lights_core::internal_event::InternalTurnBeginEvent {
                agent: "codex-desktop".to_owned(),
                platform: coding_lights_core::types::EventPlatform::Macos,
                project_id: "proj-revoke".to_owned(),
                task_id: "88888888-8888-4888-8888-888888888888".to_owned(),
                expected_generation: None,
                timestamp: Some(format_iso_ms(start_ms + 1_000)),
                workspace: coding_lights_core::internal_event::InternalWorkspace {
                    project_name: Some("rev".to_owned()),
                    cwd: "/tmp/rev".to_owned(),
                    authoritative: true,
                    sidebar_project_id: None,
                },
                surface: Some(coding_lights_core::types::ClientSurface::Desktop),
                snapshot_interaction: false,
            },
        ),
    );
    assert_eq!(late.unwrap_err(), coding_lights_engine::STALE_AUTHORIZATION_EPOCH_ERROR);

    // Stale `collector_run` (0 < current run) MUST ALSO be rejected even under current `epoch2`!
    let stale_run = engine.process_collector_event(
        plan2.authorization_epoch,
        &MonitorSource::HostPoll {
            lane: BuiltinHostLane::GrokBuild,
        },
        0,
        coding_lights_core::internal_event::InternalEvent::TurnBegin(
            coding_lights_core::internal_event::InternalTurnBeginEvent {
                agent: "grok-build".to_owned(),
                platform: coding_lights_core::types::EventPlatform::Macos,
                project_id: "proj-keep".to_owned(),
                task_id: "grok-stale-run".to_owned(),
                expected_generation: None,
                timestamp: Some(format_iso_ms(start_ms + 1_000)),
                workspace: coding_lights_core::internal_event::InternalWorkspace::named(
                    "keep", "/tmp/keep",
                ),
                surface: Some(coding_lights_core::types::ClientSurface::Desktop),
                snapshot_interaction: false,
            },
        ),
    );
    assert_eq!(stale_run.unwrap_err(), coding_lights_engine::STALE_COLLECTOR_RUN_ERROR);

    // Re-enable Codex -> clean recovery with bumped authorization_epoch!
    let plan3 = sup
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild, BuiltinHostLane::Codex]),
            ..Default::default()
        })
        .await;
    assert!(plan3.authorization_epoch > plan2.authorization_epoch);
    assert_eq!(
        sup.active_lanes(),
        BTreeSet::from([BuiltinHostLane::GrokBuild, BuiltinHostLane::Codex])
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(engine.monitoring_ready());

    sup.shutdown().await;
}


#[test]
fn four_startup_states_safe_without_panic_or_false_red() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-startup-14");
    let enum_mock = Arc::new(MockProcessEnumerator::complete(Vec::new()));
    let reader_mock = Arc::new(MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
    });

    // State 1: Pure custom connectors (zero built-in hosts) -> ready & green!
    let paths_ok = CollectorPaths::new(&tmp.path, &tmp.path);
    let sup1 = CollectorSupervisor::new(
        engine.clone(),
        paths_ok,
        enum_mock.clone(),
        reader_mock.clone(),
    );
    let auth_custom = AuthorizationSnapshot {
        enabled_lanes: BTreeSet::new(),
        custom_connectors: vec![CustomConnectorSpec {
            id: "opencode".to_owned(),
            display_name: "OpenCode".to_owned(),
        }],
        ..Default::default()
    };
    assert_eq!(sup1.detect_startup_mode(&auth_custom), StartupMode::PureCustomConnectors);
    engine.commit_authorization(auth_custom);
    assert!(engine.monitoring_ready());
    assert_eq!(engine.snapshot().global_color, SignalColor::Green);

    // State 2: Zero hosts -> safe & green!
    let auth_zero = AuthorizationSnapshot::default();
    assert_eq!(sup1.detect_startup_mode(&auth_zero), StartupMode::ZeroHosts);
    engine.commit_authorization(auth_zero);
    assert!(engine.monitoring_ready());
    assert_eq!(engine.snapshot().global_color, SignalColor::Green);

    // State 3: Corrupt/broken `runtime.json` -> fail-closed defaults, no panic!
    let broken_dir = tmp.path.join("broken-cfg");
    fs::create_dir_all(&broken_dir).unwrap();
    fs::write(broken_dir.join("runtime.json"), b"{not valid json!!!").unwrap();
    let cfg_obs = inspect_private_runtime_config(&broken_dir.join("runtime.json"));
    assert!(!cfg_obs.ok);
    assert!(!cfg_obs.config.antigravity_hook_access_enabled);
    assert!(!cfg_obs.config.claude_status_line_quota_access_enabled);
    let sup_broken = CollectorSupervisor::new(
        engine.clone(),
        CollectorPaths::new(&tmp.path, &broken_dir),
        enum_mock.clone(),
        reader_mock.clone(),
    );
    assert_eq!(
        sup_broken.detect_startup_mode(&AuthorizationSnapshot::default()),
        StartupMode::DegradedConfigFailClosed
    );

    // State 4: Missing / non-existent support dir -> safe startup without panic or false red!
    let missing_dir = tmp.path.join("never-created-support-dir");
    let missing_obs = inspect_private_runtime_config(&missing_dir.join("runtime.json"));
    assert!(missing_obs.ok);
    let sup_missing = CollectorSupervisor::new(
        engine.clone(),
        CollectorPaths::new(&tmp.path, &missing_dir),
        enum_mock,
        reader_mock,
    );
    assert_eq!(
        sup_missing.detect_startup_mode(&AuthorizationSnapshot::default()),
        StartupMode::ZeroHosts
    );
    assert!(!engine.snapshot().monitoring_incomplete);
}


#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn runtime_host_commits_expected_sources_before_binding_http_port() {
    use std::sync::Condvar;

    struct GatedEnumerator {
        gate: Arc<(Mutex<bool>, Condvar)>,
    }
    impl ProcessEnumerator for GatedEnumerator {
        fn enumerate_snapshot(&self, now_ms: i64) -> ProcessSnapshot {
            let (lock, cvar) = &*self.gate;
            let mut open = lock.lock().unwrap();
            while !*open {
                open = cvar.wait(open).unwrap();
            }
            ProcessSnapshot {
                collected_at_ms: now_ms,
                completed_at_ms: now_ms,
                coverage: ProcessSnapshotCoverage::Complete,
                rows: Vec::new(),
            }
        }
        fn observe_cwd(&self, _row: &ProcessRow) -> CwdObservation {
            CwdObservation::WindowsCwdUnavailable
        }
        fn is_pid_alive(&self, _pid: u32) -> bool {
            false
        }
    }

    let tmp = TempDir::new("host-start-order");
    let engine = EngineHandle::new_live();
    let paths = CollectorPaths::new(&tmp.path, &tmp.path);
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let slow_enum = Arc::new(GatedEnumerator { gate: gate.clone() });
    let reader_mock = Arc::new(MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
    });
    let sup = CollectorSupervisor::new(engine.clone(), paths, slow_enum, reader_mock)
        .with_poll_interval(Duration::from_secs(60));
    let token = "t".repeat(48);
    let auth = AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild]),
        ..Default::default()
    };
    // Verify BEFORE first sample completes: `start_with_options` commits authorization BEFORE binding HTTP!
    let host = RuntimeHost::start_with_options(
        engine.clone(),
        LoopbackServerConfig::new(0, &token).with_desktop_embedded(true),
        sup,
        auth,
        false,
    )
    .await
    .expect("start RuntimeHost");
    let port = host.server.port();
    assert!(host.engine.server_ready());
    // Query real loopback HTTP `/projects` WHILE the first sample is STILL blocked behind `gate`!
    let token_http = token.clone();
    let before_json: Value = tokio::task::spawn_blocking(move || {
        use std::io::{Read, Write};
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let req = format!(
            "GET /projects HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token_http}\r\nConnection: close\r\n\r\n"
        );
        s.write_all(req.as_bytes()).unwrap();
        let mut raw = String::new();
        s.read_to_string(&mut raw).unwrap();
        let body = raw.split("\r\n\r\n").nth(1).unwrap();
        serde_json::from_str(body).unwrap()
    })
    .await
    .unwrap();
    assert_eq!(
        before_json["monitoring_ready"], false,
        "HTTP /projects MUST NOT report monitoring_ready=true before the first collector sample completes"
    );
    assert!(
        host.engine
            .snapshot()
            .monitoring_issues
            .iter()
            .any(|i| matches!(i, MonitoringIssue::AwaitingSample { .. })),
        "expected source MUST be AwaitingSample while first sample is blocked"
    );

    // Release the first sample gate -> monitoring_ready flips to true!
    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while !host.engine.monitoring_ready() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(host.engine.monitoring_ready());
    host.shutdown().await;

    // If port binding fails (`AddrInUse`), ZERO collector polls may ever start!
    struct CountingEnumerator(Arc<AtomicUsize>);
    impl ProcessEnumerator for CountingEnumerator {
        fn enumerate_snapshot(&self, now_ms: i64) -> ProcessSnapshot {
            self.0.fetch_add(1, Ordering::SeqCst);
            ProcessSnapshot {
                collected_at_ms: now_ms,
                completed_at_ms: now_ms,
                coverage: ProcessSnapshotCoverage::Complete,
                rows: Vec::new(),
            }
        }
        fn observe_cwd(&self, _row: &ProcessRow) -> CwdObservation {
            CwdObservation::WindowsCwdUnavailable
        }
        fn is_pid_alive(&self, _pid: u32) -> bool {
            false
        }
    }
    let blocker = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let occupied_port = blocker.local_addr().unwrap().port();
    let enum_calls = Arc::new(AtomicUsize::new(0));
    let engine_occ = EngineHandle::new_live();
    let sup_occ = CollectorSupervisor::new(
        engine_occ.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path),
        Arc::new(CountingEnumerator(enum_calls.clone())),
        Arc::new(MockReaderClient {
            handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
        }),
    )
    .with_poll_interval(Duration::from_secs(60));
    let bind_err = RuntimeHost::start_with_options(
        engine_occ,
        LoopbackServerConfig::new(occupied_port, &token).with_desktop_embedded(true),
        sup_occ,
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild]),
            ..Default::default()
        },
        false,
    )
    .await
    .err()
    .expect("occupied port must fail RuntimeHost::start_with_options");
    assert_eq!(bind_err.kind(), std::io::ErrorKind::AddrInUse);
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(
        enum_calls.load(Ordering::SeqCst),
        0,
        "failed HTTP bind MUST spawn zero collectors (0 enumerator invocations)"
    );
    drop(blocker);
}

#[tokio::test]
async fn disk_revocation_title_only_isolation_file_nudge_and_inflight_db_cancel() {
    use coding_lights_collector::hosts::codex::CodexCollector;
    use coding_lights_collector::worker::{BoxFuture, DatabaseReaderClient};
    use coding_lights_core::internal_event::{
        InternalEvent, InternalTurnReplyBackfillEvent, InternalWorkspace,
    };
    use coding_lights_core::types::{ClientSurface, EventPlatform};
    use coding_lights_os_lite::reader_protocol::{ReaderRequest, ReaderResponse};

    let tmp = TempDir::new("supervisor-revocation-invariants");
    let start_ms = 1_780_600_000_000i64;
    let (engine, clock) = make_manual_engine(start_ms);

    // 1. File-watch `nudge_all_enabled_lanes` MUST NOT grant 75s OS-sleep wake grace to
    //    a stalled source!
    let sup_nudge = CollectorSupervisor::new(
        engine.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path),
        Arc::new(MockProcessEnumerator::complete(Vec::new())),
        Arc::new(MockReaderClient {
            handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
        }),
    )
    .with_poll_interval(Duration::from_secs(60));
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::GrokBuild]),
        ..Default::default()
    });
    let _ = engine.submit_sample(
        plan.authorization_epoch,
        coding_lights_core::health::SampleReport {
            source: MonitorSource::HostPoll {
                lane: BuiltinHostLane::GrokBuild,
            },
            run: 1,
            seq: 1,
            coverage: SampleCoverage::Complete,
            failure: None,
        },
        Some(5),
    );
    // Advance clock in normal non-sleep 30s steps past 180s stale threshold -> red CollectorStalled.
    for step_ms in [30_000, 60_000, 90_000, 120_000, 150_000, 185_000] {
        clock.store(start_ms + step_ms, Ordering::SeqCst);
        engine.tick();
    }
    assert_eq!(engine.snapshot().global_color, SignalColor::Red);
    sup_nudge.wake_handle().nudge_all_enabled_lanes();
    engine.tick();
    assert_eq!(
        engine.snapshot().global_color,
        SignalColor::Red,
        "file-watch nudge MUST NOT grant OS-sleep grace or clear CollectorStalled"
    );

    // 2. Codex direct on-disk `sessionAccessEnabled=false` with ZERO cached titles MUST
    //    retire DB-recovered sessions AND bump `revocation_epoch`!
    let cfg_path = tmp.path.join("runtime.json");
    write_private_file(
        &cfg_path,
        br#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":true,"conversationMetadataAccessEnabled":false}}"#,
    );
    let plan2 = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let codex_tid = "33333333-3333-4333-8333-333333333301";
    assert!(
        engine
            .process_collector_event(
                plan2.authorization_epoch,
                &MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Codex,
                },
                1,
                InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                    agent: "codex-desktop".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-codex-disk".to_owned(),
                    task_id: codex_tid.to_owned(),
                    completion_id: "f".repeat(64),
                    expected_generation: None,
                    timestamp: format_iso_ms(start_ms + 185_000),
                    workspace: InternalWorkspace::named("Disk Repo", "/tmp/disk-repo"),
                    surface: Some(ClientSurface::Desktop),
                }),
            )
            .unwrap()
            .decision
            .ok
    );
    let rev_before = engine.snapshot().version().revocation_epoch;
    write_private_file(
        &cfg_path,
        br#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":false,"conversationMetadataAccessEnabled":false}}"#,
    );
    // advancing-clock counterexample: advance clock so `SessionEnd` (desktop absent) empties
    // `store.sessions` BEFORE `sync_host_disk_consent` runs (`changed == false`) — the permission
    // `allowed -> revoked` edge MUST STILL bump `revocation_epoch` EXACTLY ONCE (and NOT bump
    // again on a second poll while still revoked)!
    clock.store(start_ms + 190_000, Ordering::SeqCst);
    let mut codex = CodexCollector::new(
        CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(cfg_path.clone()),
    );
    let (_tx, rx) = watch::channel(false);
    codex
        .poll_once(
            &engine,
            &MockProcessEnumerator::complete(Vec::new()),
            None,
            SampleMeta {
                auth_epoch: plan2.authorization_epoch,
                run: 1,
                seq: 2,
            },
            rx.clone(),
        )
        .await
        .unwrap();
    assert!(
        !engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == codex_tid),
        "direct disk revocation MUST retire Codex DB session"
    );
    let rev_after_first = engine.snapshot().version().revocation_epoch;
    assert_eq!(
        rev_after_first,
        rev_before + 1,
        "direct disk revocation with advancing clock (even when SessionEnd already emptied sessions) MUST bump revocation_epoch exactly once"
    );
    clock.store(start_ms + 195_000, Ordering::SeqCst);
    codex
        .poll_once(
            &engine,
            &MockProcessEnumerator::complete(Vec::new()),
            None,
            SampleMeta {
                auth_epoch: plan2.authorization_epoch,
                run: 1,
                seq: 3,
            },
            rx,
        )
        .await
        .unwrap();
    assert_eq!(
        engine.snapshot().version().revocation_epoch,
        rev_after_first,
        "subsequent polls while still revoked MUST NOT bump revocation_epoch again"
    );

    // 3. Revoking `data_access_revoked_lanes` on a retained lane with an in-flight
    //    `database-reader` call MUST cancel & await termination BEFORE `reconcile_authorization_report` returns!
    let (engine3, _clock3) = make_manual_engine(start_ms);
    let cfg3 = tmp.path.join("runtime3.json");
    write_private_file(
        &cfg3,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true,"conversationMetadataAccessEnabled":true}}"#,
    );
    let ag_db = tmp
        .path
        .join(".gemini/antigravity/conversation_summaries.db");
    std::fs::create_dir_all(ag_db.parent().unwrap()).unwrap();
    std::fs::write(&ag_db, b"stub").unwrap();
    let reader_entered = Arc::new(tokio::sync::Notify::new());
    let reader_cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let entered_clone = reader_entered.clone();
    let cancelled_clone = reader_cancelled.clone();

    struct CancellingReader {
        entered: Arc<tokio::sync::Notify>,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    }
    impl DatabaseReaderClient for CancellingReader {
        fn execute<'a>(
            &'a self,
            _scope: &'static str,
            request: ReaderRequest,
            _timeout: Duration,
            mut cancel: watch::Receiver<bool>,
        ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
            Box::pin(async move {
                match request {
                    ReaderRequest::AntigravityAttention(_) => {
                        self.entered.notify_one();
                        while !*cancel.borrow() {
                            if cancel.changed().await.is_err() {
                                break;
                            }
                        }
                        self.cancelled.store(true, Ordering::SeqCst);
                        Err(WorkerError::Cancelled)
                    }
                    _ => Err(WorkerError::ProtocolFailed),
                }
            })
        }
    }

    let mut sup3 = CollectorSupervisor::new(
        engine3.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(cfg3.clone()),
        Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
            pid: 51001,
            parent_pid: 1,
            started_at_ms: start_ms - 5_000,
            start_identity: "2026-06-01T10:00:00Z".to_owned(),
            birth_us: (1_780_599_995, 0),
            executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        }])),
        Arc::new(CancellingReader {
            entered: entered_clone,
            cancelled: cancelled_clone,
        }),
    )
    .with_poll_interval(Duration::from_secs(60));
    let _ = sup3
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            antigravity_attention_expected: true,
            ..Default::default()
        })
        .await;
    tokio::time::timeout(Duration::from_secs(2), reader_entered.notified())
        .await
        .expect("Antigravity DB reader should start");

    // Revoke ONLY Antigravity DB access (lane stays enabled!) -> MUST cancel & await reader!
    write_private_file(
        &cfg3,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"conversationMetadataAccessEnabled":false}}"#,
    );
    let report = sup3
        .reconcile_authorization_report(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            ..Default::default()
        })
        .await;
    assert!(report.unconfirmed_stops.is_empty());
    assert!(
        reader_cancelled.load(Ordering::SeqCst),
        "revoking data_access on retained lane MUST cancel and await in-flight DB reader before returning"
    );
    assert!(
        sup3.active_lanes().contains(&BuiltinHostLane::Antigravity),
        "retained Antigravity lane MUST remain active for process-only monitoring"
    );
    sup3.shutdown().await;

    // 4. Direct on-disk `runtime.json` revocation WITHOUT calling `reconcile_authorization`
    //    MUST cancel an in-flight `database-reader` and bump `revocation_epoch` via the unified
    //    file-watch runtime-config reconciliation path!
    let (engine4, _clock4) = make_manual_engine(start_ms);
    let cfg4 = tmp.path.join("runtime4.json");
    write_private_file(
        &cfg4,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true,"conversationMetadataAccessEnabled":true}}"#,
    );
    let reader_entered4 = Arc::new(tokio::sync::Notify::new());
    let reader_cancelled4 = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut sup4 = CollectorSupervisor::new(
        engine4.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(cfg4.clone()),
        Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
            pid: 51002,
            parent_pid: 1,
            started_at_ms: start_ms - 5_000,
            start_identity: "2026-06-01T10:00:00Z".to_owned(),
            birth_us: (1_780_599_995, 0),
            executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        }])),
        Arc::new(CancellingReader {
            entered: reader_entered4.clone(),
            cancelled: reader_cancelled4.clone(),
        }),
    )
    .with_poll_interval(Duration::from_secs(60));
    let _ = sup4
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            antigravity_attention_expected: true,
            ..Default::default()
        })
        .await;
    tokio::time::timeout(Duration::from_secs(2), reader_entered4.notified())
        .await
        .expect("Antigravity DB reader 4 should start");

    let rev_before4 = engine4.snapshot().version().revocation_epoch;
    // Direct disk edit ONLY (no `reconcile_authorization` call!):
    write_private_file(
        &cfg4,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"conversationMetadataAccessEnabled":false}}"#,
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if reader_cancelled4.load(Ordering::SeqCst)
            && engine4.snapshot().version().revocation_epoch > rev_before4
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        reader_cancelled4.load(Ordering::SeqCst),
        "direct disk runtime.json revocation MUST cancel in-flight database-reader automatically"
    );
    assert_eq!(
        engine4.snapshot().version().revocation_epoch,
        rev_before4 + 1,
        "direct disk runtime.json revocation MUST bump revocation_epoch exactly once"
    );
    // Re-enable -> re-revoke cycle via direct disk sync MUST bump revocation_epoch once more!
    write_private_file(
        &cfg4,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true,"conversationMetadataAccessEnabled":true}}"#,
    );
    assert!(sup4.sync_runtime_config_from_disk());
    assert_eq!(
        engine4.snapshot().version().revocation_epoch,
        rev_before4 + 1,
        "re-enabling consent MUST NOT bump revocation_epoch"
    );
    write_private_file(
        &cfg4,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"conversationMetadataAccessEnabled":false}}"#,
    );
    assert!(sup4.sync_runtime_config_from_disk());
    assert_eq!(
        engine4.snapshot().version().revocation_epoch,
        rev_before4 + 2,
        "second allowed -> revoked edge MUST bump revocation_epoch again"
    );
    sup4.shutdown().await;

    // 5. : Concurrent disk sync (epoch N+1) during `reconcile_authorization_report`
    //    (which committed epoch N before awaiting a stopping lane) MUST NOT regress surviving
    //    lanes back to stale epoch N!
    let (engine5, _clock5) = make_manual_engine(start_ms);
    let cfg5 = tmp.path.join("runtime5.json");
    write_private_file(
        &cfg5,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true,"conversationMetadataAccessEnabled":true},"codex":{"sessionAccessEnabled":true,"conversationMetadataAccessEnabled":true}}"#,
    );
    let entered5 = Arc::new(tokio::sync::Notify::new());
    let release5 = Arc::new(tokio::sync::Notify::new());
    struct SlowStopReader {
        entered: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }
    impl DatabaseReaderClient for SlowStopReader {
        fn execute<'a>(
            &'a self,
            _scope: &'static str,
            _req: ReaderRequest,
            _timeout: Duration,
            mut cancel: watch::Receiver<bool>,
        ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
            let entered = self.entered.clone();
            let release = self.release.clone();
            Box::pin(async move {
                entered.notify_one();
                while !*cancel.borrow() {
                    if cancel.changed().await.is_err() {
                        break;
                    }
                }
                release.notified().await;
                Err(WorkerError::Cancelled)
            })
        }
    }
    let mut sup5 = CollectorSupervisor::new(
        engine5.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(cfg5.clone()),
        Arc::new(MockProcessEnumerator::complete(vec![
            ProcessRow {
                pid: 51003,
                parent_pid: 1,
                started_at_ms: start_ms - 5_000,
                start_identity: "2026-06-01T10:00:00Z".to_owned(),
                birth_us: (1_780_599_995, 0),
                executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
                terminal_tty: String::new(),
                state: "S".to_owned(),
                cwd: None,
            },
        ])),
        Arc::new(SlowStopReader {
            entered: entered5.clone(),
            release: release5.clone(),
        }),
    )
    .with_poll_interval(Duration::from_millis(50));
    let _ = sup5
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity, BuiltinHostLane::Codex]),
            antigravity_attention_expected: true,
            ..Default::default()
        })
        .await;
    tokio::time::timeout(Duration::from_secs(2), entered5.notified())
        .await
        .expect("Antigravity reader should enter before reconcile");

    // Trigger reconcile that revokes Antigravity (will block on SlowStopReader join.await) while
    // disk consent for surviving Codex flips mid-await -> commits epoch N+1!
    let cfg5_bg = cfg5.clone();
    let engine5_bg = engine5.clone();
    let release5_bg = release5.clone();
    let initial_epoch5 = engine5.authorization_epoch();
    let bg_flip = tokio::spawn(async move {
        // Wait until reconcile commits epoch N (`initial_epoch5 + 1`).
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while engine5_bg.authorization_epoch() == initial_epoch5
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // Flip runtime.json on disk -> FSEvents/runtime_config_sync_task commits epoch N+1!
        write_private_file(
            &cfg5_bg,
            br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"conversationMetadataAccessEnabled":false},"codex":{"sessionAccessEnabled":false,"conversationMetadataAccessEnabled":false}}"#,
        );
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
        while engine5_bg.authorization_epoch() <= initial_epoch5 + 1
            && tokio::time::Instant::now() < deadline2
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        release5_bg.notify_one();
    });
    let report5 = sup5
        .reconcile_authorization_report(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        })
        .await;
    bg_flip.await.unwrap();
    // : Explicitly prove background disk sync ACTUALLY committed N+1 (`>= initial + 2`)
    // during `reconcile_authorization_report`'s await (never allow silent fallback to N)!
    assert!(
        engine5.authorization_epoch() >= initial_epoch5 + 2,
        "precondition: disk sync MUST have committed N+1 during reconcile await (initial={}, now={})",
        initial_epoch5,
        engine5.authorization_epoch()
    );
    assert_eq!(
        report5.plan.authorization_epoch,
        engine5.authorization_epoch(),
        ": reconcile MUST finish on the latest engine epoch N+1 (never regress to stale N)"
    );
    // Advance clock past stale threshold (185s) so any old heartbeat expires, then verify surviving
    // Codex lane submits a BRAND-NEW Complete sample accepted by Engine at epoch N+1!
    for step_ms in [30_000, 60_000, 90_000, 120_000, 150_000, 185_000] {
        _clock5.store(start_ms + step_ms, Ordering::SeqCst);
        engine5.tick();
    }
    let ok_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut codex_recovered_at_n1 = false;
    while tokio::time::Instant::now() < ok_deadline {
        if engine5.snapshot().monitoring_issues.is_empty()
            && engine5.snapshot().global_color == SignalColor::Green
        {
            codex_recovered_at_n1 = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        codex_recovered_at_n1,
        ": surviving Codex lane MUST submit a fresh Complete sample accepted at epoch N+1"
    );
    sup5.shutdown().await;

    // 6. : If disk sync already flipped `db_allowed_tx = false` while an
    //    in-flight `SlowStopReader` is still exiting, explicit `reconcile_authorization_report`
    //    MUST STILL await that reader's exit before returning!
    let (engine6, _clock6) = make_manual_engine(start_ms);
    let cfg6 = tmp.path.join("runtime6.json");
    write_private_file(
        &cfg6,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true,"conversationMetadataAccessEnabled":true}}"#,
    );
    let entered6 = Arc::new(tokio::sync::Notify::new());
    let release6 = Arc::new(tokio::sync::Notify::new());
    let exited6 = Arc::new(std::sync::atomic::AtomicBool::new(false));
    struct TrackedSlowStopReader {
        entered: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
        exited: Arc<std::sync::atomic::AtomicBool>,
    }
    impl DatabaseReaderClient for TrackedSlowStopReader {
        fn execute<'a>(
            &'a self,
            _scope: &'static str,
            _req: ReaderRequest,
            _timeout: Duration,
            mut cancel: watch::Receiver<bool>,
        ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
            let entered = self.entered.clone();
            let release = self.release.clone();
            let exited = self.exited.clone();
            Box::pin(async move {
                entered.notify_one();
                while !*cancel.borrow() {
                    if cancel.changed().await.is_err() {
                        break;
                    }
                }
                release.notified().await;
                exited.store(true, Ordering::SeqCst);
                Err(WorkerError::Cancelled)
            })
        }
    }
    let mut sup6 = CollectorSupervisor::new(
        engine6.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(cfg6.clone()),
        Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
            pid: 51004,
            parent_pid: 1,
            started_at_ms: start_ms - 5_000,
            start_identity: "2026-06-01T10:00:00Z".to_owned(),
            birth_us: (1_780_599_995, 0),
            executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
            terminal_tty: String::new(),
            state: "S".to_owned(),
            cwd: None,
        }])),
        Arc::new(TrackedSlowStopReader {
            entered: entered6.clone(),
            release: release6.clone(),
            exited: exited6.clone(),
        }),
    )
    .with_poll_interval(Duration::from_secs(60));
    let _ = sup6
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            antigravity_attention_expected: true,
            ..Default::default()
        })
        .await;
    tokio::time::timeout(Duration::from_secs(2), entered6.notified())
        .await
        .expect("Antigravity reader 6 should start");

    // Disk sync flips `db_allowed_tx = false` FIRST while `TrackedSlowStopReader` is still blocked on `release6`!
    write_private_file(
        &cfg6,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"conversationMetadataAccessEnabled":false}}"#,
    );
    assert!(sup6.sync_runtime_config_from_disk());
    assert!(!exited6.load(Ordering::SeqCst));

    // Release reader 80ms later; explicit `reconcile_authorization_with_disk_consent` MUST wait for
    // `exited6 == true` BEFORE returning!
    let release6_bg = release6.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        release6_bg.notify_one();
    });
    let _ = sup6
        .reconcile_authorization_with_disk_consent(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            ..Default::default()
        })
        .await;
    assert!(
        exited6.load(Ordering::SeqCst),
        ": explicit reconcile MUST still await exiting DB reader even after disk sync already set db_allowed_tx=false"
    );
    sup6.shutdown().await;

    // 7. : While `reconcile_authorization_report` is awaiting stopping
    //    lane A (Antigravity), background disk sync commits epoch N+1 revoking DB consent on
    //    retained lane B (Codex) whose DB reader is still in-flight! Reconcile's Step 1 loop MUST
    //    re-check `latest_plan` and ALSO await lane B's DB reader exit BEFORE returning!
    let (engine7, _clock7) = make_manual_engine(start_ms);
    let tmp7 = TempDir::new("cl-sup-reconcile-combo");
    let cfg7 = tmp7.path.join("runtime7.json");
    write_private_file(
        &cfg7,
        br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true,"conversationMetadataAccessEnabled":true},"codex":{"sessionAccessEnabled":true,"conversationMetadataAccessEnabled":true}}"#,
    );
    let codex_home7 = tmp7.path.join(".codex");
    fs::create_dir_all(&codex_home7).unwrap();
    let b64url = |bytes: &[u8]| -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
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
    let jwt7 = format!(
        "{}.{}.sig",
        b64url(br#"{"alg":"none"}"#),
        b64url(
            json!({
                "exp": (start_ms / 1000) + 7200,
                "https://api.openai.com/auth": {
                    "chatgpt_account_id": "acct-sup-combo",
                    "user_id": "user-sup-combo"
                }
            })
            .to_string()
            .as_bytes()
        )
    );
    write_private_file(
        &codex_home7.join("auth.json"),
        json!({
            "auth_mode": "chatgpt",
            "tokens": { "access_token": jwt7, "account_id": "acct-sup-combo" }
        })
        .to_string()
        .as_bytes(),
    );
    fs::write(codex_home7.join("state_5.sqlite"), b"stub").unwrap();
    let ag_db7 = tmp7
        .path
        .join(".gemini/antigravity/conversation_summaries.db");
    fs::create_dir_all(ag_db7.parent().unwrap()).unwrap();
    fs::write(&ag_db7, b"stub").unwrap();
    let ag_entered7 = Arc::new(tokio::sync::Notify::new());
    let ag_release7 = Arc::new(tokio::sync::Notify::new());
    let codex_entered7 = Arc::new(tokio::sync::Notify::new());
    let codex_release7 = Arc::new(tokio::sync::Notify::new());
    let codex_exited7 = Arc::new(std::sync::atomic::AtomicBool::new(false));
    struct DualLaneSlowStopReader {
        ag_entered: Arc<tokio::sync::Notify>,
        ag_release: Arc<tokio::sync::Notify>,
        codex_entered: Arc<tokio::sync::Notify>,
        codex_release: Arc<tokio::sync::Notify>,
        codex_exited: Arc<std::sync::atomic::AtomicBool>,
    }
    impl DatabaseReaderClient for DualLaneSlowStopReader {
        fn execute<'a>(
            &'a self,
            scope: &'static str,
            _req: ReaderRequest,
            _timeout: Duration,
            mut cancel: watch::Receiver<bool>,
        ) -> BoxFuture<'a, Result<ReaderResponse, WorkerError>> {
            let is_codex = scope.contains("codex");
            let entered = if is_codex {
                self.codex_entered.clone()
            } else {
                self.ag_entered.clone()
            };
            let release = if is_codex {
                self.codex_release.clone()
            } else {
                self.ag_release.clone()
            };
            let codex_exited = is_codex.then(|| self.codex_exited.clone());
            Box::pin(async move {
                entered.notify_one();
                while !*cancel.borrow() {
                    if cancel.changed().await.is_err() {
                        break;
                    }
                }
                release.notified().await;
                if let Some(flag) = codex_exited {
                    flag.store(true, Ordering::SeqCst);
                }
                Err(WorkerError::Cancelled)
            })
        }
    }
    let mut sup7 = CollectorSupervisor::new(
        engine7.clone(),
        CollectorPaths::new(&tmp7.path, &tmp7.path).with_runtime_config_path(cfg7.clone()),
        Arc::new(MockProcessEnumerator::complete(vec![
            ProcessRow {
                pid: 51005,
                parent_pid: 1,
                started_at_ms: start_ms - 5_000,
                start_identity: "2026-06-01T10:00:00Z".to_owned(),
                birth_us: (1_780_599_995, 0),
                executable: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
                terminal_tty: String::new(),
                state: "S".to_owned(),
                cwd: None,
            },
            ProcessRow {
                pid: 51006,
                parent_pid: 1,
                started_at_ms: start_ms - 5_000,
                start_identity: "2026-06-01T10:00:00Z".to_owned(),
                birth_us: (1_780_599_995, 0),
                executable: "/Applications/Codex.app/Contents/MacOS/Codex".to_owned(),
                terminal_tty: String::new(),
                state: "S".to_owned(),
                cwd: None,
            },
        ])),
        Arc::new(DualLaneSlowStopReader {
            ag_entered: ag_entered7.clone(),
            ag_release: ag_release7.clone(),
            codex_entered: codex_entered7.clone(),
            codex_release: codex_release7.clone(),
            codex_exited: codex_exited7.clone(),
        }),
    )
    .with_poll_interval(Duration::from_secs(60));
    let _ = sup7
        .reconcile_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity, BuiltinHostLane::Codex]),
            antigravity_attention_expected: true,
            ..Default::default()
        })
        .await;
    tokio::time::timeout(Duration::from_secs(2), ag_entered7.notified())
        .await
        .expect("Antigravity reader 7 should start");
    tokio::time::timeout(Duration::from_secs(2), codex_entered7.notified())
        .await
        .expect("Codex reader 7 should start");

    let cfg7_bg = cfg7.clone();
    let engine7_bg = engine7.clone();
    let ag_release7_bg = ag_release7.clone();
    let codex_release7_bg = codex_release7.clone();
    let codex_exited7_bg = codex_exited7.clone();
    let initial_epoch7 = engine7.authorization_epoch();
    let bg7 = tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while engine7_bg.authorization_epoch() == initial_epoch7
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // While reconcile is blocked awaiting Antigravity stop, disk sync revokes Codex DB!
        write_private_file(
            &cfg7_bg,
            br#"{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"conversationMetadataAccessEnabled":false},"codex":{"sessionAccessEnabled":false,"conversationMetadataAccessEnabled":false}}"#,
        );
        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
        while engine7_bg.authorization_epoch() <= initial_epoch7 + 1
            && tokio::time::Instant::now() < deadline2
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Anti-false-green preconditions BEFORE releasing Antigravity: N+1 MUST already be
        // committed AND Codex reader MUST still be blocked (not yet exited)!
        assert!(
            engine7_bg.authorization_epoch() >= initial_epoch7 + 2,
            "precondition: disk sync must commit N+1 before Antigravity is released"
        );
        assert!(
            !codex_exited7_bg.load(Ordering::SeqCst),
            "precondition: Codex reader must still be exiting when Antigravity finishes"
        );
        // Release Antigravity FIRST, then release Codex 80ms LATER!
        ag_release7_bg.notify_one();
        tokio::time::sleep(Duration::from_millis(80)).await;
        codex_release7_bg.notify_one();
    });
    let report7 = tokio::time::timeout(
        Duration::from_secs(5),
        sup7.reconcile_authorization_report(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        }),
    )
    .await
    .expect("Case 7 reconcile must complete within bounded timeout");
    // CRITICAL anti-false-green guard: sample `codex_exited7` IMMEDIATELY upon return from
    // `reconcile_authorization_report`, BEFORE awaiting `bg7`!
    let codex_exited_at_return = codex_exited7.load(Ordering::SeqCst);
    bg7.await.unwrap();
    assert!(
        engine7.authorization_epoch() >= initial_epoch7 + 2,
        "precondition: disk sync must have committed N+1 during reconcile await"
    );
    assert!(report7.unconfirmed_stops.is_empty());
    assert!(
        codex_exited_at_return,
        ": reconcile Step 1 loop MUST have awaited concurrently-revoked retained Codex DB reader BEFORE returning!"
    );
    sup7.shutdown().await;
}
