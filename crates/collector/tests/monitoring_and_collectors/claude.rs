use crate::common::{
    make_engine, make_manual_engine, write_private_file, write_private_json,
    MockProcessEnumerator, MockReaderClient, TempDir,
};
use coding_lights_collector::hosts::antigravity::AntigravityCollector;
use coding_lights_collector::hosts::claude::ClaudeCollector;
use coding_lights_collector::hosts::codex::CodexCollector;
use coding_lights_collector::hosts::{CollectorPaths, SampleMeta};
use coding_lights_core::health::SampleCoverage;
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::SignalColor;
use coding_lights_engine::AuthorizationSnapshot;
#[cfg(unix)]
use coding_lights_os_lite::private_files::ExclusiveDirectoryLock;
use coding_lights_os_lite::process::{CwdObservation, ProcessRow};
use serde_json::json;
use std::collections::BTreeSet;
use std::fs;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

#[tokio::test]
async fn claude_flock_contention_and_antigravity_unrunning_no_false_red() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-lock-ag");
    let support = tmp.path.join("support");
    fs::create_dir_all(&support).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&support, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let paths = CollectorPaths::new(&tmp.path, &support);

    #[cfg(unix)]
    let enabled_lanes = BTreeSet::from([BuiltinHostLane::Claude, BuiltinHostLane::Antigravity]);
    #[cfg(not(unix))]
    let enabled_lanes = BTreeSet::from([BuiltinHostLane::Antigravity]);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes,
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;
    let empty_enum = MockProcessEnumerator::complete(Vec::new());

    // 1. Hold external exclusive flock on support dir -> Claude collector backs off exponentially!
    #[cfg(unix)]
    {
        let external_lock = ExclusiveDirectoryLock::try_acquire(&support).expect("external flock");
        let mut claude = ClaudeCollector::new(paths.clone());
        let contended_1 = claude
            .poll_once(
                &engine,
                &empty_enum,
                SampleMeta {
                    auth_epoch: epoch,
                    run: 1,
                    seq: 1,
                },
            )
            .expect("contended poll 1");
        assert!(contended_1.lock_contended);
        assert_eq!(claude.lock_backoff_attempts, 1);
        assert_eq!(claude.backoff_delay(), Duration::from_millis(500));
        assert_eq!(contended_1.coverage, SampleCoverage::Failed);
        assert!(engine.snapshot().monitoring_incomplete);

        // Consecutive contention escalates backoff (500ms -> 1000ms).
        let contended_2 = claude
            .poll_once(
                &engine,
                &empty_enum,
                SampleMeta {
                    auth_epoch: epoch,
                    run: 1,
                    seq: 2,
                },
            )
            .expect("contended poll 2");
        assert!(contended_2.lock_contended);
        assert_eq!(claude.lock_backoff_attempts, 2);
        assert_eq!(claude.backoff_delay(), Duration::from_millis(1_000));

        // Release external flock -> next Claude poll acquires lock and resets backoff!
        drop(external_lock);
        let recovered = claude
            .poll_once(
                &engine,
                &empty_enum,
                SampleMeta {
                    auth_epoch: epoch,
                    run: 1,
                    seq: 3,
                },
            )
            .expect("recovered poll");
        assert!(!recovered.lock_contended);
        assert_eq!(claude.lock_backoff_attempts, 0);
        assert_eq!(claude.backoff_delay(), Duration::ZERO);
        assert_eq!(recovered.coverage, SampleCoverage::Complete);
    }

    // 2. Antigravity authorized (`hookAccessEnabled: true`), NOT running, NO DB on disk,
    //    NO tracked tasks -> does NOT permanently red-light!
    write_private_file(
        &support.join("runtime.json"),
        &serde_json::to_vec(&json!({
            "schemaVersion": 1,
            "antigravity": { "hookAccessEnabled": true }
        }))
        .unwrap(),
    );
    let mut ag = AntigravityCollector::new(paths);
    let reader_must_not_fail_us = MockReaderClient {
        handler: Arc::new(|_| panic!("reader must not be invoked when Antigravity is unrunning & DB absent")),
    };
    let (_tx, rx) = watch::channel(false);
    let ag_out = ag
        .poll_once(
            &engine,
            &empty_enum,
            &reader_must_not_fail_us,
            SampleMeta {
                auth_epoch: epoch,
                run: 2,
                seq: 1,
            },
            rx,
        )
        .await
        .expect("ag poll");
    assert!(!ag_out.app_open);
    assert!(!ag_out.attention_expected);
    assert_eq!(ag_out.host_coverage, SampleCoverage::Complete);
    assert!(
        !engine.snapshot().monitoring_incomplete,
        "Unrunning Antigravity with hookAccessEnabled=true, absent DB and no tracked tasks MUST NOT red-light"
    );
    assert_eq!(engine.snapshot().global_color, SignalColor::Green);
}


