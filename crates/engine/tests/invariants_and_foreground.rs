//! Engine regression tests covering foreground auto-read TOCTOU, Claude live watcher
//! corroboration & `reply_origin_tty`, Antigravity dynamic attention preservation across
//! authorization re-checks, and `running_count` + delayed `tick()` completion pulses.

use coding_lights_core::health::{
    CollectorFailure, FailureCause, FailureStage, MonitorSource, SampleCoverage, SampleReport,
};
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::types::SignalColor;
use coding_lights_engine::{AuthorizationSnapshot, Engine, EngineHandle};
use serde_json::json;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

fn make_handle(initial_ms: i64) -> (Arc<EngineHandle>, Arc<AtomicI64>) {
    let clock_ms = Arc::new(AtomicI64::new(initial_ms));
    let c = clock_ms.clone();
    let engine = Engine::with_seed("engine-reg-test", [0x42u8; 32], initial_ms);
    let handle = EngineHandle::from_engine(engine, Arc::new(move || c.load(Ordering::SeqCst)));
    (handle, clock_ms)
}

#[test]
fn foreground_auto_read_rejects_stale_observation_when_newer_reply_arrives_and_enforces_claude_watcher() {
    let (handle, clock) = make_handle(1_700_000_000_000);
    let mut lanes = BTreeSet::new();
    lanes.insert(BuiltinHostLane::Claude);
    lanes.insert(BuiltinHostLane::Codex);
    handle.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: lanes,
        ..Default::default()
    });

    // 1. Claude hook reply on ttys007 WITHOUT a live Claude watcher presence MUST NOT be eligible!
    let r1 = handle.process_raw_event_http(&json!({
        "kind": "turn",
        "op": "reply",
        "via": "hook",
        "agent": "claude-code",
        "platform": "macos",
        "project_id": "proj-cl",
        "task_id": "claude-s1",
        "session": { "surface": "terminal", "terminal_tty": "ttys007" }
    }));
    assert!(r1.decision.ok);
    assert!(
        handle.foreground_candidates().is_empty(),
        "Claude hook reply without live watcher process on same project+TTY must NOT be auto-acked"
    );

    // Add live Claude watcher presence on same project + ttys007 -> now eligible!
    let w1 = handle.process_raw_event_http(&json!({
        "kind": "session",
        "op": "presence",
        "scope": "project",
        "via": "watcher",
        "agent": "claude-code",
        "platform": "macos",
        "project_id": "proj-cl",
        "task_id": "claude-macos-cli-process-123-abc",
        "workspace": { "cwd": "/tmp/proj-cl", "project_name": "proj-cl" },
        "session": { "surface": "terminal", "terminal_tty": "ttys007" }
    }));
    assert!(w1.decision.ok, "w1 rejected: {:?}", w1.decision);
    let claude_cands = handle.foreground_candidates();
    assert_eq!(claude_cands.len(), 1);
    assert!(handle.acknowledge_foreground_view(&claude_cands, "terminal", "ttys007"));
    assert_eq!(handle.main_window_view().yellow_count, 0);
    // Idle/confirmed green project MUST NOT inflate `running_count`!
    let mv = handle.main_window_view();
    assert_eq!(mv.green_count, 1);
    assert_eq!(mv.running_count, 0, "idle/confirmed green project must have running_count == 0");

    // A genuinely running session increments `running_count` to 1.
    let run_ev = handle.process_raw_event_http(&json!({
        "kind": "turn",
        "op": "begin",
        "via": "hook",
        "agent": "claude-code",
        "platform": "macos",
        "project_id": "proj-cl",
        "task_id": "claude-s2",
        "workspace": { "cwd": "/tmp/proj-cl", "project_name": "proj-cl" },
        "session": { "surface": "terminal", "terminal_tty": "ttys008" }
    }));
    assert!(run_ev.decision.ok);
    assert_eq!(handle.main_window_view().running_count, 1);

    // 2. Codex desktop 750ms delayed settlement fires payloadless `subscribe_task_completed` on `tick()`!
    let cid_desk = "d".repeat(64);
    let turn_desk = "1".repeat(64);
    let d1 = handle.process_raw_event_http(&json!({
        "kind": "turn",
        "op": "reply",
        "via": "hook",
        "agent": "codex-desktop",
        "platform": "macos",
        "project_id": "proj-cx-desk",
        "task_id": "00000001-0000-4000-8000-000000000002",
        "timestamp": "2023-11-14T22:13:20.000Z",
        "completion_id": cid_desk,
        "order": { "turn_id": turn_desk },
        "session": { "surface": "desktop" }
    }));
    assert!(d1.decision.ok, "codex desktop reply rejected: {:?}", d1.decision);
    clock.fetch_add(1_000, Ordering::SeqCst);
    let mut comp_rx = handle.subscribe_task_completed();
    let seq_before = *comp_rx.borrow();
    let tick_res = handle.tick();
    assert!(!tick_res.settled_notification_projects.is_empty());
    assert!(
        *comp_rx.borrow_and_update() > seq_before,
        "EngineHandle::tick must fire payloadless completion pulse on settled notifications"
    );

    // 3. TOCTOU: Reply A on Codex terminal ttys009 -> snapshot candidates -> Reply B arrives ->
    //    committing the pre-observation candidates MUST NOT acknowledge Reply B!
    let cid_a = "a".repeat(64);
    let cid_b = "b".repeat(64);
    let turn_1 = "2".repeat(64);
    let turn_2 = "3".repeat(64);
    let ta = handle.process_raw_event_http(&json!({
        "kind": "turn",
        "op": "reply",
        "via": "hook",
        "agent": "codex-desktop",
        "platform": "macos",
        "project_id": "proj-cx",
        "task_id": "00000001-0000-4000-8000-000000000001",
        "timestamp": "2023-11-14T22:13:21.000Z",
        "completion_id": cid_a,
        "order": { "turn_id": turn_1 },
        "session": {
            "surface": "terminal",
            "terminal_tty": "ttys009",
            "process_instance": "123:1700000000000"
        }
    }));
    assert!(ta.decision.ok, "codex reply A rejected: {:?}", ta.decision);

    let cands_reply_a = handle.foreground_candidates();
    assert_eq!(cands_reply_a.len(), 1);

    // Reply B arrives before native foreground observation finishes!
    clock.fetch_add(1_000, Ordering::SeqCst);
    let tb1 = handle.process_raw_event_http(&json!({
        "kind": "turn",
        "op": "begin",
        "via": "hook",
        "agent": "codex-desktop",
        "platform": "macos",
        "project_id": "proj-cx",
        "task_id": "00000001-0000-4000-8000-000000000001",
        "timestamp": "2023-11-14T22:13:22.000Z",
        "order": { "turn_id": turn_2 },
        "session": {
            "surface": "terminal",
            "terminal_tty": "ttys009",
            "process_instance": "123:1700000000000"
        }
    }));
    assert!(tb1.decision.ok, "codex begin B rejected: {:?}", tb1.decision);
    let tb2 = handle.process_raw_event_http(&json!({
        "kind": "turn",
        "op": "reply",
        "via": "hook",
        "agent": "codex-desktop",
        "platform": "macos",
        "project_id": "proj-cx",
        "task_id": "00000001-0000-4000-8000-000000000001",
        "timestamp": "2023-11-14T22:13:22.500Z",
        "completion_id": cid_b,
        "order": { "turn_id": turn_2 },
        "session": {
            "surface": "terminal",
            "terminal_tty": "ttys009",
            "process_instance": "123:1700000000000"
        }
    }));
    assert!(tb2.decision.ok, "codex reply B rejected: {:?}", tb2.decision);

    // Old observation from Reply A MUST be rejected!
    assert!(
        !handle.acknowledge_foreground_view(&cands_reply_a, "terminal", "ttys009"),
        "stale foreground observation from Reply A must NEVER dismiss Reply B"
    );
    assert_eq!(handle.main_window_view().yellow_count, 2); // proj-cx-desk + proj-cx

    // Fresh candidates for Reply B DO acknowledge Reply B!
    let cands_reply_b = handle.foreground_candidates();
    assert_eq!(cands_reply_b.len(), 1);
    assert!(handle.acknowledge_foreground_view(&cands_reply_b, "terminal", "ttys009"));
    assert_eq!(handle.main_window_view().yellow_count, 1); // only proj-cx-desk remains yellow
}

