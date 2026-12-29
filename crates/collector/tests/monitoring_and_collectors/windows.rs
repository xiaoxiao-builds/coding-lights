use crate::common::{make_manual_engine, MockProcessEnumerator, MockReaderClient, TempDir};
use coding_lights_collector::codex_quota::CodexQuotaFetchError;
use coding_lights_collector::hosts::windows::WindowsCollector;
use coding_lights_collector::hosts::{CollectorPaths, SampleMeta};
use coding_lights_collector::supervisor::CollectorSupervisor;
use coding_lights_collector::worker::WorkerError;
use coding_lights_core::health::SampleCoverage;
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::SignalColor;
use coding_lights_engine::AuthorizationSnapshot;
use coding_lights_os_lite::process::ProcessRow;
use serde_json::{json, Value};
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use std::time::Duration;

#[tokio::test]
async fn windows_startup_order_no_fabricated_project_and_partial_no_retire() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-win-16");

    // 1. Supervisor-wired Windows external collector:
    //    `commit_authorization` preserves `"windows"` external source, and
    //    `CollectorSupervisor::set_windows_collector_enabled(true)` drives live Complete polling!
    let win_enum = Arc::new(MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 3100,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "2026-06-01T10:00:00.000Z".to_owned(),
        birth_us: (1_780_307_995, 0),
        executable: r"C:\Users\example\AppData\Local\Programs\claude\claude.exe".to_owned(),
        terminal_tty: String::new(),
        state: String::new(),
        cwd: None,
    }]));
    let reader_mock = Arc::new(MockReaderClient {
        handler: Arc::new(|_| Err(WorkerError::ProtocolFailed)),
    });
    let mut sup = CollectorSupervisor::new(
        engine.clone(),
        CollectorPaths::new(&tmp.path, &tmp.path),
        win_enum.clone(),
        reader_mock,
    )
    .with_poll_interval(Duration::from_secs(60));

    engine.set_server_ready(true);
    engine.set_external_collector_expected("windows", true);
    // Reconcile built-in authorization AFTER registering `"windows"` -> MUST preserve `"windows"`!
    sup.reconcile_authorization(AuthorizationSnapshot::default()).await;
    assert!(engine.server_ready(), "HTTP server must report server_ready=true");
    assert!(
        !engine.monitoring_ready(),
        "monitoring_ready MUST remain false until Windows collector delivers first Complete sample"
    );
    assert_eq!(engine.effective_external_color(), None);

    // Enable live supervisor Windows collector lane -> first Complete sample flips monitoring_ready!
    sup.set_windows_collector_enabled(true).await;
    assert!(sup.has_windows_lane());
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        engine.monitoring_ready(),
        "supervisor Windows lane must make monitoring_ready true on first Complete sample"
    );
    assert_eq!(engine.effective_external_color(), Some(SignalColor::Green));
    assert!(
        engine.snapshot().projects.is_empty(),
        "WindowsCwdUnavailable MUST NEVER fabricate a workspace project in CoreStore"
    );
    sup.set_windows_collector_enabled(false).await;
    assert!(!sup.has_windows_lane());
    sup.shutdown().await;

    // 2. Direct WindowsCollector poll verification for `fabricated_project_count == 0` and
    //    `Partial` non-retirement!
    engine.set_external_collector_expected("windows", true);
    let auth_epoch = engine.authorization_epoch();
    let collector = WindowsCollector::new(None);
    let out1 = collector
        .poll_once(
            &engine,
            win_enum.as_ref(),
            SampleMeta {
                auth_epoch,
                run: 99,
                seq: 1,
            },
        )
        .expect("windows poll 1");
    assert_eq!(out1.coverage, SampleCoverage::Complete);
    assert_eq!(out1.matched_process_count, 1);
    assert_eq!(out1.cwd_unavailable_count, 1);
    assert_eq!(
        out1.fabricated_project_count, 0,
        "Windows collector MUST NEVER fabricate a workspace project when CWD is unavailable"
    );
    assert!(engine.monitoring_ready());
    assert_eq!(engine.snapshot().global_color, SignalColor::Green);

    // Seed a real tracked Windows session (e.g. from a Windows hook) and verify Partial snapshot
    // FORBIDS retiring it!
    let win_task_id = "claude-win-hook-keep-1";
    let seed_win = engine
        .process_authorized_event(
            auth_epoch,
            &json!({
                "kind": "turn",
                "op": "begin",
                "via": "hook",
                "agent": "claude-code",
                "platform": "windows",
                "project_id": "win-proj-1",
                "task_id": win_task_id,
                "timestamp": format_iso_ms(start_ms),
                "workspace": { "project_name": "win-repo", "cwd": r"C:\repo" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(seed_win.decision.ok, "seed win event failed: {:?}", seed_win.decision.error);
    assert!(
        engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == win_task_id),
        "expected seeded Windows task before partial poll"
    );

    let win_partial = MockProcessEnumerator::partial(Vec::new());
    let out2 = collector
        .poll_once(
            &engine,
            &win_partial,
            SampleMeta {
                auth_epoch,
                run: 99,
                seq: 2,
            },
        )
        .expect("windows poll 2");
    assert_eq!(out2.coverage, SampleCoverage::Partial);
    assert!(engine.snapshot().monitoring_incomplete);
    assert!(
        engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == win_task_id),
        "Partial Windows snapshot MUST NOT retire tracked Windows tasks"
    );

    // Extra compile-time sanity check that CodexQuotaFetchError variants exist for error taxonomy
    let _ = (
        CodexQuotaFetchError::Network,
        CodexQuotaFetchError::Status(429),
        CodexQuotaFetchError::ResponseTooLarge,
        CodexQuotaFetchError::InvalidJson,
    );
    let _ = Value::Null;
    let _ = AtomicUsize::new(0);
}