#[tokio::test]
async fn pid_reuse_partial_truncation_and_live_cwd_failure() {
    let start_ms = 1_780_308_000_000;
    let (engine, _) = make_manual_engine(start_ms);
    let tmp = TempDir::new("cl-proc-11");
    let support = tmp.path.join("support");
    fs::create_dir_all(&support).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&support, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let paths = CollectorPaths::new(&tmp.path, &support);

    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
        ..Default::default()
    });
    let epoch = plan.authorization_epoch;

    // Seed an active Codex CLI session with valid canonical UUID task_id and bounded timestamp!
    let codex_tid = "77777777-7777-4777-8777-777777777777";
    let seed_out = engine
        .process_authorized_event(
            epoch,
            &json!({
                "kind": "turn",
                "op": "begin",
                "via": "hook",
                "agent": "codex-desktop",
                "platform": "macos",
                "project_id": "proj-p11",
                "task_id": codex_tid,
                "timestamp": coding_lights_core::time_util::format_iso_ms(start_ms),
                "workspace": { "project_name": "p11", "cwd": "/tmp/p11" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    assert!(seed_out.decision.ok, "seed codex event failed: {:?}", seed_out.decision.error);

    // 1. Enumeration truncation (`Partial`) MUST NOT retire existing sessions AND turns Red!
    let partial_enum = MockProcessEnumerator::partial(Vec::new());
    let mut codex = CodexCollector::new(paths.clone());
    let (_tx, rx) = watch::channel(false);
    let out_partial = codex
        .poll_once(
            &engine,
            &partial_enum,
            None,
            SampleMeta {
                auth_epoch: epoch,
                run: 1,
                seq: 1,
            },
            rx,
        )
        .await
        .unwrap();
    assert_eq!(out_partial.coverage, SampleCoverage::Partial);
    assert!(engine.snapshot().monitoring_incomplete);
    assert!(
        engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == codex_tid),
        "Partial process snapshot MUST NOT retire existing sessions"
    );

    // 2. Live process whose CWD read fails (`CoreReadFailed`) -> immediate Failed / Red!
    let cwd_fail_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 7777,
        parent_pid: 1,
        started_at_ms: start_ms - 1_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_307_999, 0),
        executable: "/usr/local/bin/codex".to_owned(),
        terminal_tty: "ttys005".to_owned(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    cwd_fail_enum.set_cwd(7777, CwdObservation::CoreReadFailed);
    let (_tx2, rx2) = watch::channel(false);
    let out_cwd_fail = codex
        .poll_once(
            &engine,
            &cwd_fail_enum,
            None,
            SampleMeta {
                auth_epoch: epoch,
                run: 1,
                seq: 2,
            },
            rx2,
        )
        .await
        .unwrap();
    assert_eq!(out_cwd_fail.coverage, SampleCoverage::Failed);
    assert_eq!(engine.snapshot().global_color, SignalColor::Red);

    // 3. `PidReused` is NOT treated as a core read failure (skipped cleanly).
    let reused_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 7778,
        parent_pid: 1,
        started_at_ms: start_ms - 1_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_307_999, 0),
        executable: "/usr/local/bin/codex".to_owned(),
        terminal_tty: "ttys006".to_owned(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    reused_enum.set_cwd(7778, CwdObservation::PidReused);
    let (_tx3, rx3) = watch::channel(false);
    let out_reused = codex
        .poll_once(
            &engine,
            &reused_enum,
            None,
            SampleMeta {
                auth_epoch: epoch,
                run: 1,
                seq: 3,
            },
            rx3,
        )
        .await
        .unwrap();
    assert_eq!(out_reused.coverage, SampleCoverage::Complete);
}


#[cfg(unix)]
#[test]
fn claude_desktop_metadata_delivers_focus_verified_read_receipt_and_title() {
    let tmp = TempDir::new("claude-meta");
    let start_ms = 1_780_500_000_000i64;
    let (engine, clock) = make_engine(start_ms);
    let mut lanes = BTreeSet::new();
    lanes.insert(BuiltinHostLane::Claude);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: lanes,
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    write_private_json(
        &tmp.path.join("runtime.json"),
        &json!({
            "schemaVersion": 1,
            "claude": { "conversationMetadataAccessEnabled": true }
        }),
    );

    let hsid = "local_00000010-0000-4000-8000-000000000010";
    engine
        .process_authorized_event(
            auth_epoch,
            &json!({
                "kind": "turn",
                "op": "reply",
                "via": "hook",
                "agent": "claude-code",
                "platform": "macos",
                "project_id": "proj-claude-desk",
                "task_id": "claude-desk-1",
                "timestamp": format_iso_ms(start_ms),
                "workspace": { "project_name": "DeskRepo", "cwd": "/tmp/desk" },
                "session": { "surface": "desktop", "host_session_id": hsid }
            }),
        )
        .unwrap();
    assert_eq!(engine.snapshot().global_color, SignalColor::Yellow);

    let scope_dir = tmp
        .path
        .join("Library")
        .join("Application Support")
        .join("Claude")
        .join("claude-code-sessions")
        .join("scope_abcdefghijklmnop123456");
    std::fs::create_dir_all(&scope_dir).unwrap();
    let session_file = scope_dir.join(format!("{hsid}.json"));

    let proc_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 8801,
        parent_pid: 1,
        started_at_ms: start_ms - 5_000,
        start_identity: "Mon Jun  1 10:00:00 2026".to_owned(),
        birth_us: (1_780_499_995, 0),
        executable: "/Applications/Claude.app/Contents/MacOS/Claude".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let mut collector = ClaudeCollector::new(CollectorPaths::new(&tmp.path, &tmp.path));
    let mut seq = 0u64;

    // regression counterexamples BEFORE any confirmed baseline:
    // - 1ms earlier than reply without `lastTurnEdgeAt` -> MUST stay yellow!
    // - 300ms earlier than reply with `lastTurnEdgeAt` -> MUST stay yellow!
    // - `lastFocusedAt < lastTurnEdgeAt` -> MUST stay yellow!
    // - Future timestamp (> now + 5s) -> MUST stay yellow!
    for bad_case in [
        json!({ "sessionId": hsid, "title": "Claude Desktop Title", "lastFocusedAt": start_ms - 1 }),
        json!({ "sessionId": hsid, "title": "Claude Desktop Title", "lastFocusedAt": start_ms - 300, "lastTurnEdgeAt": start_ms - 300 }),
        json!({ "sessionId": hsid, "title": "Claude Desktop Title", "lastFocusedAt": start_ms, "lastTurnEdgeAt": start_ms + 1 }),
        json!({ "sessionId": hsid, "title": "Claude Desktop Title", "lastFocusedAt": start_ms + 60_000, "lastTurnEdgeAt": start_ms + 60_000 }),
    ] {
        seq += 1;
        std::fs::write(&session_file, serde_json::to_vec(&bad_case).unwrap()).unwrap();
        let out = collector
            .poll_once(&engine, &proc_enum, SampleMeta { auth_epoch, run: 1, seq })
            .unwrap();
        assert!(!out.enhancer_failed);
        assert_eq!(
            engine.snapshot().global_color,
            SignalColor::Yellow,
            "invalid/pre-baseline Claude focus MUST NOT clear yellow: {bad_case}"
        );
    }

    // Valid post-reply focus confirms Turn 1 and records baseline.
    seq += 1;
    std::fs::write(
        &session_file,
        serde_json::to_vec(&json!({
            "sessionId": hsid,
            "title": "Claude Desktop Title",
            "lastTurnEdgeAt": start_ms + 50,
            "lastFocusedAt": start_ms + 100
        }))
        .unwrap(),
    )
    .unwrap();
    let out = collector
        .poll_once(&engine, &proc_enum, SampleMeta { auth_epoch, run: 1, seq })
        .unwrap();
    assert!(!out.enhancer_failed);
    assert_eq!(
        engine.snapshot().global_color,
        SignalColor::Green,
        "Claude Desktop focus-verified read receipt must confirm unread reply"
    );
    let task = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == "claude-desk-1")
        .cloned()
        .unwrap();
    assert_eq!(
        task.current_status, "confirmed",
        "focus-verified read receipt must transition reply to confirmed (not retired)"
    );
    assert_eq!(
        task.conversation.as_ref().and_then(|c| c.title.as_deref()),
        Some("Claude Desktop Title")
    );

    // Quick Turn 2 (300ms later): reusing Turn 1's already-confirmed marker MUST NOT dismiss Turn 2!
    let turn2_ms = start_ms + 300;
    clock.store(turn2_ms, Ordering::SeqCst);
    engine
        .process_authorized_event(
            auth_epoch,
            &json!({
                "kind": "turn",
                "op": "reply",
                "via": "hook",
                "agent": "claude-code",
                "platform": "macos",
                "project_id": "proj-claude-desk",
                "task_id": "claude-desk-1",
                "timestamp": format_iso_ms(turn2_ms),
                "workspace": { "project_name": "DeskRepo", "cwd": "/tmp/desk" },
                "session": { "surface": "desktop", "host_session_id": hsid }
            }),
        )
        .unwrap();
    assert_eq!(engine.snapshot().global_color, SignalColor::Yellow);
    seq += 1;
    collector
        .poll_once(&engine, &proc_enum, SampleMeta { auth_epoch, run: 1, seq })
        .unwrap();
    assert_eq!(
        engine.snapshot().global_color,
        SignalColor::Yellow,
        "Turn 1's already-confirmed focus marker MUST NOT dismiss Turn 2"
    );

    // Once Turn 2 advances `lastTurnEdgeAt` past Turn 1's baseline (even within 500ms lag), it confirms!
    seq += 1;
    std::fs::write(
        &session_file,
        serde_json::to_vec(&json!({
            "sessionId": hsid,
            "title": "Claude Desktop Title",
            "lastTurnEdgeAt": turn2_ms - 100,
            "lastFocusedAt": turn2_ms - 50
        }))
        .unwrap(),
    )
    .unwrap();
    collector
        .poll_once(&engine, &proc_enum, SampleMeta { auth_epoch, run: 1, seq })
        .unwrap();
    assert_eq!(
        engine.snapshot().global_color,
        SignalColor::Green,
        "advanced post-baseline turn edge within 500ms hook lag should confirm Turn 2"
    );
    collector.release_lock();
}

#[cfg(unix)]
#[test]
fn claude_collector_recovers_titles_beyond_eight_sessions_via_change_skipping_round_robin() {
    let tmp = TempDir::new("claude-title-round-robin");
    let start_ms = 1_780_510_000_000i64;
    let (engine, _clock) = make_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;
    let cfg_path = tmp.path.join("runtime.json");
    write_private_file(
        &cfg_path,
        br#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}"#,
    );

    let session_dir = tmp
        .path
        .join("Library/Application Support/Claude/claude-code-sessions/scope_abcdefghijklmnop123456");
    std::fs::create_dir_all(&session_dir).unwrap();

    // Seed 36 Claude Desktop sessions (> 32 per-poll file-read cap!) so sessions #33..#36 sit
    // beyond the single-poll read window and verify zero starvation even when #00..#07 keep mutating.
    for i in 0..36usize {
        let hsid = format!("local_00000000-0000-4000-8000-{i:012}");
        let tid = format!("claude-rr-{i:02}");
        let out = engine
            .process_authorized_event(
                auth_epoch,
                &json!({
                    "kind": "turn",
                    "op": "begin",
                    "via": "hook",
                    "agent": "claude-code",
                    "platform": "macos",
                    "project_id": "proj-claude-rr",
                    "task_id": tid,
                    "timestamp": format_iso_ms(start_ms - 5_000 + (i as i64) * 10),
                    "workspace": { "project_name": "RRRepo", "cwd": "/tmp/rr" },
                    "session": { "surface": "desktop", "host_session_id": hsid }
                }),
            )
            .unwrap();
        assert!(out.decision.ok);
        std::fs::write(
            session_dir.join(format!("{hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": hsid,
                "title": format!("Title {i:02}")
            }))
            .unwrap(),
        )
        .unwrap();
    }

    let proc_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 41001,
        parent_pid: 1,
        started_at_ms: start_ms - 10_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_509_990, 0),
        executable: "/Applications/Claude.app/Contents/MacOS/Claude".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let paths = CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(cfg_path);
    let mut collector = ClaudeCollector::new(paths);

    // Poll 1: delivers 8 titles within per-poll cap.
    collector
        .poll_once(&engine, &proc_enum, SampleMeta { auth_epoch, run: 1, seq: 1 })
        .unwrap();
    let count_titled = || {
        engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .filter(|t| t.conversation.as_ref().and_then(|c| c.title.as_deref()).is_some())
            .count()
    };
    assert_eq!(count_titled(), 8, "poll 1 should deliver 8 titles within per-poll cap");

    // Mutate titles of sessions #00..#07 before subsequent polls: rotation MUST still advance
    // through sessions #08..#35 (including #32..#35 past the 32-file cap!).
    for seq in 2u64..=5 {
        for i in 0..8usize {
            let hsid = format!("local_00000000-0000-4000-8000-{i:012}");
            std::fs::write(
                session_dir.join(format!("{hsid}.json")),
                serde_json::to_vec(&json!({
                    "sessionId": hsid,
                    "title": format!("Mutated {i:02} r{seq}")
                }))
                .unwrap(),
            )
            .unwrap();
        }
        collector
            .poll_once(&engine, &proc_enum, SampleMeta { auth_epoch, run: 1, seq })
            .unwrap();
    }
    assert_eq!(
        count_titled(),
        36,
        "all 36 sessions (including #33..#36 past the 32 cap) MUST recover titles even when #00..#07 keep mutating"
    );
    collector.release_lock();
}