#[test]
fn recheck_preserves_antigravity_attention_failure_without_false_green() {
    let (handle, _clock) = make_handle(1_700_000_000_000);
    let mut lanes = BTreeSet::new();
    lanes.insert(BuiltinHostLane::Antigravity);
    let plan = handle.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: lanes.clone(),
        antigravity_attention_expected: false,
        ..Default::default()
    });
    handle.set_antigravity_attention_expected(true);
    handle
        .submit_sample(
            plan.authorization_epoch,
            SampleReport {
                source: MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Antigravity,
                },
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            Some(5),
        )
        .unwrap();
    handle
        .submit_sample(
            plan.authorization_epoch,
            SampleReport {
                source: MonitorSource::AntigravityAttention,
                run: 1,
                seq: 1,
                coverage: SampleCoverage::Failed,
                failure: Some(CollectorFailure {
                    stage: FailureStage::Lifecycle,
                    cause: FailureCause::Failed,
                }),
            },
            Some(5),
        )
        .unwrap();
    assert_eq!(handle.main_window_view().global_color, SignalColor::Red);

    // Re-check or toggling an unrelated host (Claude) with `antigravity_attention_expected: false`
    // MUST preserve the active AntigravityAttention expected source and keep global_color Red!
    let mut with_claude = lanes;
    with_claude.insert(BuiltinHostLane::Claude);
    let next_plan = handle.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: with_claude,
        antigravity_attention_expected: false,
        ..Default::default()
    });
    assert!(
        next_plan
            .expected_sources
            .contains(&MonitorSource::AntigravityAttention),
        "re-check must NOT drop AntigravityAttention expected source"
    );
    assert_eq!(
        handle.main_window_view().global_color,
        SignalColor::Red,
        "Antigravity core fault must NEVER flash false green on re-check"
    );
}

#[test]
fn main_window_view_rail_items_follow_universal_attention_and_quota_priority_without_host_presence() {
    use coding_lights_core::internal_event::{
        InternalEvent, InternalPresenceEvent, InternalWorkspace, InternalWorkspaceMetadataEvent,
    };
    use coding_lights_core::projections::MainRailItem;
    use coding_lights_core::quota::QuotaConsent;
    use coding_lights_core::types::{
        ClientSurface, EventPlatform, PresenceScope, QuotaObservation, QuotaSample, RemainingWindow,
    };

    let t0 = 1_780_610_000_000i64;
    let handle = EngineHandle::from_engine(Engine::new(t0), Arc::new(move || t0));
    let plan = handle.commit_authorization(AuthorizationSnapshot {
        enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Antigravity]),
        custom_connectors: vec![coding_lights_engine::CustomConnectorSpec {
            id: "my-bot".to_owned(),
            display_name: "MyBot".to_owned(),
        }],
        quota_consent: QuotaConsent {
            codex_network: true,
            ..Default::default()
        },
        ..Default::default()
    });
    let auth_epoch = plan.authorization_epoch;

    // 1. Codex is open in background (`HostPresence` ONLY, zero tasks) -> rail_items MUST be empty!
    handle
        .process_collector_event(
            auth_epoch,
            &MonitorSource::HostPoll {
                lane: BuiltinHostLane::Codex,
            },
            1,
            InternalEvent::Presence(InternalPresenceEvent {
                agent: "codex-desktop".to_owned(),
                platform: EventPlatform::Macos,
                project_id: "codex-desktop-presence".to_owned(),
                task_id: "codex-desktop-process-90630-abc".to_owned(),
                scope: PresenceScope::Host,
                timestamp: None,
                workspace: InternalWorkspace::named("Codex", ""),
                surface: Some(ClientSurface::Desktop),
                tty: None,
                delegation: None,
            }),
        )
        .unwrap();
    let mv_presence_only = handle.main_window_view();
    assert!(
        mv_presence_only.rail_items.is_empty(),
        "HostPresence-only Codex must NEVER appear as a bare label on the 3-light rail"
    );
    assert_eq!(mv_presence_only.attention_project_count, 0);

    // 2a. Normal Codex quota while Codex has ZERO real tasks (only HostPresence):
    //     3-light rail MUST stay quiet (empty rail_items) and NEVER display "Codex 89%"!
    handle
        .observe_quota(
            Some(auth_epoch),
            &QuotaObservation {
                platform: "codex-desktop".to_owned(),
                sample: Some(QuotaSample {
                    windows: vec![RemainingWindow {
                        key: "five_hour".to_owned(),
                        remaining_percent: 89.0,
                        reset_at: None,
                    }],
                    blocked: None,
                    additional_limited: None,
                }),
                in_use: Some(false),
                clear: None,
                observed_at_ms: Some(t0),
                source_generation: None,
            },
        )
        .unwrap();
    let mv_idle_quota = handle.main_window_view();
    assert!(
        mv_idle_quota.rail_items.is_empty(),
        "normal quota for a tool with 0 live tasks MUST NOT appear on the 3-light rail: {:?}",
        mv_idle_quota.rail_items
    );

    // 2b. Headless delegated Codex subagent (`surface: "unknown"`, `delegation: "antigravity"`)
    //     finishing with `Stop` (`turn/reply`) while Antigravity has NO unique parent MUST NOT
    //     surface as a standalone yellow Codex conversation or light up `Codex` on the 3-light rail!
    handle
        .process_authorized_event(
            auth_epoch,
            &serde_json::json!({
                "kind": "turn",
                "op": "reply",
                "agent": "codex-desktop",
                "via": "hook",
                "platform": "macos",
                "project_id": "proj-anti",
                "task_id": "55555555-5555-4555-8555-555555555599",
                "timestamp": "2026-06-02T11:59:00.000Z",
                "workspace": { "project_name": "Demo", "cwd": "/tmp/demo" },
                "session": { "surface": "unknown" },
                "order": { "turn_id": "9999999999999999999999999999999999999999999999999999999999999999" },
                "delegation": { "agent": "antigravity", "origin": "agent_executor" }
            }),
        )
        .unwrap();
    let mv_after_headless = handle.main_window_view();
    assert!(
        mv_after_headless.rail_items.is_empty(),
        "headless delegated Codex Stop MUST NOT create a standalone yellow Codex rail item: {:?}",
        mv_after_headless.rail_items
    );
    assert!(
        !handle
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == "55555555-5555-4555-8555-555555555599"),
        "headless delegated Codex Stop MUST NOT leave a phantom standalone task in snapshot"
    );

    // 2c. Once Codex actually has a real running task, its normal 89% quota DOES appear on the green rail.
    handle
        .process_authorized_event(
            auth_epoch,
            &serde_json::json!({
                "kind": "turn",
                "op": "begin",
                "agent": "codex-desktop",
                "via": "hook",
                "platform": "macos",
                "project_id": "proj-codex-real",
                "task_id": "55555555-5555-4555-8555-555555555588",
                "timestamp": "2026-06-02T11:59:30.000Z",
                "workspace": { "project_name": "CodexReal", "cwd": "/tmp/codex-real" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    let mv_quota = handle.main_window_view();
    assert_eq!(
        mv_quota.rail_items,
        vec![MainRailItem::QuotaPercent {
            label: "Codex".to_owned(),
            percent: "89%".to_owned(),
        }]
    );

    // 3. Antigravity has 1 yellow waiting conversation + custom connector has 1 yellow project,
    //    while Codex STILL has only HostPresence (0 tasks):
    //    Priority 1 shows ONLY active attention providers with counts (`Anti 1`, `MyBot 1`), NEVER `Codex`!
    handle
        .process_authorized_event(
            auth_epoch,
            &serde_json::json!({
                "kind": "turn",
                "op": "reply",
                "agent": "antigravity",
                "via": "hook",
                "platform": "macos",
                "project_id": "proj-anti",
                "task_id": "55555555-5555-4555-8555-555555555551",
                "timestamp": "2026-06-02T12:00:00.000Z",
                "workspace": { "project_name": "Demo", "cwd": "/tmp/demo" },
                "session": { "surface": "desktop" }
            }),
        )
        .unwrap();
    handle
        .process_authorized_event(
            auth_epoch,
            &serde_json::json!({
                "kind": "turn",
                "op": "attention",
                "attention": "approval",
                "agent": "my-bot",
                "via": "connector",
                "platform": "macos",
                "project_id": "proj-ext",
                "task_id": "ext-1",
                "workspace": { "project_name": "ExtProj", "cwd": "/tmp/ext" }
            }),
        )
        .unwrap();
    let mv_attention = handle.main_window_view();
    assert_eq!(mv_attention.attention_project_count, 2);
    assert_eq!(
        mv_attention.rail_items,
        vec![
            MainRailItem::Attention {
                label: "Anti".to_owned(),
                count: 1,
            },
            MainRailItem::Attention {
                label: "MyBot".to_owned(),
                count: 1,
            },
        ]
    );

    // 4. Revoking Antigravity data access consent rejects late `WorkspaceMetadata` events fail-closed.
    let task_gen = handle
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.agent == "antigravity")
        .unwrap()
        .generation
        .clone();
    handle
        .sync_host_disk_consent(auth_epoch, BuiltinHostLane::Antigravity, false, false)
        .unwrap();
    let rejected = handle
        .process_authorized_internal_event(
            auth_epoch,
            InternalEvent::WorkspaceMetadata(InternalWorkspaceMetadataEvent {
                agent: "antigravity".to_owned(),
                platform: EventPlatform::Macos,
                project_id: "proj-anti".to_owned(),
                task_id: "55555555-5555-4555-8555-555555555551".to_owned(),
                expected_generation: task_gen,
                target_workspace: None,
                sidebar_project_id: Some(Some(
                    "88888888-8888-4888-8888-888888888888".to_owned(),
                )),
            }),
        )
        .unwrap();
    assert!(!rejected.decision.ok);
}