#[cfg(unix)]
#[test]
fn claude_p1_04_mutating_pending_sessions_cannot_starve_other_sessions_and_p2_02_parent_reads_respect_file_cap() {
    let tmp = TempDir::new("claude-title-parent-fair");
    let start_ms = 1_780_520_000_000i64;
    let (engine, _clock) = make_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;
    let cfg_path = tmp.path.join("runtime.json");
    write_private_file(
        &cfg_path,
        br#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}"#,
    );
    let session_dir = tmp
        .path
        .join("Library/Application Support/Claude/claude-code-sessions/scope_abcdefghijklmnop987654");
    std::fs::create_dir_all(&session_dir).unwrap();

    // Seed 10 pending unread sessions (each will mutate its title on EVERY poll!) + 12 running
    // ("other") sessions.
    for i in 0..10usize {
        let hsid = format!("local_10000000-0000-4000-8000-{i:012}");
        let tid = format!("claude-pend-{i:02}");
        for op in ["begin", "reply"] {
            let out = engine
                .process_authorized_event(
                    auth_epoch,
                    &json!({
                        "kind": "turn",
                        "op": op,
                        "via": "hook",
                        "agent": "claude-code",
                        "platform": "macos",
                        "project_id": "proj-fair",
                        "task_id": tid,
                        "timestamp": format_iso_ms(start_ms - 5_000 + (i as i64) * 10 + if op == "reply" { 5 } else { 0 }),
                        "workspace": { "project_name": "FairRepo", "cwd": "/tmp/fair" },
                        "session": { "surface": "desktop", "host_session_id": hsid }
                    }),
                )
                .unwrap();
            assert!(out.decision.ok);
        }
        std::fs::write(
            session_dir.join(format!("{hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": hsid,
                "title": format!("Pending {i:02} r1")
            }))
            .unwrap(),
        )
        .unwrap();
    }
    for i in 0..12usize {
        let hsid = format!("local_20000000-0000-4000-8000-{i:012}");
        let tid = format!("claude-other-{i:02}");
        let out = engine
            .process_authorized_event(
                auth_epoch,
                &json!({
                    "kind": "turn",
                    "op": "begin",
                    "via": "hook",
                    "agent": "claude-code",
                    "platform": "macos",
                    "project_id": "proj-fair",
                    "task_id": tid,
                    "timestamp": format_iso_ms(start_ms - 4_000 + (i as i64) * 10),
                    "workspace": { "project_name": "FairRepo", "cwd": "/tmp/fair" },
                    "session": { "surface": "desktop", "host_session_id": hsid }
                }),
            )
            .unwrap();
        assert!(out.decision.ok);
        std::fs::write(
            session_dir.join(format!("{hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": hsid,
                "title": format!("Other {i:02}")
            }))
            .unwrap(),
        )
        .unwrap();
    }

    let proc_enum = MockProcessEnumerator::complete(vec![ProcessRow {
        pid: 41002,
        parent_pid: 1,
        started_at_ms: start_ms - 10_000,
        start_identity: "2026-06-01T10:00:00Z".to_owned(),
        birth_us: (1_780_519_990, 0),
        executable: "/Applications/Claude.app/Contents/MacOS/Claude".to_owned(),
        terminal_tty: String::new(),
        state: "S".to_owned(),
        cwd: None,
    }]);
    let paths = CollectorPaths::new(&tmp.path, &tmp.path).with_runtime_config_path(cfg_path.clone());
    let mut collector = ClaudeCollector::new(paths);

    // Run 3 polls while mutating ALL 10 pending titles before every poll:
    // Fair split (4 pending + 4 other per poll) MUST deliver ALL 12 `other` titles in 3 polls!
    for seq in 1u64..=3 {
        if seq > 1 {
            for i in 0..10usize {
                let hsid = format!("local_10000000-0000-4000-8000-{i:012}");
                std::fs::write(
                    session_dir.join(format!("{hsid}.json")),
                    serde_json::to_vec(&json!({
                        "sessionId": hsid,
                        "title": format!("Pending {i:02} r{seq}")
                    }))
                    .unwrap(),
                )
                .unwrap();
            }
        }
        collector
            .poll_once(&engine, &proc_enum, SampleMeta { auth_epoch, run: 1, seq })
            .unwrap();
    }
    let other_titled = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .filter(|t| {
            t.task_id.starts_with("claude-other-")
                && t.conversation.as_ref().and_then(|c| c.title.as_deref()).is_some()
        })
        .count();
    assert_eq!(
        other_titled, 12,
        "10 continuously mutating pending sessions MUST NOT starve any of the 12 other sessions"
    );
    collector.release_lock();

    // Verify 20 live sessions each referencing a DISTINCT external parent (40 files total
    // on disk) converge cleanly across polls WITHOUT erasing previously resolved parents when a
    // session rotates past the single-poll 32-file cap (exact single-poll 32-file cap is verified
    // by `hosts::claude::tests::p2_02_...`).
    let tmp2 = TempDir::new("claude-parent-budget");
    let (engine2, _clock2) = make_engine(start_ms);
    let plan2 = engine2.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let auth2 = plan2.authorization_epoch;
    let cfg2 = tmp2.path.join("runtime.json");
    write_private_file(
        &cfg2,
        br#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}"#,
    );
    let dir2 = tmp2
        .path
        .join("Library/Application Support/Claude/claude-code-sessions/scope_abcdefghijklmnop555555");
    std::fs::create_dir_all(&dir2).unwrap();
    for i in 0..20usize {
        let child_hsid = format!("local_30000000-0000-4000-8000-{i:012}");
        let parent_hsid = format!("local_40000000-0000-4000-8000-{i:012}");
        let tid = format!("claude-child-{i:02}");
        assert!(
            engine2
                .process_authorized_event(
                    auth2,
                    &json!({
                        "kind": "turn",
                        "op": "begin",
                        "via": "hook",
                        "agent": "claude-code",
                        "platform": "macos",
                        "project_id": "proj-parent-cap",
                        "task_id": tid,
                        "timestamp": format_iso_ms(start_ms - 3_000 + (i as i64) * 10),
                        "workspace": { "project_name": "ParentCap", "cwd": "/tmp/pcap" },
                        "session": { "surface": "desktop", "host_session_id": child_hsid }
                    }),
                )
                .unwrap()
                .decision
                .ok
        );
        std::fs::write(
            dir2.join(format!("{child_hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": child_hsid,
                "title": format!("Child {i:02}"),
                "forkedFromSessionId": parent_hsid
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            dir2.join(format!("{parent_hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": parent_hsid,
                "title": format!("Parent {i:02}")
            }))
            .unwrap(),
        )
        .unwrap();
    }
    let mut collector2 = ClaudeCollector::new(
        CollectorPaths::new(&tmp2.path, &tmp2.path).with_runtime_config_path(cfg2),
    );
    for seq in 1u64..=4 {
        collector2
            .poll_once(&engine2, &proc_enum, SampleMeta { auth_epoch: auth2, run: 1, seq })
            .unwrap();
    }
    let snap2 = engine2.snapshot();
    let child_titles = snap2
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .filter(|t| t.conversation.as_ref().and_then(|c| c.title.as_deref()).is_some())
        .count();
    let parent_titles = snap2
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .filter(|t| {
            t.conversation
                .as_ref()
                .and_then(|c| c.parent_title.as_deref())
                .is_some()
        })
        .count();
    assert_eq!(child_titles, 20, "all 20 child sessions must load their own titles");
    assert_eq!(
        parent_titles, 20,
        "across polls under the 32-file cap, all 20 external parents must converge without flapping/erasure"
    );

    // After all 20 children + 20 external parents converge, delete external parent #12
    // (GUARANTEED outside the old fixed cursor window 16..19, 0..7!). Cursor MUST keep advancing
    // past the converged 20/20 fixed point and clear ONLY #12's parent while preserving #12's own
    // title and all 19 other parents without flapping!
    let deleted_parent_hsid = format!("local_40000000-0000-4000-8000-{:012}", 12usize);
    std::fs::remove_file(dir2.join(format!("{deleted_parent_hsid}.json"))).unwrap();
    for seq in 5u64..=8 {
        collector2
            .poll_once(&engine2, &proc_enum, SampleMeta { auth_epoch: auth2, run: 1, seq })
            .unwrap();
        // Assert zero mid-poll flapping on EVERY single poll: all 19 untouched children MUST
        // continuously retain their exact `"Parent XX"` title!
        let snap_poll = engine2.snapshot();
        for i in 0..20usize {
            if i == 12 {
                continue;
            }
            let expected_tid = format!("claude-child-{i:02}");
            let expected_parent = format!("Parent {i:02}");
            let task = snap_poll
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == expected_tid)
                .unwrap();
            assert_eq!(
                task.conversation
                    .as_ref()
                    .and_then(|c| c.parent_title.as_deref()),
                Some(expected_parent.as_str()),
                "untouched {expected_tid} flapped on poll {seq}"
            );
        }
    }
    let snap2_after_del = engine2.snapshot();
    let child12 = snap2_after_del
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == "claude-child-12")
        .expect("child-12 must still exist");
    assert_eq!(
        child12.conversation.as_ref().and_then(|c| c.title.as_deref()),
        Some("Child 12"),
        "child-12 must keep its own title"
    );
    assert_eq!(
        child12
            .conversation
            .as_ref()
            .and_then(|c| c.parent_title.as_deref()),
        None,
        "deleting external parent #12 (outside old fixed window) after convergence MUST be detected and cleared"
    );
    let remaining_parents = snap2_after_del
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .filter(|t| {
            t.conversation
                .as_ref()
                .and_then(|c| c.parent_title.as_deref())
                .is_some()
        })
        .count();
    assert_eq!(
        remaining_parents, 19,
        "all 19 untouched external parents MUST remain intact without flapping"
    );
    collector2.release_lock();

    // 4 MiB byte-budget fixed-set fairness counterexample:
    // 16 mutating pending sessions + 8 other sessions, EACH ~250 KiB (4 MiB fits ~16 files per poll),
    // with other[0..4] unchanged and other[4..8] needing title updates. Cursor MUST stop before
    // byte-budget-exhausted rows so other[4..8] are NEVER starved by `8 % 8 == 0`!
    let tmp3 = TempDir::new("claude-byte-budget-fair");
    let (engine3, _clock3) = make_engine(start_ms);
    let plan3 = engine3.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let auth3 = plan3.authorization_epoch;
    let cfg3 = tmp3.path.join("runtime.json");
    write_private_file(
        &cfg3,
        br#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}"#,
    );
    let dir3 = tmp3
        .path
        .join("Library/Application Support/Claude/claude-code-sessions/scope_abcdefghijklmnop777777");
    std::fs::create_dir_all(&dir3).unwrap();
    let pad = "x".repeat(248 * 1024);
    for i in 0..16usize {
        let hsid = format!("local_70000000-0000-4000-8000-{i:012}");
        let tid = format!("claude-big-pend-{i:02}");
        for op in ["begin", "reply"] {
            assert!(
                engine3
                    .process_authorized_event(
                        auth3,
                        &json!({
                            "kind": "turn",
                            "op": op,
                            "via": "hook",
                            "agent": "claude-code",
                            "platform": "macos",
                            "project_id": "proj-big-fair",
                            "task_id": tid,
                            "timestamp": format_iso_ms(start_ms - 5_000 + (i as i64) * 10 + if op == "reply" { 5 } else { 0 }),
                            "workspace": { "project_name": "BigFair", "cwd": "/tmp/bf" },
                            "session": { "surface": "desktop", "host_session_id": hsid }
                        }),
                    )
                    .unwrap()
                    .decision
                    .ok
            );
        }
        std::fs::write(
            dir3.join(format!("{hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": hsid,
                "title": format!("BigPend {i:02} r1"),
                "pad": pad
            }))
            .unwrap(),
        )
        .unwrap();
    }
    for i in 0..8usize {
        let hsid = format!("local_80000000-0000-4000-8000-{i:012}");
        let tid = format!("claude-big-other-{i:02}");
        assert!(
            engine3
                .process_authorized_event(
                    auth3,
                    &json!({
                        "kind": "turn",
                        "op": "begin",
                        "via": "hook",
                        "agent": "claude-code",
                        "platform": "macos",
                        "project_id": "proj-big-fair",
                        "task_id": tid,
                        "timestamp": format_iso_ms(start_ms - 4_000 + (i as i64) * 10),
                        "workspace": { "project_name": "BigFair", "cwd": "/tmp/bf" },
                        "session": { "surface": "desktop", "host_session_id": hsid }
                    }),
                )
                .unwrap()
                .decision
                .ok
        );
        std::fs::write(
            dir3.join(format!("{hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": hsid,
                "title": format!("BigOther {i:02}"),
                "pad": pad
            }))
            .unwrap(),
        )
        .unwrap();
    }
    let mut collector3 = ClaudeCollector::new(
        CollectorPaths::new(&tmp3.path, &tmp3.path).with_runtime_config_path(cfg3),
    );
    for seq in 1u64..=4 {
        if seq > 1 {
            for i in 0..16usize {
                let hsid = format!("local_70000000-0000-4000-8000-{i:012}");
                std::fs::write(
                    dir3.join(format!("{hsid}.json")),
                    serde_json::to_vec(&json!({
                        "sessionId": hsid,
                        "title": format!("BigPend {i:02} r{seq}"),
                        "pad": pad
                    }))
                    .unwrap(),
                )
                .unwrap();
            }
        }
        collector3
            .poll_once(&engine3, &proc_enum, SampleMeta { auth_epoch: auth3, run: 1, seq })
            .unwrap();
    }
    let big_other_titled = engine3
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .filter(|t| {
            t.task_id.starts_with("claude-big-other-")
                && t.conversation.as_ref().and_then(|c| c.title.as_deref()).is_some()
        })
        .count();
    assert_eq!(
        big_other_titled, 8,
        "all 8 250KiB other sessions MUST receive initial titles despite 4 MiB cap"
    );
    // Now AFTER convergence, mutate ONLY the 4 `other` sessions outside the current read window
    // (`#4..#7`) while continuing to mutate ALL 16 `pending` sessions on every poll: old `8%8==0`
    // cursor would stay stuck on `#0..#3` forever; fixed cursor MUST deliver all 4 new titles!
    for i in 4..8usize {
        let hsid = format!("local_80000000-0000-4000-8000-{i:012}");
        std::fs::write(
            dir3.join(format!("{hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": hsid,
                "title": format!("BigOther {i:02} Updated"),
                "pad": pad
            }))
            .unwrap(),
        )
        .unwrap();
    }
    for seq in 5u64..=8 {
        for i in 0..16usize {
            let hsid = format!("local_70000000-0000-4000-8000-{i:012}");
            std::fs::write(
                dir3.join(format!("{hsid}.json")),
                serde_json::to_vec(&json!({
                    "sessionId": hsid,
                    "title": format!("BigPend {i:02} r{seq}"),
                    "pad": pad
                }))
                .unwrap(),
            )
            .unwrap();
        }
        collector3
            .poll_once(&engine3, &proc_enum, SampleMeta { auth_epoch: auth3, run: 1, seq })
            .unwrap();
    }
    let snap3_after = engine3.snapshot();
    for i in 0..8usize {
        let tid = format!("claude-big-other-{i:02}");
        let expected = if i >= 4 {
            format!("BigOther {i:02} Updated")
        } else {
            format!("BigOther {i:02}")
        };
        let task = snap3_after
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid)
            .expect("big-other task must exist");
        assert_eq!(
            task.conversation.as_ref().and_then(|c| c.title.as_deref()),
            Some(expected.as_str()),
            "{tid} must hold exact expected title under 4 MiB byte budget"
        );
    }
    collector3.release_lock();

    // 16 x ~250 KiB children + 16 x ~250 KiB distinct external parents!
    // Without reserving Pass 2 byte budget out of the 4 MiB cap, 16 children alone would consume
    // 4 MiB in Pass 1 every poll and starve ALL external parents forever. With 3 MiB Pass 1 cap +
    // unresolved-parent cursor rotation, ALL 16 child AND ALL 16 parent titles MUST converge cleanly!
    let tmp4 = TempDir::new("claude-big-parents-converge");
    let (engine4, _clock4) = make_engine(start_ms);
    let plan4 = engine4.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let auth4 = plan4.authorization_epoch;
    let cfg4 = tmp4.path.join("runtime.json");
    write_private_file(
        &cfg4,
        br#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}"#,
    );
    let dir4 = tmp4
        .path
        .join("Library/Application Support/Claude/claude-code-sessions/scope_abcdefghijklmnop888888");
    std::fs::create_dir_all(&dir4).unwrap();
    for i in 0..16usize {
        let child_hsid = format!("local_91000000-0000-4000-8000-{i:012}");
        let parent_hsid = format!("local_92000000-0000-4000-8000-{i:012}");
        let tid = format!("claude-big-par-child-{i:02}");
        assert!(
            engine4
                .process_authorized_event(
                    auth4,
                    &json!({
                        "kind": "turn",
                        "op": "begin",
                        "via": "hook",
                        "agent": "claude-code",
                        "platform": "macos",
                        "project_id": "proj-big-par",
                        "task_id": tid,
                        "timestamp": format_iso_ms(start_ms - 4_000 + (i as i64) * 10),
                        "workspace": { "project_name": "BigPar", "cwd": "/tmp/bp" },
                        "session": { "surface": "desktop", "host_session_id": child_hsid }
                    }),
                )
                .unwrap()
                .decision
                .ok
        );
        std::fs::write(
            dir4.join(format!("{child_hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": child_hsid,
                "title": format!("BigParChild {i:02}"),
                "forkedFromSessionId": parent_hsid,
                "pad": pad
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            dir4.join(format!("{parent_hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": parent_hsid,
                "title": format!("BigParParent {i:02}"),
                "pad": pad
            }))
            .unwrap(),
        )
        .unwrap();
    }
    let mut collector4 = ClaudeCollector::new(
        CollectorPaths::new(&tmp4.path, &tmp4.path).with_runtime_config_path(cfg4),
    );
    for seq in 1u64..=8 {
        collector4
            .poll_once(&engine4, &proc_enum, SampleMeta { auth_epoch: auth4, run: 1, seq })
            .unwrap();
    }
    let snap4 = engine4.snapshot();
    for i in 0..16usize {
        let tid = format!("claude-big-par-child-{i:02}");
        let task = snap4
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid)
            .expect("big-par child must exist");
        assert_eq!(
            task.conversation.as_ref().and_then(|c| c.title.as_deref()),
            Some(format!("BigParChild {i:02}").as_str()),
            "{tid} must load its own title"
        );
        assert_eq!(
            task.conversation
                .as_ref()
                .and_then(|c| c.parent_title.as_deref()),
            Some(format!("BigParParent {i:02}").as_str()),
            "16 x ~250KiB children MUST NOT starve external parent {i:02} out of the 4 MiB cap"
        );
    }
    collector4.release_lock();

    // mixed-pool counterexample: 4 unread ~250 KiB `pending` sessions (no focus marker,
    // staying pending forever!) + 12 ~250 KiB `other` sessions, ALL 16 with distinct ~250 KiB
    // external parents. Interleaving `pending[..p_front]` with `other[..o_front]` guarantees Pass 2
    // splits its 1 MiB external-parent budget fairly so ALL 12 `other` parents converge!
    let tmp5 = TempDir::new("claude-mixed-big-parents");
    let (engine5, _clock5) = make_engine(start_ms);
    let plan5 = engine5.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let auth5 = plan5.authorization_epoch;
    let cfg5 = tmp5.path.join("runtime.json");
    write_private_file(
        &cfg5,
        br#"{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}"#,
    );
    let dir5 = tmp5
        .path
        .join("Library/Application Support/Claude/claude-code-sessions/scope_abcdefghijklmnop999999");
    std::fs::create_dir_all(&dir5).unwrap();
    for i in 0..16usize {
        let is_pending = i < 4;
        let child_hsid = format!("local_93000000-0000-4000-8000-{i:012}");
        let parent_hsid = format!("local_94000000-0000-4000-8000-{i:012}");
        let tid = if is_pending {
            format!("claude-mix-pend-{i:02}")
        } else {
            format!("claude-mix-other-{i:02}")
        };
        let ops: &[&str] = if is_pending { &["begin", "reply"] } else { &["begin"] };
        for op in ops {
            assert!(
                engine5
                    .process_authorized_event(
                        auth5,
                        &json!({
                            "kind": "turn",
                            "op": op,
                            "via": "hook",
                            "agent": "claude-code",
                            "platform": "macos",
                            "project_id": "proj-mix-par",
                            "task_id": tid,
                            "timestamp": format_iso_ms(start_ms - 4_000 + (i as i64) * 10 + if *op == "reply" { 5 } else { 0 }),
                            "workspace": { "project_name": "MixPar", "cwd": "/tmp/mp" },
                            "session": { "surface": "desktop", "host_session_id": child_hsid }
                        }),
                    )
                    .unwrap()
                    .decision
                    .ok
            );
        }
        std::fs::write(
            dir5.join(format!("{child_hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": child_hsid,
                "title": format!("MixChild {i:02}"),
                "forkedFromSessionId": parent_hsid,
                "pad": pad
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            dir5.join(format!("{parent_hsid}.json")),
            serde_json::to_vec(&json!({
                "sessionId": parent_hsid,
                "title": format!("MixParent {i:02}"),
                "pad": pad
            }))
            .unwrap(),
        )
        .unwrap();
    }
    let mut collector5 = ClaudeCollector::new(
        CollectorPaths::new(&tmp5.path, &tmp5.path).with_runtime_config_path(cfg5),
    );
    for seq in 1u64..=12 {
        // counterexample: mutate ALL 16 titles (pending[0..4] AND other[4..16])
        // on EVERY poll so the 8-post window alternates across slices while Pass 2 only fits 4
        // ~250 KiB parents per poll — advancing `parent_checked_seq` only on consumed rows MUST
        // STILL converge ALL 16 external parents with zero quota/budget resonance!
        if seq > 1 {
            for idx in 0..16usize {
                let hsid = format!("local_93000000-0000-4000-8000-{idx:012}");
                let par = format!("local_94000000-0000-4000-8000-{idx:012}");
                std::fs::write(
                    dir5.join(format!("{hsid}.json")),
                    serde_json::to_vec(&json!({
                        "sessionId": hsid,
                        "title": format!("MixChild {idx:02} r{seq}"),
                        "forkedFromSessionId": par,
                        "pad": pad
                    }))
                    .unwrap(),
                )
                .unwrap();
            }
        }
        collector5
            .poll_once(&engine5, &proc_enum, SampleMeta { auth_epoch: auth5, run: 1, seq })
            .unwrap();
    }
    let snap5 = engine5.snapshot();
    for i in 0..16usize {
        let tid = if i < 4 {
            format!("claude-mix-pend-{i:02}")
        } else {
            format!("claude-mix-other-{i:02}")
        };
        let task = snap5
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid)
            .expect("mix-par child must exist");
        let observed_title = task.conversation.as_ref().and_then(|c| c.title.as_deref());
        assert!(
            observed_title.is_some_and(|t| t.starts_with(&format!("MixChild {i:02} r"))),
            "{tid} must advance to mutated title (got {observed_title:?})"
        );
        assert_eq!(
            task.conversation
                .as_ref()
                .and_then(|c| c.parent_title.as_deref()),
            Some(format!("MixParent {i:02}").as_str()),
            "mutating all 16 titles MUST NOT starve external parent {i:02}"
        );
    }
    collector5.release_lock();
}


#[cfg(not(unix))]
#[test]
fn claude_collector_reports_unsupported_publisher_lock_honestly_on_non_unix() {
    let tmp = TempDir::new("claude-non-unix");
    let start_ms = 1_780_500_000_000i64;
    let (engine, _clock) = make_engine(start_ms);
    let plan = engine.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude]),
        ..Default::default()
    });
    let empty_enum = MockProcessEnumerator::complete(Vec::new());
    let mut collector = ClaudeCollector::new(CollectorPaths::new(&tmp.path, &tmp.path));
    let out = collector
        .poll_once(
            &engine,
            &empty_enum,
            SampleMeta {
                auth_epoch: plan.authorization_epoch,
                run: 1,
                seq: 1,
            },
        )
        .unwrap();
    assert!(out.lock_contended);
    assert_eq!(out.coverage, SampleCoverage::Failed);
    assert!(engine.snapshot().monitoring_incomplete);
}
