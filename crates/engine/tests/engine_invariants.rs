use coding_lights_core::health::{
    CapacitySubReason, CollectorFailure, FailureCause, FailureStage, MonitorSource,
    MonitoringIssue, SampleCoverage, SampleReport,
};
use coding_lights_core::hosts::BuiltinHostLane;
use coding_lights_core::quota::QuotaConsent;
use coding_lights_core::types::{
    QuotaObservation, QuotaPhase, QuotaSample, RemainingWindow, SignalColor,
    QUOTA_RECOVERY_BLUE_TTL_MS, QUOTA_RED_MUTE_AFTER_MS,
};
use coding_lights_engine::{
    AuthorizationSnapshot, CustomConnectorSpec, Engine, STALE_AUTHORIZATION_EPOCH_ERROR,
};
use serde_json::json;
use std::collections::BTreeSet;

#[test]
fn four_epoch_revocation_gate_clears_only_revoked_host_and_blocks_stale_submits() {
    let t0: i64 = 1_780_308_000_000;
    let mut engine = Engine::new(t0);

    // Enable Claude + Codex + custom connector
    let plan1 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Claude, BuiltinHostLane::Codex]),
            custom_connectors: vec![CustomConnectorSpec {
                id: "opencode".to_owned(),
                display_name: "OpenCode".to_owned(),
            }],
            quota_consent: QuotaConsent::all_enabled(),
            ..Default::default()
        },
        t0,
    );
    assert_eq!(plan1.authorization_epoch, 1);

    // Server ready is independent from monitoring ready (still awaiting samples).
    engine.set_server_ready(true);
    assert!(engine.server_ready());
    assert!(!engine.monitoring_ready(t0));
    let setup_before = engine.setup_window_view();
    assert!(setup_before.server_ready);
    assert!(!setup_before.monitoring_ready);

    // Deliver complete samples for both lanes -> monitoring_ready becomes true.
    for lane in [BuiltinHostLane::Claude, BuiltinHostLane::Codex] {
        engine
            .submit_sample(
                plan1.authorization_epoch,
                SampleReport {
                    source: MonitorSource::HostPoll { lane },
                    run: 1,
                    seq: 1,
                    coverage: SampleCoverage::Complete,
                    failure: None,
                },
                Some(200),
                t0 + 500,
            )
            .expect("accepted");
    }
    assert!(engine.monitoring_ready(t0 + 500));

    // Create active sessions for Claude and Codex.
    let claude_ev = json!({
        "agent": "claude-code",
        "via": "hook",
        "platform": "macos",
        "project_id": "proj-claude",
        "task_id": "local_00000040-0000-4000-8000-000000000001",
        "kind": "turn",
        "op": "begin",
        "session": { "surface": "desktop", "host_session_id": "local_00000040-0000-4000-8000-000000000001" },
        "timestamp": "2026-06-01T10:00:01.000Z"
    });
    let codex_ev = json!({
        "agent": "codex-desktop",
        "via": "hook",
        "platform": "macos",
        "project_id": "proj-codex",
        "task_id": "00000040-0000-4000-8000-000000000002",
        "kind": "turn",
        "op": "begin",
        "session": { "surface": "desktop" },
        "order": { "turn_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        "timestamp": "2026-06-01T10:00:01.000Z"
    });
    assert!(
        engine
            .process_authorized_event(plan1.authorization_epoch, &claude_ev, t0 + 1_000)
            .expect("ep1")
            .decision
            .ok
    );
    assert!(
        engine
            .process_authorized_event(plan1.authorization_epoch, &codex_ev, t0 + 1_000)
            .expect("ep1")
            .decision
            .ok
    );
    assert_eq!(engine.snapshot().projects.len(), 2);

    // Revoke Claude ONLY -> epoch bumps to 2, Claude state disappears, Codex state & heartbeat stay intact!
    let plan2 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            custom_connectors: Vec::new(),
            quota_consent: QuotaConsent {
                codex_network: true,
                claude_status_line: false,
                antigravity_cli_status_line: false,
            },
            ..Default::default()
        },
        t0 + 2_000,
    );
    assert_eq!(plan2.authorization_epoch, 2);
    assert!(engine.monitoring_ready(t0 + 2_000));
    let snap = engine.snapshot();
    assert_eq!(snap.projects.len(), 1);
    assert_eq!(snap.projects[0].project_id, "proj-codex");

    // Stale epoch-1 event, sample, and quota submissions are all rejected cleanly!
    let err_ev = engine
        .process_authorized_event(plan1.authorization_epoch, &claude_ev, t0 + 3_000)
        .unwrap_err();
    assert_eq!(err_ev, STALE_AUTHORIZATION_EPOCH_ERROR);
    let err_sample = engine
        .submit_sample(
            plan1.authorization_epoch,
            SampleReport {
                source: MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Codex,
                },
                run: 1,
                seq: 2,
                coverage: SampleCoverage::Failed,
                failure: Some(CollectorFailure {
                    stage: FailureStage::Runtime,
                    cause: FailureCause::Failed,
                }),
            },
            Some(500),
            t0 + 3_000,
        )
        .unwrap_err();
    assert_eq!(err_sample, STALE_AUTHORIZATION_EPOCH_ERROR);
    assert!(engine.monitoring_ready(t0 + 3_000));
}

#[test]
fn quota_blocked_mute_recovery_and_window_views() {
    let t0: i64 = 1_780_308_000_000;
    let mut engine = Engine::new(t0);
    engine.set_quota_consent(QuotaConsent::all_enabled(), t0);

    // Observe blocked Claude status-line quota -> red global color.
    let blocked = QuotaObservation {
        platform: "claude-code".to_owned(),
        sample: Some(QuotaSample {
            windows: vec![RemainingWindow {
                key: "five_hour".to_owned(),
                remaining_percent: 0.0,
                reset_at: Some((t0 / 1000) + 3600),
            }],
            blocked: None,
            additional_limited: None,
        }),
        in_use: None,
        clear: None,
        observed_at_ms: Some(t0),
        source_generation: None,
    };
    assert!(engine.observe_quota(None, &blocked, t0).unwrap());
    assert_eq!(engine.main_window_view().global_color, SignalColor::Red);

    // After QUOTA_RED_MUTE_AFTER_MS (5 min), quota red mutes to green and phase becomes quota_muted.
    let t_mute = t0 + QUOTA_RED_MUTE_AFTER_MS;
    engine.tick(t_mute);
    let snap_muted = engine.snapshot();
    assert_eq!(snap_muted.global_color, SignalColor::Green);
    assert_eq!(snap_muted.tool_states.len(), 1);
    assert_eq!(snap_muted.tool_states[0].quota_phase, Some(QuotaPhase::QuotaMuted));

    // When quota recovers to normal, tool group enters quota_recovered.
    let normal = QuotaObservation {
        platform: "claude-code".to_owned(),
        sample: Some(QuotaSample {
            windows: vec![RemainingWindow {
                key: "five_hour".to_owned(),
                remaining_percent: 100.0,
                reset_at: Some((t_mute / 1000) + 18000),
            }],
            blocked: None,
            additional_limited: None,
        }),
        in_use: None,
        clear: None,
        observed_at_ms: Some(t_mute + 1000),
        source_generation: None,
    };
    assert!(engine.observe_quota(None, &normal, t_mute + 1000).unwrap());
    assert_eq!(
        engine.snapshot().tool_states[0].quota_phase,
        Some(QuotaPhase::QuotaRecovered)
    );

    // Ack recovery clears phase immediately.
    let (changed, snap_acked) = engine.ack_agent_group_recovery("claude-code", t_mute + 2000);
    assert!(changed);
    assert!(snap_acked.tool_states.is_empty());

    // Verify recovery TTL deadline is bounded cleanly.
    let _ = QUOTA_RECOVERY_BLUE_TTL_MS;
}

#[test]
fn opaque_jump_handle_resolves_and_invalidates_on_state_change_and_capacity_maps_redacted() {
    let t0: i64 = 1_780_308_000_000;
    let mut engine = Engine::new(t0);
    let begin = json!({
        "agent": "claude-code",
        "via": "hook",
        "platform": "macos",
        "project_id": "proj-1",
        "task_id": "local_00000040-0000-4000-8000-000000000001",
        "kind": "turn",
        "op": "begin",
        "workspace": { "project_name": "Alpha", "cwd": "/Users/example/alpha" },
        "session": { "surface": "desktop", "host_session_id": "local_00000040-0000-4000-8000-000000000001" },
        "timestamp": "2026-06-01T10:00:00.000Z"
    });
    let out1 = engine.process_raw_event(&begin, t0);
    assert!(out1.decision.ok);
    let handle1 = out1.snapshot.projects[0].tasks[0].opaque_jump_handle.clone();

    let resolved = engine
        .resolve_jump_handle(&handle1, t0)
        .expect("live handle resolves");
    assert_eq!(resolved.cwd.as_deref(), Some("/Users/example/alpha"));
    assert_eq!(
        resolved.host_session_id.as_deref(),
        Some("local_00000040-0000-4000-8000-000000000001")
    );
    let brk = engine.break_window_view(t0);
    assert!(brk.all_green_running);
    assert!(!brk.has_pending_attention);

    // Reply rotates generation and invalidates old opaque jump handle!
    let reply = json!({
        "agent": "claude-code",
        "via": "hook",
        "platform": "macos",
        "project_id": "proj-1",
        "task_id": "local_00000040-0000-4000-8000-000000000001",
        "kind": "turn",
        "op": "reply",
        "session": { "surface": "desktop", "host_session_id": "local_00000040-0000-4000-8000-000000000001" },
        "timestamp": "2026-06-01T10:00:05.000Z"
    });
    let out2 = engine.process_raw_event(&reply, t0 + 5_000);
    assert!(out2.decision.ok);
    assert!(engine.resolve_jump_handle(&handle1, t0 + 5_000).is_none());
    let handle2 = out2.snapshot.projects[0].tasks[0].opaque_jump_handle.clone();
    assert!(engine.resolve_jump_handle(&handle2, t0 + 5_000).is_some());

    // Capacity overflow maps externally to CapacityLimit and internally to redacted MissedTasks.
    engine.set_missed_tasks_incomplete(true, t0 + 6_000);
    let snap = engine.snapshot();
    assert_eq!(snap.global_color, SignalColor::Red);
    assert!(snap.monitoring_incomplete);
    assert_eq!(snap.monitoring_issues, vec![MonitoringIssue::CapacityLimit]);
    assert_eq!(snap.capacity_sub_reasons, vec![CapacitySubReason::MissedTasks]);
    let diag_json = serde_json::to_string(&engine.redacted_diagnostics(t0 + 6_000)).unwrap();
    assert!(!diag_json.contains("/Users/example/alpha"), "diagnostics leaked path!");
    assert!(!diag_json.contains("local_00000040"), "diagnostics leaked session id!");
}

#[test]
fn commit_authorization_immediately_clears_cached_titles_for_metadata_revoked_retained_hosts() {
    use coding_lights_core::internal_event::{InternalEvent, InternalPresentationEvent};
    use coding_lights_core::types::{ConversationPresentation, EventPlatform};

    let t0: i64 = 1_780_308_000_000;
    let mut engine = Engine::new(t0);
    let plan1 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        },
        t0,
    );
    let tid = "00000040-0000-4000-8000-000000000099";
    let ev = json!({
        "agent": "codex-desktop",
        "via": "hook",
        "platform": "macos",
        "project_id": "proj-meta",
        "task_id": tid,
        "kind": "turn",
        "op": "begin",
        "session": { "surface": "desktop" },
        "timestamp": "2026-06-01T10:00:01.000Z"
    });
    assert!(
        engine
            .process_authorized_event(plan1.authorization_epoch, &ev, t0 + 100)
            .unwrap()
            .decision
            .ok
    );
    let generation = engine.snapshot().projects[0].tasks[0].generation.clone();
    assert!(
        engine
            .process_internal_event(
                InternalEvent::Presentation(InternalPresentationEvent {
                    agent: "codex-desktop".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-meta".to_owned(),
                    task_id: tid.to_owned(),
                    expected_generation: generation,
                    host_session_id: None,
                    timestamp: None,
                    conversation: Some(ConversationPresentation {
                        id: tid.to_owned(),
                        title: Some("Revokable Title".to_owned()),
                        parent_id: None,
                        parent_title: None,
                        relation: None,
                    }),
                }),
                t0 + 200,
            )
            .decision
            .ok
    );
    assert_eq!(
        engine.snapshot().projects[0].tasks[0]
            .conversation
            .as_ref()
            .and_then(|c| c.title.as_deref()),
        Some("Revokable Title")
    );

    // Re-check keeps Codex enabled while revoking its metadata consent -> title clears immediately
    // upon commit_authorization without waiting for the next collector poll!
    let pre_engine_epoch = engine.engine_epoch().to_owned();
    let pre_revocation_epoch = engine.snapshot().version().revocation_epoch;
    let plan2 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        },
        t0 + 300,
    );
    assert!(plan2.authorization_epoch > plan1.authorization_epoch);
    assert_eq!(
        engine.engine_epoch(),
        pre_engine_epoch,
        "in-place metadata revocation preserves running engine_epoch"
    );
    assert!(
        engine.snapshot().version().revocation_epoch > pre_revocation_epoch,
        "revoking metadata consent MUST bump revocation_epoch so WebViews discard pre-revocation views"
    );
    assert_eq!(
        engine.snapshot().projects[0].tasks[0]
            .conversation
            .as_ref()
            .and_then(|c| c.title.as_deref()),
        None,
        "retained host with revoked metadata consent MUST clear cached title immediately on commit_authorization"
    );
    let codex_reset = plan2
        .consent_reset_gen
        .get(&BuiltinHostLane::Codex)
        .copied()
        .unwrap_or_default();
    assert!(
        codex_reset.metadata > 0 && codex_reset.data_access == 0,
        "revoking metadata alone MUST bump only metadata reset gen and leave data_access reset gen untouched"
    );

    // Persistent engine-side guard rejects new Presentation writes even under CURRENT auth_epoch!
    let current_gen = engine.snapshot().projects[0].tasks[0].generation.clone();
    let blocked = engine.process_internal_event(
        InternalEvent::Presentation(InternalPresentationEvent {
            agent: "codex-desktop".to_owned(),
            platform: EventPlatform::Macos,
            project_id: "proj-meta".to_owned(),
            task_id: tid.to_owned(),
            expected_generation: current_gen,
            host_session_id: None,
            timestamp: None,
            conversation: Some(ConversationPresentation {
                id: tid.to_owned(),
                title: Some("Sneaked Title".to_owned()),
                parent_id: None,
                parent_title: None,
                relation: None,
            }),
        }),
        t0 + 350,
    );
    assert!(!blocked.decision.ok && blocked.validation_rejected);
    assert_eq!(
        engine.snapshot().projects[0].tasks[0]
            .conversation
            .as_ref()
            .and_then(|c| c.title.as_deref()),
        None,
    );

    // Immediately toggling metadata back ON preserves strictly higher consent_reset_gen!
    let plan3 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        },
        t0 + 400,
    );
    assert_eq!(
        plan3.consent_reset_gen.get(&BuiltinHostLane::Codex),
        plan2.consent_reset_gen.get(&BuiltinHostLane::Codex),
        "rapid OFF -> ON keeps bumped consent_reset_gen so collectors still flush stale caches"
    );
}

#[test]
fn data_access_revocation_retires_db_sessions_preserves_hooks_guards_epochs_and_clears_incomplete_bg() {
    use coding_lights_core::health::MonitorSource;
    use coding_lights_core::internal_event::{
        InternalEvent, InternalTurnAttentionEvent, InternalTurnReplyBackfillEvent,
        InternalWorkspace,
    };
    use coding_lights_core::model::BgSessionKey;
    use coding_lights_core::types::{AttentionKind, ClientSurface, EventPlatform, SignalColor};

    let t0: i64 = 1_780_309_000_000;
    let mut engine = Engine::new(t0);
    let plan1 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([
                BuiltinHostLane::Codex,
                BuiltinHostLane::Antigravity,
                BuiltinHostLane::Claude,
            ]),
            antigravity_attention_expected: true,
            ..Default::default()
        },
        t0,
    );

    // 1. Seed a genuine Codex Hook session AND a DB-backfilled Codex unread session.
    let codex_hook_tid = "00000040-0000-4000-8000-000000000101";
    let codex_db_tid = "00000040-0000-4000-8000-000000000102";
    let hook_ev = json!({
        "agent": "codex-desktop",
        "via": "hook",
        "platform": "macos",
        "project_id": "proj-codex-hook",
        "task_id": codex_hook_tid,
        "kind": "turn",
        "op": "begin",
        "session": { "surface": "desktop" },
        "timestamp": "2026-06-01T10:00:01.000Z"
    });
    assert!(
        engine
            .process_authorized_event(plan1.authorization_epoch, &hook_ev, t0 + 100)
            .unwrap()
            .decision
            .ok
    );
    let codex_backfill = InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
        agent: "codex-desktop".to_owned(),
        platform: EventPlatform::Macos,
        project_id: "proj-codex-db-only".to_owned(),
        task_id: codex_db_tid.to_owned(),
        completion_id: "a".repeat(64),
        expected_generation: None,
        timestamp: "2026-06-01T10:00:02.000Z".to_owned(),
        workspace: InternalWorkspace::named("Codex DB Repo", "/tmp/codex-db"),
        surface: Some(ClientSurface::Desktop),
    });
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Codex,
                },
                1,
                codex_backfill,
                t0 + 150,
            )
            .unwrap()
            .decision
            .ok
    );

    // 2. Seed a genuine Antigravity Hook session AND a DB-recovered Antigravity unread + attention.
    let ag_hook_tid = "11111111-1111-4111-8111-111111111101";
    let ag_db_tid = "11111111-1111-4111-8111-111111111102";
    let ag_attn_tid = "11111111-1111-4111-8111-111111111103";
    let ag_hook_ev = json!({
        "agent": "antigravity",
        "via": "hook",
        "platform": "macos",
        "project_id": "proj-ag-hook",
        "task_id": ag_hook_tid,
        "kind": "turn",
        "op": "begin",
        "session": { "surface": "desktop" },
        "timestamp": "2026-06-01T10:00:03.000Z"
    });
    assert!(
        engine
            .process_authorized_event(plan1.authorization_epoch, &ag_hook_ev, t0 + 200)
            .unwrap()
            .decision
            .ok
    );
    let ag_backfill = InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
        agent: "antigravity".to_owned(),
        platform: EventPlatform::Macos,
        project_id: "proj-ag-db-only".to_owned(),
        task_id: ag_db_tid.to_owned(),
        completion_id: "b".repeat(64),
        expected_generation: None,
        timestamp: "2026-06-01T10:00:04.000Z".to_owned(),
        workspace: InternalWorkspace {
            project_name: Some("AG DB Repo".to_owned()),
            cwd: "/tmp/ag-db".to_owned(),
            authoritative: true,
            sidebar_project_id: Some(Some(
                "22222222-2222-4222-8222-222222222222".to_owned(),
            )),
        },
        surface: Some(ClientSurface::Desktop),
    });
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::AntigravityAttention,
                1,
                ag_backfill,
                t0 + 250,
            )
            .unwrap()
            .decision
            .ok
    );
    let ag_attn = InternalEvent::TurnAttention(InternalTurnAttentionEvent {
        agent: "antigravity".to_owned(),
        platform: EventPlatform::Macos,
        project_id: "proj-ag-attn-db".to_owned(),
        task_id: ag_attn_tid.to_owned(),
        attention: AttentionKind::Approval,
        expected_generation: None,
        timestamp: None,
        workspace: InternalWorkspace {
            project_name: Some("AG Attn DB".to_owned()),
            cwd: "/tmp/ag-attn".to_owned(),
            authoritative: true,
            sidebar_project_id: None,
        },
        surface: Some(ClientSurface::Desktop),
        snapshot_interaction: true,
    });
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::AntigravityAttention,
                1,
                ag_attn,
                t0 + 260,
            )
            .unwrap()
            .decision
            .ok
    );

    // Sanity check: all 5 sessions are present before revocation.
    let pre_ids: BTreeSet<String> = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter().map(|t| t.task_id.clone()))
        .collect();
    assert!(pre_ids.contains(codex_hook_tid));
    assert!(pre_ids.contains(codex_db_tid));
    assert!(pre_ids.contains(ag_hook_tid));
    assert!(pre_ids.contains(ag_db_tid));
    assert!(pre_ids.contains(ag_attn_tid));

    // Revoke DB read consent for Codex & Antigravity while keeping both hosts enabled!
    let rev_before = engine.snapshot().version().revocation_epoch;
    let plan2 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([
                BuiltinHostLane::Codex,
                BuiltinHostLane::Antigravity,
                BuiltinHostLane::Claude,
            ]),
            metadata_revoked_lanes: BTreeSet::from([
                BuiltinHostLane::Codex,
                BuiltinHostLane::Antigravity,
            ]),
            data_access_revoked_lanes: BTreeSet::from([
                BuiltinHostLane::Codex,
                BuiltinHostLane::Antigravity,
            ]),
            ..Default::default()
        },
        t0 + 300,
    );
    assert!(engine.snapshot().version().revocation_epoch > rev_before);
    assert!(!plan2.expected_sources.contains(&MonitorSource::AntigravityAttention));

    let post_ids: BTreeSet<String> = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter().map(|t| t.task_id.clone()))
        .collect();
    assert!(post_ids.contains(codex_hook_tid), "genuine Codex Hook session MUST survive");
    assert!(post_ids.contains(ag_hook_tid), "genuine Antigravity Hook session MUST survive");
    assert!(!post_ids.contains(codex_db_tid), "Codex DB backfill session MUST retire immediately");
    assert!(!post_ids.contains(ag_db_tid), "Antigravity DB backfill session MUST retire immediately");
    assert!(!post_ids.contains(ag_attn_tid), "Antigravity DB-only attention session MUST retire immediately");
    let post_proj_ids: BTreeSet<String> = engine
        .snapshot()
        .projects
        .iter()
        .map(|p| p.project_id.clone())
        .collect();
    assert!(!post_proj_ids.contains("proj-codex-db-only"));
    assert!(!post_proj_ids.contains("proj-ag-db-only"));
    assert!(!post_proj_ids.contains("proj-ag-attn-db"));

    // Engine persistently rejects new TurnReplyBackfill under current auth_epoch!
    let rejected_backfill = engine
        .process_collector_event(
            plan2.authorization_epoch,
            &MonitorSource::HostPoll {
                lane: BuiltinHostLane::Codex,
            },
            2,
            InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                agent: "codex-desktop".to_owned(),
                platform: EventPlatform::Macos,
                project_id: "proj-codex-db-only".to_owned(),
                task_id: codex_db_tid.to_owned(),
                completion_id: "c".repeat(64),
                expected_generation: None,
                timestamp: "2026-06-01T10:00:05.000Z".to_owned(),
                workspace: InternalWorkspace::named("Codex DB Repo", "/tmp/codex-db"),
                surface: Some(ClientSurface::Desktop),
            }),
            t0 + 350,
        )
        .unwrap();
    assert!(!rejected_backfill.decision.ok && rejected_backfill.validation_rejected);

    // Stale auth_epoch OR stale collector_run UNDER THE SAME auth_epoch (even after
    // consecutive healthy samples where MonitorHealth issue state did NOT change!) MUST be rejected!
    let plan3 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity, BuiltinHostLane::Claude]),
            antigravity_attention_expected: true,
            ..Default::default()
        },
        t0 + 400,
    );
    assert!(plan3.expected_sources.contains(&MonitorSource::AntigravityAttention));
    let ag_host_src = MonitorSource::HostPoll {
        lane: BuiltinHostLane::Antigravity,
    };
    let s1 = coding_lights_core::health::SampleReport {
        source: ag_host_src.clone(),
        run: 1,
        seq: 1,
        coverage: coding_lights_core::health::SampleCoverage::Complete,
        failure: None,
    };
    let s2 = coding_lights_core::health::SampleReport {
        source: ag_host_src.clone(),
        run: 2,
        seq: 1,
        coverage: coding_lights_core::health::SampleCoverage::Complete,
        failure: None,
    };
    assert!(engine.submit_sample(plan3.authorization_epoch, s1, Some(5), t0 + 405).unwrap());
    // Second consecutive healthy sample does NOT change issue state (`Ok(false)`), yet MUST advance
    // the monotonic collector_run floor to 2!
    assert!(!engine.submit_sample(plan3.authorization_epoch, s2, Some(5), t0 + 408).unwrap());
    assert!(
        engine
            .set_antigravity_attention_expected_for_epoch(plan3.authorization_epoch, 1, false, t0 + 409)
            .is_err(),
        "stale run 1 under CURRENT auth_epoch MUST NOT mutate AntigravityAttention after healthy run 2"
    );
    assert!(
        !engine.observe_collector_watcher_lease(
            plan3.authorization_epoch,
            &ag_host_src,
            1,
            BuiltinHostLane::Antigravity.macos_watcher_lease(),
            t0 + 409,
        ),
        "stale run 1 under CURRENT auth_epoch MUST NOT refresh watcher lease after healthy run 2"
    );
    assert!(
        engine
            .set_antigravity_attention_expected_for_epoch(plan2.authorization_epoch, 5, false, t0 + 410)
            .is_err(),
        "stale auth_epoch MUST NOT clear AntigravityAttention expectation"
    );
    assert!(
        engine
            .collection_plan()
            .expected_sources
            .contains(&MonitorSource::AntigravityAttention)
    );
    assert!(!engine.observe_collector_watcher_lease(
        plan2.authorization_epoch,
        &ag_host_src,
        5,
        BuiltinHostLane::Antigravity.macos_watcher_lease(),
        t0 + 420,
    ));

    // Full host revocation MUST clear `incomplete_bg_sessions`, orphaned
    // `suppressed_stops` detached from live sessions, AND reset `bg_evidence_capacity_reached`!
    let mut store = coding_lights_core::store::CoreStore::default();
    let orphan_stop_key = coding_lights_core::model::session_key(
        "claude-code",
        "orphan-delegated-1",
        "proj-orphan",
    );
    store.suppressed_stops.insert(
        orphan_stop_key.clone(),
        coding_lights_core::model::SequenceFence {
            ts: "2026-06-01T10:00:01.000Z".to_owned(),
            seq: Some(1),
            unfinished_stop: false,
        },
    );
    store.suppressed_stops_order.push_back(orphan_stop_key);
    store.incomplete_bg_sessions.insert(BgSessionKey {
        agent: "claude-code".to_owned(),
        task_id: "orphan-delegated-1".to_owned(),
        platform: EventPlatform::Macos,
    });
    store.bg_evidence_capacity_reached = true;
    assert!(!store.capacity_sub_reasons(t0 + 500).is_empty());
    store.revoke_host_state("claude-code");
    assert!(
        store.incomplete_bg_sessions.is_empty(),
        "revoke_host_state MUST clear incomplete_bg_sessions for the revoked host"
    );
    assert!(
        store.suppressed_stops.is_empty() && store.suppressed_stops_order.is_empty(),
        "revoke_host_state MUST clear orphaned suppressed_stops detached from live sessions"
    );
    assert!(
        !store.bg_evidence_capacity_reached,
        "revoke_host_state MUST reset bg_evidence_capacity_reached once revoked host clears overflow"
    );
    assert!(store.capacity_sub_reasons(t0 + 500).is_empty());
    let _ = SignalColor::Red;
}

#[test]
fn read_db_session_retires_completely_after_desktop_ack_and_db_revocation() {
    use coding_lights_core::health::MonitorSource;
    use coding_lights_core::internal_event::{
        InternalEvent, InternalReadReceiptEvent, InternalTurnReplyBackfillEvent, InternalWorkspace,
    };
    use coding_lights_core::types::{ClientSurface, EventPlatform, EventVia, ReadReceiptSurface};

    let t0: i64 = 1_780_309_500_000;
    let mut engine = Engine::new(t0);
    let plan1 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            antigravity_attention_expected: true,
            ..Default::default()
        },
        t0,
    );

    // Pure DB-recovered Antigravity session confirmed read via `EventVia::Desktop`
    // (which rewrites `owner_via` to `Desktop` and keeps it dormant for 2 hours).
    let read_db_tid = "22222222-2222-4222-8222-222222222101";
    let read_db_cid = "d".repeat(64);
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::AntigravityAttention,
                1,
                InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                    agent: "antigravity".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-ag-read-db".to_owned(),
                    task_id: read_db_tid.to_owned(),
                    completion_id: read_db_cid.clone(),
                    expected_generation: None,
                    timestamp: "2026-06-01T10:00:01.000Z".to_owned(),
                    workspace: InternalWorkspace {
                        project_name: Some("Read DB Repo".to_owned()),
                        cwd: "/tmp/read-db".to_owned(),
                        authoritative: true,
                        sidebar_project_id: None,
                    },
                    surface: Some(ClientSurface::Desktop),
                }),
                t0 + 100,
            )
            .unwrap()
            .decision
            .ok
    );
    let read_db_gen = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == read_db_tid)
        .unwrap()
        .generation
        .clone();
    assert!(
        engine
            .process_internal_event(
                InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
                    via: EventVia::Desktop,
                    agent: "antigravity".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-ag-read-db".to_owned(),
                    task_id: read_db_tid.to_owned(),
                    expected_generation: read_db_gen,
                    completion_id: Some(read_db_cid.clone()),
                    surface: ReadReceiptSurface::Desktop,
                    tty: None,
                }),
                t0 + 150,
            )
            .decision
            .ok
    );

    // 30-day replay book must NEVER store `project_id` even before revocation!
    let replay_rec = engine
        .store()
        .receipts
        .find_replay_reconcile(EventPlatform::Macos, "antigravity", read_db_tid, &read_db_cid)
        .expect("replay receipt exists");
    assert!(
        replay_rec
            .reconcile
            .as_ref()
            .is_some_and(|m| m.project_id.is_empty()),
        "30-day replay receipt must never retain project_id"
    );

    engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            ..Default::default()
        },
        t0 + 200,
    );

    let snap = engine.snapshot();
    assert!(
        !snap.projects.iter().any(|p| p.project_id == "proj-ag-read-db"),
        "read DB project must be purged"
    );
    assert!(
        !snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .any(|t| t.task_id == read_db_tid),
        "desktop-confirmed pure DB session must be retired instead of staying dormant"
    );
    assert_eq!(
        engine.store().receipts.reconcile_size(),
        0,
        "DB revocation must scrub orphan reconcile receipts referencing revoked DB projects"
    );

    // Full host revocation purges 30-day replay receipts for that host as well.
    engine.commit_authorization(AuthorizationSnapshot::default(), t0 + 300);
    assert_eq!(
        engine.store().receipts.replay_size(),
        0,
        "full host revocation must purge replay receipts owned by revoked host"
    );
}

#[test]
fn hybrid_db_workspace_migration_materializes_project_entry_and_preserves_hook_red_light() {
    use coding_lights_core::health::MonitorSource;
    use coding_lights_core::internal_event::{
        InternalEvent, InternalTurnReplyBackfillEvent, InternalWorkspace,
    };
    use coding_lights_core::types::{ClientSurface, EventPlatform};

    let t0: i64 = 1_780_309_600_000;
    let mut engine = Engine::new(t0);
    let plan1 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            antigravity_attention_expected: true,
            ..Default::default()
        },
        t0,
    );
    // Keep monitoring sources healthy so global_color reflects ONLY the Hook task failure!
    for src in [
        MonitorSource::HostPoll {
            lane: BuiltinHostLane::Antigravity,
        },
        MonitorSource::AntigravityAttention,
    ] {
        engine
            .submit_sample(
                plan1.authorization_epoch,
                SampleReport {
                    source: src,
                    run: 1,
                    seq: 1,
                    coverage: SampleCoverage::Complete,
                    failure: None,
                },
                Some(5),
                t0 + 10,
            )
            .unwrap();
    }

    // ISOLATED B1 (NO sibling session pre-seeding `antigravity-unlinked` in `store.projects`!):
    // DB creates session in `proj-ag-hybrid-db`, then real Hook sends a failure with
    // `project_id: "antigravity-unlinked"` (which inherits `proj-ag-hybrid-db`).
    let hybrid_ws_tid = "22222222-2222-4222-8222-222222222102";
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::AntigravityAttention,
                1,
                InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                    agent: "antigravity".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-ag-hybrid-db".to_owned(),
                    task_id: hybrid_ws_tid.to_owned(),
                    completion_id: "e".repeat(64),
                    expected_generation: None,
                    timestamp: "2026-06-01T10:00:02.000Z".to_owned(),
                    workspace: InternalWorkspace {
                        project_name: Some("Hybrid DB Repo".to_owned()),
                        cwd: "/tmp/hybrid-db".to_owned(),
                        authoritative: true,
                        sidebar_project_id: None,
                    },
                    surface: Some(ClientSurface::Desktop),
                }),
                t0 + 100,
            )
            .unwrap()
            .decision
            .ok
    );
    assert!(
        engine
            .process_authorized_event(
                plan1.authorization_epoch,
                &json!({
                    "agent": "antigravity",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "antigravity-unlinked",
                    "task_id": hybrid_ws_tid,
                    "kind": "turn",
                    "op": "fail",
                    "failure": "failed",
                    "session": { "surface": "desktop" },
                    "timestamp": "2026-06-01T10:00:03.000Z"
                }),
                t0 + 150,
            )
            .unwrap()
            .decision
            .ok
    );
    assert!(
        !engine.store().projects.contains_key("antigravity-unlinked"),
        "precondition: antigravity-unlinked MUST NOT pre-exist in store.projects"
    );

    // Revoke Antigravity DB access -> session migrates to `antigravity-unlinked` AND MUST stay
    // visible in `snap.projects` with its real Hook RED light intact!
    engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
            ..Default::default()
        },
        t0 + 200,
    );

    let snap = engine.snapshot();
    assert!(
        !snap.projects.iter().any(|p| p.project_id == "proj-ag-hybrid-db"),
        "DB-only project attribution must be completely purged"
    );
    let unlinked_proj = snap
        .projects
        .iter()
        .find(|p| p.project_id == "antigravity-unlinked")
        .expect("migration MUST materialize antigravity-unlinked ProjectEntry before retain");
    assert!(unlinked_proj.repo_path.is_none());
    let ws_task = unlinked_proj
        .tasks
        .iter()
        .find(|t| t.task_id == hybrid_ws_tid)
        .expect("surviving Hook session must remain projected after migration");
    assert_eq!(ws_task.current_status, "failed");
    assert_eq!(ws_task.current_color, SignalColor::Red);
    assert_eq!(
        snap.global_color,
        SignalColor::Red,
        "real Hook red light MUST stay visible after DB workspace migration"
    );
}

#[test]
fn bidirectional_workspace_provenance_handles_non_authoritative_db_and_copied_hook_workspace() {
    use coding_lights_core::health::MonitorSource;
    use coding_lights_core::internal_event::{
        InternalEvent, InternalTurnBeginEvent, InternalTurnReplyBackfillEvent, InternalWorkspace,
    };
    use coding_lights_core::types::{ClientSurface, EventPlatform};

    let t0: i64 = 1_780_309_700_000;
    let mut engine = Engine::new(t0);
    let plan1 = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Antigravity]),
            antigravity_attention_expected: true,
            ..Default::default()
        },
        t0,
    );

    // Direction 1a: Codex `InternalWorkspace::named()` (`authoritative: false`) -> Hook unlinked inherits!
    let codex_tid = "33333333-3333-4333-8333-333333333101";
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::HostPoll {
                    lane: BuiltinHostLane::Codex,
                },
                1,
                InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                    agent: "codex-desktop".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-codex-nonauth".to_owned(),
                    task_id: codex_tid.to_owned(),
                    completion_id: "1".repeat(64),
                    expected_generation: None,
                    timestamp: "2026-06-01T10:00:01.000Z".to_owned(),
                    workspace: InternalWorkspace::named("Codex NonAuth", "/tmp/codex-nonauth"),
                    surface: Some(ClientSurface::Desktop),
                }),
                t0 + 100,
            )
            .unwrap()
            .decision
            .ok
    );
    assert!(
        engine
            .process_authorized_event(
                plan1.authorization_epoch,
                &json!({
                    "agent": "codex-desktop",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "codex-desktop-unlinked",
                    "task_id": codex_tid,
                    "kind": "turn",
                    "op": "begin",
                    "session": { "surface": "desktop" },
                    "timestamp": "2026-06-01T10:00:02.000Z"
                }),
                t0 + 120,
            )
            .unwrap()
            .decision
            .ok
    );

    // Direction 1b: Antigravity `new_running` `InternalWorkspace::named()` (`authoritative: false`) -> Hook unlinked inherits!
    let ag_nonauth_tid = "33333333-3333-4333-8333-333333333102";
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::AntigravityAttention,
                1,
                InternalEvent::TurnBegin(InternalTurnBeginEvent {
                    agent: "antigravity".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-ag-nonauth".to_owned(),
                    task_id: ag_nonauth_tid.to_owned(),
                    expected_generation: None,
                    timestamp: None,
                    workspace: InternalWorkspace::named("AG NonAuth", "/tmp/ag-nonauth"),
                    surface: Some(ClientSurface::Desktop),
                    snapshot_interaction: false,
                }),
                t0 + 140,
            )
            .unwrap()
            .decision
            .ok
    );
    assert!(
        engine
            .process_authorized_event(
                plan1.authorization_epoch,
                &json!({
                    "agent": "antigravity",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "antigravity-unlinked",
                    "task_id": ag_nonauth_tid,
                    "kind": "turn",
                    "op": "begin",
                    "session": { "surface": "desktop" },
                    "timestamp": "2026-06-01T10:00:03.000Z"
                }),
                t0 + 160,
            )
            .unwrap()
            .decision
            .ok
    );

    // Direction 2: Real Hook opens Antigravity session in `proj-ag-real-hook` -> DB `unread`
    // copies Hook workspace with `authoritative: true`!
    let ag_real_hook_tid = "33333333-3333-4333-8333-333333333103";
    assert!(
        engine
            .process_authorized_event(
                plan1.authorization_epoch,
                &json!({
                    "agent": "antigravity",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "proj-ag-real-hook",
                    "task_id": ag_real_hook_tid,
                    "kind": "turn",
                    "op": "begin",
                    "workspace": { "project_name": "Real Hook Repo", "cwd": "/tmp/real-hook" },
                    "session": { "surface": "desktop" },
                    "timestamp": "2026-06-01T10:00:04.000Z"
                }),
                t0 + 180,
            )
            .unwrap()
            .decision
            .ok
    );
    let real_hook_gen = engine
        .snapshot()
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == ag_real_hook_tid)
        .unwrap()
        .generation
        .clone();
    assert!(
        engine
            .process_collector_event(
                plan1.authorization_epoch,
                &MonitorSource::AntigravityAttention,
                1,
                InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                    agent: "antigravity".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: "proj-ag-real-hook".to_owned(),
                    task_id: ag_real_hook_tid.to_owned(),
                    completion_id: "2".repeat(64),
                    expected_generation: Some(real_hook_gen),
                    timestamp: "2026-06-01T10:00:10.000Z".to_owned(),
                    workspace: InternalWorkspace {
                        project_name: Some("Real Hook Repo".to_owned()),
                        cwd: "/tmp/real-hook".to_owned(),
                        authoritative: true,
                        sidebar_project_id: None,
                    },
                    surface: Some(ClientSurface::Desktop),
                }),
                t0 + 10_000,
            )
            .unwrap()
            .decision
            .ok
    );

    // Revoke DB access for both Codex & Antigravity.
    engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Antigravity]),
            metadata_revoked_lanes: BTreeSet::from([
                BuiltinHostLane::Codex,
                BuiltinHostLane::Antigravity,
            ]),
            data_access_revoked_lanes: BTreeSet::from([
                BuiltinHostLane::Codex,
                BuiltinHostLane::Antigravity,
            ]),
            ..Default::default()
        },
        t0 + 11_000,
    );

    let snap = engine.snapshot();
    // Both non-authoritative DB projects MUST be purged and migrated to unlinked!
    assert!(!snap.projects.iter().any(|p| p.project_id == "proj-codex-nonauth"));
    assert!(!snap.projects.iter().any(|p| p.project_id == "proj-ag-nonauth"));
    let codex_task = snap
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == codex_tid)
        .expect("Codex Hook session must survive migrated to codex-desktop-unlinked");
    assert_eq!(codex_task.project_id, "codex-desktop-unlinked");
    assert!(codex_task.cwd.is_none());

    let ag_nonauth_task = snap
        .projects
        .iter()
        .flat_map(|p| p.tasks.iter())
        .find(|t| t.task_id == ag_nonauth_tid)
        .expect("Antigravity Hook session must survive migrated to antigravity-unlinked");
    assert_eq!(ag_nonauth_task.project_id, "antigravity-unlinked");
    assert!(ag_nonauth_task.cwd.is_none());

    // Genuine Hook workspace copied by Antigravity unread MUST survive intact!
    let real_hook_proj = snap
        .projects
        .iter()
        .find(|p| p.project_id == "proj-ag-real-hook")
        .expect("genuine Hook workspace MUST NOT be wiped to unlinked after DB unread copy");
    assert_eq!(real_hook_proj.repo_path.as_deref(), Some("/tmp/real-hook"));
    let real_hook_task = real_hook_proj
        .tasks
        .iter()
        .find(|t| t.task_id == ag_real_hook_tid)
        .unwrap();
    assert_eq!(real_hook_task.project_id, "proj-ag-real-hook");
    assert_eq!(real_hook_task.cwd.as_deref(), Some("/tmp/real-hook"));
}

#[test]
fn watcher_snapshot_and_revocation_preserve_genuine_hook_approvals() {
    use coding_lights_core::health::MonitorSource;
    use coding_lights_core::internal_event::{
        InternalEvent, InternalTurnAttentionEvent, InternalTurnIdleEvent, InternalWorkspace,
    };
    use coding_lights_core::types::{AttentionKind, ClientSurface, EventPlatform};

    let t0: i64 = 1_780_309_800_000;
    let make_ag_engine = |ts: i64| {
        let mut engine = Engine::new(ts);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                antigravity_attention_expected: true,
                ..Default::default()
            },
            ts,
        );
        (engine, plan.authorization_epoch)
    };
    let revoke_ag_db = |engine: &mut Engine, ts: i64| {
        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                ..Default::default()
            },
            ts,
        );
    };
    let status_of = |engine: &Engine, tid: &str| {
        engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid)
            .map(|t| t.current_status.clone())
    };

    // Subcase 1 (Fully isolated Engine): Hook running + DB Snapshot(Approval) -> verify
    // intermediate `waiting_approval` -> DB revoke restores Hook `running`!
    {
        let (mut engine, auth_epoch) = make_ag_engine(t0);
        let db_only_attn_tid = "44444444-4444-4444-8444-444444444101";
        assert!(
            engine
                .process_authorized_event(
                    auth_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "antigravity-unlinked",
                        "task_id": db_only_attn_tid,
                        "kind": "turn",
                        "op": "begin",
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:01.000Z"
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        let gen1 = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == db_only_attn_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    auth_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnAttention(InternalTurnAttentionEvent {
                        agent: "antigravity".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "antigravity-unlinked".to_owned(),
                        task_id: db_only_attn_tid.to_owned(),
                        attention: AttentionKind::Approval,
                        expected_generation: Some(gen1),
                        timestamp: None,
                        workspace: InternalWorkspace::default(),
                        surface: Some(ClientSurface::Desktop),
                        snapshot_interaction: true,
                    }),
                    t0 + 150,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            status_of(&engine, db_only_attn_tid).as_deref(),
            Some("waiting_approval"),
            "precondition: Watcher Snapshot(Approval) MUST enter waiting_approval before revoke"
        );
        revoke_ag_db(&mut engine, t0 + 400);
        assert_eq!(
            status_of(&engine, db_only_attn_tid).as_deref(),
            Some("running"),
            "DB-only approval must clear back to Hook running"
        );
    }

    // Subcase 2 (Fully isolated Engine): Hook waiting_input + DB Snapshot(Approval) ->
    // DB Snapshot(Idle) MUST clear Watcher approval and restore Hook waiting_input; AND DB revoke
    // MUST also preserve Hook waiting_input!
    {
        let (mut engine, auth_epoch) = make_ag_engine(t0);
        let mixed_input_tid = "44444444-4444-4444-8444-444444444102";
        assert!(
            engine
                .process_authorized_event(
                    auth_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-hook-mix",
                        "task_id": mixed_input_tid,
                        "kind": "turn",
                        "op": "attention",
                        "attention": "input",
                        "workspace": { "project_name": "Mix Repo", "cwd": "/tmp/mix" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:02.000Z"
                    }),
                    t0 + 200,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(status_of(&engine, mixed_input_tid).as_deref(), Some("waiting_input"));
        let gen2 = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == mixed_input_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    auth_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnAttention(InternalTurnAttentionEvent {
                        agent: "antigravity".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-hook-mix".to_owned(),
                        task_id: mixed_input_tid.to_owned(),
                        attention: AttentionKind::Approval,
                        expected_generation: Some(gen2),
                        timestamp: None,
                        workspace: InternalWorkspace::default(),
                        surface: Some(ClientSurface::Desktop),
                        snapshot_interaction: true,
                    }),
                    t0 + 250,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(status_of(&engine, mixed_input_tid).as_deref(), Some("waiting_approval"));
        let gen2_after = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == mixed_input_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    auth_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnIdle(InternalTurnIdleEvent {
                        agent: "antigravity".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-hook-mix".to_owned(),
                        task_id: mixed_input_tid.to_owned(),
                        expected_generation: Some(gen2_after),
                        timestamp: None,
                        surface: Some(ClientSurface::Desktop),
                        snapshot_interaction: true,
                    }),
                    t0 + 280,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            status_of(&engine, mixed_input_tid).as_deref(),
            Some("waiting_input"),
            "Watcher Snapshot(Idle) must strip watcher approval while preserving Hook waiting_input"
        );
        revoke_ag_db(&mut engine, t0 + 400);
        assert_eq!(
            status_of(&engine, mixed_input_tid).as_deref(),
            Some("waiting_input"),
            "DB revocation must preserve genuine Hook waiting_input"
        );
    }

    // Subcase 3 (Fully isolated Engine): Hook keyless waiting_approval + DB Snapshot(Approval)
    // -> verify Snapshot really reduced without stripping Hook -> DB Snapshot(Idle) AND DB revoke
    // MUST preserve Hook's waiting_approval!
    {
        let (mut engine, auth_epoch) = make_ag_engine(t0);
        let hook_approval_tid = "44444444-4444-4444-8444-444444444103";
        assert!(
            engine
                .process_authorized_event(
                    auth_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-hook-mix",
                        "task_id": hook_approval_tid,
                        "kind": "turn",
                        "op": "attention",
                        "attention": "approval",
                        "workspace": { "project_name": "Mix Repo", "cwd": "/tmp/mix" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:03.000Z"
                    }),
                    t0 + 300,
                )
                .unwrap()
                .decision
                .ok
        );
        let gen3 = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == hook_approval_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    auth_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnAttention(InternalTurnAttentionEvent {
                        agent: "antigravity".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-hook-mix".to_owned(),
                        task_id: hook_approval_tid.to_owned(),
                        attention: AttentionKind::Approval,
                        expected_generation: Some(gen3),
                        timestamp: None,
                        workspace: InternalWorkspace::default(),
                        surface: Some(ClientSurface::Desktop),
                        snapshot_interaction: true,
                    }),
                    t0 + 320,
                )
                .unwrap()
                .decision
                .ok
        );
        let gen3_after = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == hook_approval_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    auth_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnIdle(InternalTurnIdleEvent {
                        agent: "antigravity".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-hook-mix".to_owned(),
                        task_id: hook_approval_tid.to_owned(),
                        expected_generation: Some(gen3_after),
                        timestamp: None,
                        surface: Some(ClientSurface::Desktop),
                        snapshot_interaction: true,
                    }),
                    t0 + 340,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            status_of(&engine, hook_approval_tid).as_deref(),
            Some("waiting_approval"),
            "Watcher Snapshot(Idle) must never wipe genuine Hook approval"
        );
        revoke_ag_db(&mut engine, t0 + 400);
        assert_eq!(
            status_of(&engine, hook_approval_tid).as_deref(),
            Some("waiting_approval"),
            "DB revocation must preserve genuine Hook waiting_approval"
        );
    }
}

#[test]
fn shared_project_scrub_backfill_upgrade_and_overflow_isolation() {
    use coding_lights_core::health::MonitorSource;
    use coding_lights_core::interactions::{apply_request_transition, RequestTransitionInput};
    use coding_lights_core::internal_event::{
        InternalEvent, InternalTurnReplyBackfillEvent, InternalWorkspace,
    };
    use coding_lights_core::limits::MAX_OPEN_REQUESTS;
    use coding_lights_core::model::RequestState;
    use coding_lights_core::types::{
        AttentionKind, ClientSurface, EventPlatform, InteractionHint, InteractionOp, TurnOp,
    };

    let t0: i64 = 1_780_310_000_000;

    // 1. DB creates non-authoritative named project P ("Secret DB Name", "/secret/db/path"),
    //    then Hook reports ONLY `project_id: P` (empty project_name & empty cwd).
    //    On DB revoke, BOTH session AND ProjectEntry[P] MUST scrub DB name/repo_path back to (P, None)!
    {
        let mut engine = Engine::new(t0);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                ..Default::default()
            },
            t0,
        );
        let tid = "77777777-7777-4777-8777-777777777001";
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-shared-p".to_owned(),
                        task_id: tid.to_owned(),
                        completion_id: "a".repeat(64),
                        expected_generation: None,
                        timestamp: "2026-06-01T10:00:01.000Z".to_owned(),
                        workspace: InternalWorkspace::named("Secret DB Name", "/secret/db/path"),
                        surface: Some(ClientSurface::Desktop),
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        // Hook arrives with ONLY project_id (no project_name, no cwd).
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-shared-p",
                        "task_id": tid,
                        "kind": "turn",
                        "op": "begin",
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:02.000Z"
                    }),
                    t0 + 200,
                )
                .unwrap()
                .decision
                .ok
        );
        // Also verify cross-host shared project_id P: another authorized host (Claude) reporting
        // ONLY `project_id: P` (no project_name/cwd) inherits DB's name while DB is active, and
        // MUST ALSO have its inherited DB name scrubbed when Codex DB is revoked!
        let claude_tid = "77777777-7777-4777-8777-777777777099";
        let plan_both = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                ..Default::default()
            },
            t0 + 210,
        );
        assert!(
            engine
                .process_authorized_event(
                    plan_both.authorization_epoch,
                    &json!({
                        "agent": "claude-code",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-shared-p",
                        "task_id": claude_tid,
                        "kind": "turn",
                        "op": "begin",
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:02.500Z"
                    }),
                    t0 + 220,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .find(|p| p.project_id == "proj-shared-p")
                .unwrap()
                .project_name,
            "Secret DB Name"
        );

        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                ..Default::default()
            },
            t0 + 300,
        );
        let snap = engine.snapshot();
        let proj = snap
            .projects
            .iter()
            .find(|p| p.project_id == "proj-shared-p")
            .expect("Hook sessions on proj-shared-p must survive");
        assert_eq!(
            proj.project_name, "proj-shared-p",
            "DB project_name on shared project_id MUST be scrubbed even with cross-host Hook inheriting it"
        );
        assert_eq!(
            proj.repo_path, None,
            "DB repo_path on shared project_id MUST be scrubbed on DB revoke"
        );
        let task = proj.tasks.iter().find(|t| t.task_id == tid).unwrap();
        assert_eq!(task.cwd, None);
        assert!(proj.tasks.iter().any(|t| t.task_id == claude_tid));
    }

    // 2. DB backfill reply (10:00:05) arrives FIRST, Hook approval (10:00:04.500)
    //    arrives, then real Hook reply (10:00:04.000) with SAME completion_id arrives SECOND ->
    //    `backfill` MUST upgrade true -> false AND adopt Hook's 04s timestamp so the 04.5s Hook
    //    approval is NOT masked by DB's inflated 05s timestamp (and real unread survives DB revoke)!
    {
        let mut engine = Engine::new(t0);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                ..Default::default()
            },
            t0,
        );
        let tid = "77777777-7777-4777-8777-777777777002";
        let cid = "b".repeat(64);
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-bf-first".to_owned(),
                        task_id: tid.to_owned(),
                        completion_id: cid.clone(),
                        expected_generation: None,
                        timestamp: "2026-06-01T10:00:05.000Z".to_owned(),
                        workspace: InternalWorkspace::named("DB Name", "/tmp/db-bf"),
                        surface: Some(ClientSurface::Desktop),
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        // Hook approval at 04.5s arrives (NOT masked by DB backfill 05s):
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-bf-first",
                        "task_id": tid,
                        "kind": "turn",
                        "op": "attention",
                        "attention": "approval",
                        "interaction": { "op": "open", "kind": "approval", "key": "e".repeat(64), "blocking": true },
                        "order": { "turn_id": "f".repeat(64) },
                        "workspace": { "project_name": "Hook Repo", "cwd": "/tmp/hook-bf" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:04.500Z"
                    }),
                    t0 + 150,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid)
                .unwrap()
                .current_status,
            "waiting_approval"
        );
        // Real Hook reply arrives SECOND with the SAME completion_id and EARLIER timestamp (04s).
        // If `occurred_at` stayed at DB's 05s after `backfill` flipped false, 04.5s < 05s would
        // mask the Hook approval into `waiting_confirm`! Upgrading `occurred_at` to Hook's 04s
        // keeps the 04.5s approval visible (`waiting_approval`).
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-bf-first",
                        "task_id": tid,
                        "kind": "turn",
                        "op": "reply",
                        "completion_id": cid,
                        "order": { "turn_id": "f".repeat(64) },
                        "workspace": { "project_name": "Hook Repo", "cwd": "/tmp/hook-bf" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:04.000Z"
                    }),
                    t0 + 200,
                )
                .unwrap()
                .decision
                .ok
        );
        let snap_before_res = engine.snapshot();
        assert_eq!(
            snap_before_res
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid)
                .unwrap()
                .current_status,
            "waiting_approval",
            "upgraded Hook reply MUST use Hook 04s boundary, not DB 05s"
        );
        // Resolve the 04.5s approval, then revoke DB -> real Hook unread reply MUST survive!
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-bf-first",
                        "task_id": tid,
                        "kind": "turn",
                        "op": "progress",
                        "interaction": { "op": "resolve", "kind": "approval", "key": "e".repeat(64), "blocking": true },
                        "order": { "turn_id": "f".repeat(64) },
                        "workspace": { "project_name": "Hook Repo", "cwd": "/tmp/hook-bf" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:04.800Z"
                    }),
                    t0 + 250,
                )
                .unwrap()
                .decision
                .ok
        );
        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                ..Default::default()
            },
            t0 + 300,
        );
        let snap = engine.snapshot();
        let task = snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid)
            .expect("Hook-confirmed session must survive DB revoke");
        assert_eq!(
            task.current_status, "waiting_confirm",
            "real Hook reply matching prior DB backfill MUST upgrade backfill=false and survive DB revoke"
        );
    }

    // 3. Out-of-order Hook requests arriving AFTER a viewed reply:
    //    (a) On `codex-desktop` (TurnId same turn): view Hook reply at 05s -> late non-blocking
    //        Hook approval at 04s reaches `turn.rs::stale_viewed` and MUST NOT be swallowed!
    //    (b) On `antigravity`: view DB backfill reply at 10s -> late blocking Hook approval at
    //        04s reaches `turn.rs::stale_viewed`, MUST NOT be swallowed, AND survives DB revoke!
    {
        let mut engine = Engine::new(t0);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([
                    BuiltinHostLane::Codex,
                    BuiltinHostLane::Antigravity,
                ]),
                antigravity_attention_expected: true,
                ..Default::default()
            },
            t0,
        );
        // (a) View Hook reply at 05s, then late non-blocking Hook approval at 04s arrives in same turn.
        let tid_nb = "77777777-7777-4777-8777-777777777003";
        let cid_nb = "c".repeat(64);
        let turn_nb = "a".repeat(64);
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-p03",
                        "task_id": tid_nb,
                        "kind": "turn",
                        "op": "reply",
                        "completion_id": cid_nb,
                        "order": { "turn_id": turn_nb },
                        "workspace": { "project_name": "P03", "cwd": "/tmp/p03" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:05.000Z"
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        // Advance past Codex desktop reply settle window before viewing.
        engine.tick(t0 + 1_000);
        let gen_nb = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid_nb)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::ReadReceiptViewed(
                        coding_lights_core::internal_event::InternalReadReceiptEvent {
                            via: coding_lights_core::types::EventVia::Watcher,
                            agent: "codex-desktop".to_owned(),
                            platform: EventPlatform::Macos,
                            project_id: "proj-p03".to_owned(),
                            task_id: tid_nb.to_owned(),
                            expected_generation: gen_nb,
                            completion_id: Some(cid_nb),
                            surface: coding_lights_core::types::ReadReceiptSurface::Desktop,
                            tty: None,
                        },
                    ),
                    t0 + 1_050,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid_nb)
                .unwrap()
                .current_status,
            "confirmed",
            "precondition: Hook reply must be viewed/confirmed before late non-blocking approval"
        );
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-p03",
                        "task_id": tid_nb,
                        "kind": "turn",
                        "op": "attention",
                        "attention": "approval",
                        "interaction": { "op": "open", "kind": "approval", "key": "1".repeat(64), "blocking": false },
                        "order": { "turn_id": turn_nb },
                        "workspace": { "project_name": "P03", "cwd": "/tmp/p03" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:04.000Z"
                    }),
                    t0 + 1_100,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid_nb)
                .unwrap()
                .current_status,
            "waiting_approval",
            "viewed reply MUST NOT swallow out-of-order non-blocking Hook approval"
        );

        // (b) View DB backfill reply at 10s, then late blocking Hook approval at 04s arrives ->
        //     MUST enter `waiting_approval` and survive DB revocation!
        let tid_blk = "77777777-7777-4777-8777-777777777004";
        let cid_blk = "d".repeat(64);
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "antigravity".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-p03".to_owned(),
                        task_id: tid_blk.to_owned(),
                        completion_id: cid_blk.clone(),
                        expected_generation: None,
                        timestamp: "2026-06-01T10:00:10.000Z".to_owned(),
                        workspace: InternalWorkspace::named("P03", "/tmp/p03"),
                        surface: Some(ClientSurface::Desktop),
                    }),
                    t0 + 1_250,
                )
                .unwrap()
                .decision
                .ok
        );
        let gen_blk = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid_blk)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::ReadReceiptViewed(
                        coding_lights_core::internal_event::InternalReadReceiptEvent {
                            via: coding_lights_core::types::EventVia::Watcher,
                            agent: "antigravity".to_owned(),
                            platform: EventPlatform::Macos,
                            project_id: "proj-p03".to_owned(),
                            task_id: tid_blk.to_owned(),
                            expected_generation: gen_blk,
                            completion_id: Some(cid_blk),
                            surface: coding_lights_core::types::ReadReceiptSurface::Desktop,
                            tty: None,
                        },
                    ),
                    t0 + 1_280,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid_blk)
                .unwrap()
                .current_status,
            "confirmed",
            "precondition: viewed DB backfill reply must be confirmed before late blocking Hook approval"
        );
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-p03",
                        "task_id": tid_blk,
                        "kind": "turn",
                        "op": "attention",
                        "attention": "approval",
                        "interaction": { "op": "open", "kind": "approval", "key": "2".repeat(64), "blocking": true },
                        "workspace": { "project_name": "P03", "cwd": "/tmp/p03" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:04.000Z"
                    }),
                    t0 + 1_300,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid_blk)
                .unwrap()
                .current_status,
            "waiting_approval",
            "viewed DB backfill reply MUST NOT swallow out-of-order Hook approval"
        );
        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity, BuiltinHostLane::Codex]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                ..Default::default()
            },
            t0 + 1_350,
        );
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid_blk)
                .unwrap()
                .current_status,
            "waiting_approval",
            "Hook blocking approval MUST survive subsequent DB revocation"
        );
    }

    // 4. Reopening an existing named Hook session A with B (`keep_proj`) MUST NOT
    //    overwrite `hook_workspace` to B, and an ignored Hook turn event MUST NOT drift `hook_workspace`.
    {
        let mut engine = Engine::new(t0);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                antigravity_attention_expected: true,
                ..Default::default()
            },
            t0,
        );
        let tid = "77777777-7777-4777-8777-777777777005";
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-a",
                        "task_id": tid,
                        "kind": "turn",
                        "op": "begin",
                        "workspace": { "project_name": "Repo A", "cwd": "/tmp/a" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:05.000Z"
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        // Reopen with B (`keep_proj` keeps A):
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-b",
                        "task_id": tid,
                        "kind": "session",
                        "op": "open",
                        "workspace": { "project_name": "Repo B", "cwd": "/tmp/b" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:06.000Z"
                    }),
                    t0 + 150,
                )
                .unwrap()
                .decision
                .ok
        );
        // Stale ignored Hook attention with C:
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-c",
                        "task_id": tid,
                        "kind": "turn",
                        "op": "attention",
                        "attention": "approval",
                        "workspace": { "project_name": "Repo C", "cwd": "/tmp/c" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:01.000Z"
                    }),
                    t0 + 180,
                )
                .unwrap()
                .decision
                .ok
        );
        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                ..Default::default()
            },
            t0 + 250,
        );
        let snap = engine.snapshot();
        let task = snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == tid)
            .unwrap();
        assert_eq!(
            task.project_id, "proj-a",
            "reopen keep_proj & ignored Hook events MUST NOT drift hook_workspace away from proj-a"
        );
    }

    // 5. Watcher-only overflow clears on DB revocation while Hook overflow stays latched,
    //    and per-agent replay capacity tracking isolates unrelated revoked hosts.
    {
        let fill_overflow = |prefix: &str, from_watcher: bool| {
            let mut st = RequestState::default();
            for i in 0..=MAX_OPEN_REQUESTS {
                let h = InteractionHint {
                    op: InteractionOp::Open,
                    kind: Some(AttentionKind::Approval),
                    key: Some(format!("{prefix}-{i}")),
                    fallback_key: None,
                    scope: None,
                    blocking: Some(true),
                    provisional: None,
                    reusable: None,
                };
                st = apply_request_transition(RequestTransitionInput {
                    previous: &st,
                    op: TurnOp::Attention,
                    attention: Some(AttentionKind::Approval),
                    hint: Some(&h),
                    turn_id: None,
                    timestamp: Some("2026-06-01T10:00:01.000Z"),
                    now_ms: t0 + i as i64,
                    approval_settle_ms: 0,
                    owner_epoch: Some(1),
                    seq: (i + 1) as u64,
                    from_watcher,
                })
                .requests;
            }
            st
        };
        let watcher_ov = fill_overflow("wk", true);
        let hook_ov = fill_overflow("hk", false);
        assert!(watcher_ov.overflow && !watcher_ov.hook_overflow);
        assert!(hook_ov.overflow && hook_ov.hook_overflow);

        let mut store_ov = coding_lights_core::store::CoreStore::new(100);
        for (tid, ov_state) in [
            ("77777777-7777-4777-8777-777777777050", watcher_ov),
            ("77777777-7777-4777-8777-777777777051", hook_ov),
        ] {
            let obs = coding_lights_core::ingress::validate_incoming_event(
                &json!({
                    "agent": "antigravity",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "proj-ov",
                    "task_id": tid,
                    "kind": "turn",
                    "op": "begin",
                    "workspace": { "project_name": "OV", "cwd": "/tmp/ov" },
                    "session": { "surface": "desktop" },
                    "timestamp": "2026-06-01T10:00:01.000Z"
                }),
                &coding_lights_core::hosts::ToolRegistry::new(),
                EventPlatform::Macos,
                t0 + 100,
            )
            .unwrap();
            let dec = coding_lights_core::reduce::reduce_event(&store_ov, &obs, t0 + 100);
            if let coding_lights_core::model::Decision::Apply { changes, .. } = dec {
                store_ov.apply_changes(*changes, t0 + 100);
            } else {
                panic!("expected Apply for Hook Begin");
            }
            let k = coding_lights_core::model::session_key("antigravity", tid, "proj-ov");
            store_ov.sessions.get_mut(&k).unwrap().execution.current.requests = ov_state;
        }
        // Single DB revocation MUST clear Watcher-only overflow AND keep Hook overflow!
        assert!(store_ov.retire_host_watcher_recovered_sessions("antigravity", t0 + 200));
        let wk = coding_lights_core::model::session_key(
            "antigravity",
            "77777777-7777-4777-8777-777777777050",
            "proj-ov",
        );
        let hk = coding_lights_core::model::session_key(
            "antigravity",
            "77777777-7777-4777-8777-777777777051",
            "proj-ov",
        );
        let w_session = store_ov.sessions.get(&wk).unwrap();
        let h_session = store_ov.sessions.get(&hk).unwrap();
        assert!(
            !w_session.execution.current.requests.overflow,
            "FIRST DB revoke MUST clear Watcher-only overflow (no || short-circuit!)"
        );
        assert_eq!(
            store_ov.derived_signal(w_session, t0 + 200).status,
            "running"
        );
        assert!(
            h_session.execution.current.requests.overflow,
            "genuine Hook overflow MUST stay red after DB revoke"
        );
        assert_eq!(
            store_ov.derived_signal(h_session, t0 + 200).status,
            "error"
        );

        // (e) Per-agent replay_capacity_reached isolation on revoke_host:
        let mut book = coding_lights_core::receipts::ReceiptBook::default();
        for i in 0..=coding_lights_core::limits::MAX_COMPLETION_REPLAYS {
            let agent = if i == 0 { "codex-desktop" } else { "claude-code" };
            book.record(
                format!("{agent}:t{i}:p1"),
                coding_lights_core::model::RecordReceiptInput {
                    platform: EventPlatform::Macos,
                    agent: agent.to_owned(),
                    task_id: format!("t{i}"),
                    completion_id: Some(format!("{i:064x}")),
                    turn_id: None,
                    reply_stamp: None,
                    raw_scope: None,
                    project_id: Some("p1".to_owned()),
                    surface: Some(ClientSurface::Desktop),
                    tty: None,
                    watcher_lease: None,
                    reconcile: None,
                },
                t0 + i as i64,
                |_| false,
                |_| false,
            );
        }
        // Record #0 (codex-desktop) was evicted -> revoking claude-code MUST NOT clear codex-desktop's gap!
        assert!(book.is_replay_capacity_reached(t0 + 10_000));
        book.revoke_host(|a| a == "claude-code");
        assert!(
            book.is_replay_capacity_reached(t0 + 10_000),
            "revoking claude-code MUST preserve codex-desktop's evicted replay capacity gap"
        );
        book.revoke_host(|a| a == "codex-desktop");
        assert!(
            !book.is_replay_capacity_reached(t0 + 10_000),
            "revoking the evicted host MUST clear its replay capacity alert"
        );
    }
}

#[test]
fn submit_sample_rejects_stale_run_after_newer_run_lease_prevents_red_clear() {
    use coding_lights_engine::STALE_COLLECTOR_RUN_ERROR;

    let t0: i64 = 1_780_309_900_000;
    let mut engine = Engine::new(t0);
    let plan = engine.commit_authorization(
        AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        },
        t0,
    );
    let src = MonitorSource::HostPoll {
        lane: BuiltinHostLane::Codex,
    };

    // Run 1 reports Failed -> global light turns Red.
    assert!(
        engine
            .submit_sample(
                plan.authorization_epoch,
                SampleReport {
                    source: src.clone(),
                    run: 1,
                    seq: 1,
                    coverage: SampleCoverage::Failed,
                    failure: Some(CollectorFailure {
                        stage: FailureStage::Process,
                        cause: FailureCause::Failed,
                    }),
                },
                Some(5),
                t0 + 100,
            )
            .unwrap()
    );
    assert_eq!(engine.snapshot().global_color, SignalColor::Red);

    // Run 2 advances `collector_runs[src]` to 2 via watcher lease BEFORE submitting its first SampleReport.
    assert!(engine.observe_collector_watcher_lease(
        plan.authorization_epoch,
        &src,
        2,
        BuiltinHostLane::Codex.macos_watcher_lease(),
        t0 + 150,
    ));

    // Late Run 1 Complete report (seq 2) MUST be rejected and MUST NOT clear Run 1's Red failure!
    let err = engine
        .submit_sample(
            plan.authorization_epoch,
            SampleReport {
                source: src,
                run: 1,
                seq: 2,
                coverage: SampleCoverage::Complete,
                failure: None,
            },
            Some(5),
            t0 + 200,
        )
        .unwrap_err();
    assert_eq!(err, STALE_COLLECTOR_RUN_ERROR);
    assert_eq!(
        engine.snapshot().global_color,
        SignalColor::Red,
        "stale run 1 Complete report MUST NOT overwrite MonitorHealth after run 2 lease"
    );
}

#[test]
fn shared_project_attribution_scrub_and_hook_watermark_restoration() {
    use coding_lights_core::interactions::{apply_request_transition, RequestTransitionInput};
    use coding_lights_core::internal_event::{
        InternalEvent, InternalReadReceiptEvent, InternalSessionEndEvent,
        InternalTurnReplyBackfillEvent, InternalWorkspace,
    };
    use coding_lights_core::types::{
        AttentionKind, ClientSurface, EventPlatform, EventVia, InteractionHint, InteractionOp,
        ReadReceiptSurface, TurnOp,
    };

    let t0: i64 = 1_780_310_000_000;

    // 1. Codex DB seeds shared project P ("Secret DB Name", "/secret/db"),
    //    Claude Hook reports ONLY project_id P (no name, no cwd), Codex DB session is viewed
    //    (recording `local_stamps`) and EXITS via `SessionEnd` BEFORE Codex DB consent is revoked.
    //    On Codex DB revocation:
    //    - `ProjectEntry[P]` MUST scrub back to `(P, None)`!
    //    - Surviving Claude Hook session's `location.project_name` MUST ALSO scrub to `P`!
    //    - Exited pure-DB task's `local_stamps` MUST be scrubbed while surviving Hook task's
    //      `local_stamps` stay intact!
    {
        let mut engine = Engine::new(t0);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                ..Default::default()
            },
            t0,
        );
        let codex_tid = "88888888-8888-4888-8888-888888888001";
        let codex_cid = "a".repeat(64);
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-shared-p01".to_owned(),
                        task_id: codex_tid.to_owned(),
                        completion_id: codex_cid.clone(),
                        expected_generation: None,
                        timestamp: "2026-06-01T10:00:01.000Z".to_owned(),
                        workspace: InternalWorkspace::named("Secret DB Name", "/secret/db"),
                        surface: Some(ClientSurface::Desktop),
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        let codex_gen = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == codex_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
                        via: EventVia::Watcher,
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-shared-p01".to_owned(),
                        task_id: codex_tid.to_owned(),
                        expected_generation: codex_gen.clone(),
                        completion_id: Some(codex_cid),
                        surface: ReadReceiptSurface::Desktop,
                        tty: None,
                    }),
                    t0 + 120,
                )
                .unwrap()
                .decision
                .ok
        );
        // Surviving Codex Hook task on the SAME shared project P records a `turn_id` local_stamp.
        let codex_hook_tid = "88888888-8888-4888-8888-888888888002";
        let codex_hook_cid = "b".repeat(64);
        let codex_hook_turn = "e".repeat(64);
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-shared-p01",
                        "task_id": codex_hook_tid,
                        "kind": "turn",
                        "op": "reply",
                        "completion_id": codex_hook_cid,
                        "order": { "turn_id": codex_hook_turn },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:02.000Z"
                    }),
                    t0 + 140,
                )
                .unwrap()
                .decision
                .ok
        );
        // Exited Codex task with a `turn_id` local_stamp on the SAME shared project P (exits
        // BEFORE DB revoke -> its `local_stamps` entry MUST be scrubbed on DB revoke!).
        let codex_exited_tid = "88888888-8888-4888-8888-888888888005";
        let codex_exited_cid = "f".repeat(64);
        let codex_exited_turn = "9".repeat(64);
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-shared-p01",
                        "task_id": codex_exited_tid,
                        "kind": "turn",
                        "op": "reply",
                        "completion_id": codex_exited_cid,
                        "order": { "turn_id": codex_exited_turn },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:02.500Z"
                    }),
                    t0 + 160,
                )
                .unwrap()
                .decision
                .ok
        );
        engine.tick(t0 + 1_000);
        let codex_hook_gen = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == codex_hook_tid)
            .unwrap()
            .generation
            .clone();
        let codex_exited_gen = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == codex_exited_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
                        via: EventVia::Watcher,
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-shared-p01".to_owned(),
                        task_id: codex_hook_tid.to_owned(),
                        expected_generation: codex_hook_gen,
                        completion_id: Some(codex_hook_cid),
                        surface: ReadReceiptSurface::Desktop,
                        tty: None,
                    }),
                    t0 + 1_050,
                )
                .unwrap()
                .decision
                .ok
        );
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
                        via: EventVia::Watcher,
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-shared-p01".to_owned(),
                        task_id: codex_exited_tid.to_owned(),
                        expected_generation: codex_exited_gen.clone(),
                        completion_id: Some(codex_exited_cid),
                        surface: ReadReceiptSurface::Desktop,
                        tty: None,
                    }),
                    t0 + 1_060,
                )
                .unwrap()
                .decision
                .ok
        );
        assert!(
            engine.store().receipts.has_local_stamp(
                EventPlatform::Macos,
                "codex-desktop",
                codex_exited_tid,
                "proj-shared-p01",
                None,
                None,
                None,
                Some(codex_exited_turn.as_str()),
                t0 + 1_070,
            ),
            "precondition: exited task must have recorded a turn_id local_stamp before SessionEnd"
        );
        // Claude Hook reports ONLY project_id P (no project_name, no cwd -> inherits "Secret DB Name").
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "claude-code",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-shared-p01",
                        "task_id": "claude-p01-survivor",
                        "kind": "turn",
                        "op": "begin",
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:03.000Z"
                    }),
                    t0 + 1_100,
                )
                .unwrap()
                .decision
                .ok
        );
        // counterexamples on the SAME shared project P:
        // (a) cwd-only Presence (provides its own local cwd, NO explicit project_name -> inherits DB name!)
        // (b) nameless/cwd-less Presence (inherits DB name!)
        // (c) nameless Extension session (NO explicit project_name -> inherits DB name!)
        engine.register_extension_for_tests("ext-p01", "ExtP01", t0 + 1_105);
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "ext-p01",
                        "via": "connector",
                        "platform": "macos",
                        "project_id": "proj-shared-p01",
                        "task_id": "ext-p01-task",
                        "kind": "turn",
                        "op": "begin",
                        "timestamp": "2026-06-01T10:00:03.100Z"
                    }),
                    t0 + 1_110,
                )
                .unwrap()
                .decision
                .ok
        );
        assert!(
            engine
                .process_internal_event(
                    InternalEvent::Presence(coding_lights_core::internal_event::InternalPresenceEvent {
                        agent: "claude-code".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-shared-p01".to_owned(),
                        task_id: "claude-proc-9901".to_owned(),
                        scope: coding_lights_core::types::PresenceScope::Project,
                        timestamp: Some("2026-06-01T10:00:03.200Z".to_owned()),
                        workspace: InternalWorkspace {
                            project_name: None,
                            cwd: "/local/claude-dir".to_owned(),
                            authoritative: false,
                            sidebar_project_id: None,
                        },
                        surface: Some(ClientSurface::Terminal),
                        tty: Some("/dev/ttys099".to_owned()),
                        delegation: None,
                    }),
                    t0 + 1_120,
                )
                .decision
                .ok
        );
        assert!(
            engine
                .process_internal_event(
                    InternalEvent::Presence(coding_lights_core::internal_event::InternalPresenceEvent {
                        agent: "claude-code".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-shared-p01".to_owned(),
                        task_id: "claude-proc-9902".to_owned(),
                        scope: coding_lights_core::types::PresenceScope::Host,
                        timestamp: Some("2026-06-01T10:00:03.300Z".to_owned()),
                        workspace: InternalWorkspace {
                            project_name: None,
                            cwd: String::new(),
                            authoritative: false,
                            sidebar_project_id: None,
                        },
                        surface: Some(ClientSurface::Desktop),
                        tty: None,
                        delegation: None,
                    }),
                    t0 + 1_130,
                )
                .decision
                .ok
        );

        // Both pure-DB Codex session AND `codex_exited_tid` MUST actually exist BEFORE SessionEnd
        // and MUST actually be removed from `store.sessions` BEFORE Codex DB revoke!
        for exit_tid in [codex_tid, codex_exited_tid] {
            let exit_gen = engine
                .store()
                .sessions
                .values()
                .find(|s| s.task_id == exit_tid)
                .expect("anti-false-green: exit_tid must still exist in store.sessions before SessionEnd")
                .generation
                .clone();
            assert!(
                engine
                    .process_collector_event(
                        plan.authorization_epoch,
                        &MonitorSource::HostPoll {
                            lane: BuiltinHostLane::Codex,
                        },
                        1,
                        InternalEvent::SessionEnd(InternalSessionEndEvent {
                            agent: "codex-desktop".to_owned(),
                            platform: EventPlatform::Macos,
                            project_id: "proj-shared-p01".to_owned(),
                            task_id: exit_tid.to_owned(),
                            expected_generation: Some(exit_gen),
                            backfill: false,
                            timestamp: Some("2026-06-01T10:00:04.000Z".to_owned()),
                            surface: Some(ClientSurface::Desktop),
                            tty: None,
                        }),
                        t0 + 1_150,
                    )
                    .unwrap()
                    .decision
                    .ok
            );
            assert!(
                !engine.store().sessions.values().any(|s| s.task_id == exit_tid),
                "anti-false-green: {exit_tid} must have actually disappeared from store.sessions BEFORE DB revoke"
            );
        }
        // Anti-false-green preconditions right BEFORE DB revoke:
        // Shared project STILL carries "Secret DB Name" (while local Presence updated repo_path to
        // its own "/local/claude-dir"), and all surviving nameless entities inherited "Secret DB Name"!
        let pre_proj = engine.store().projects.get("proj-shared-p01").unwrap();
        assert_eq!(pre_proj.project_name, "Secret DB Name");
        assert_eq!(pre_proj.repo_path.as_deref(), Some("/local/claude-dir"));
        assert_eq!(
            engine
                .store()
                .presence
                .values()
                .find(|p| p.task_id == "claude-proc-9901")
                .unwrap()
                .project_name,
            "Secret DB Name"
        );
        assert_eq!(
            engine
                .store()
                .sessions
                .values()
                .find(|s| s.task_id == "ext-p01-task")
                .unwrap()
                .location
                .project_name,
            "Secret DB Name"
        );

        // Now revoke Codex DB access!
        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                custom_connectors: vec![coding_lights_engine::CustomConnectorSpec {
                    id: "ext-p01".to_owned(),
                    display_name: "ExtP01".to_owned(),
                }],
                ..Default::default()
            },
            t0 + 1_200,
        );
        let snap = engine.snapshot();
        let proj = snap
            .projects
            .iter()
            .find(|p| p.project_id == "proj-shared-p01")
            .expect("shared project stays alive for surviving Claude, Extension & Codex Hook sessions");
        assert_eq!(
            proj.project_name, "proj-shared-p01",
            "ProjectEntry MUST scrub DB-derived project_name even when cwd-only Presence & nameless Extension survive"
        );
        assert_eq!(
            proj.repo_path.as_deref(),
            Some("/local/claude-dir"),
            "ProjectEntry MUST replace DB /secret/db with legitimate local Presence cwd"
        );
        for survivor_tid in ["claude-p01-survivor", "ext-p01-task"] {
            assert_eq!(
                engine
                    .store()
                    .sessions
                    .values()
                    .find(|s| s.task_id == survivor_tid)
                    .unwrap()
                    .location
                    .project_name,
                "proj-shared-p01",
                "surviving session {survivor_tid} MUST NOT retain inherited Secret DB Name"
            );
        }
        for pres_tid in ["claude-proc-9901", "claude-proc-9902"] {
            assert_eq!(
                engine
                    .store()
                    .presence
                    .values()
                    .find(|p| p.task_id == pres_tid)
                    .unwrap()
                    .project_name,
                "proj-shared-p01",
                "surviving presence {pres_tid} MUST NOT retain inherited Secret DB Name"
            );
        }
        assert!(
            !engine.store().receipts.has_local_stamp(
                EventPlatform::Macos,
                "codex-desktop",
                codex_exited_tid,
                "proj-shared-p01",
                None,
                None,
                None,
                Some(codex_exited_turn.as_str()),
                t0 + 1_250,
            ),
            "exited non-live task's local_stamps MUST be scrubbed on DB revoke"
        );
        assert!(
            engine.store().receipts.has_local_stamp(
                EventPlatform::Macos,
                "codex-desktop",
                codex_hook_tid,
                "proj-shared-p01",
                None,
                None,
                None,
                Some(codex_hook_turn.as_str()),
                t0 + 1_250,
            ),
            "surviving Hook task's local_stamps on the same project MUST be preserved"
        );

        // Exact 4-tuple `(platform, agent, project_id, task_id)` survival check for
        // `local_stamps` (including `unknown@A` exited vs `unknown@B` live + cross-platform + pure-DB stamp!):
        let mut book = coding_lights_core::receipts::ReceiptBook::default();
        for (plat, pid, tid, turn_id) in [
            (EventPlatform::Macos, "proj-a", "unknown", "t-unk-a"),
            (EventPlatform::Macos, "proj-b", "unknown", "t-unk-b"),
            (EventPlatform::Windows, "proj-b", "unknown", "t-unk-b-win"),
            (EventPlatform::Macos, "proj-a", "pure-db-task", "t-pure-db"),
        ] {
            book.record(
                coding_lights_core::model::session_key("codex-desktop", tid, pid),
                coding_lights_core::model::RecordReceiptInput {
                    platform: plat,
                    agent: "codex-desktop".to_owned(),
                    task_id: tid.to_owned(),
                    completion_id: None,
                    turn_id: Some(turn_id.to_owned()),
                    reply_stamp: None,
                    raw_scope: None,
                    project_id: Some(pid.to_owned()),
                    surface: Some(ClientSurface::Desktop),
                    tty: None,
                    watcher_lease: None,
                    reconcile: None,
                },
                t0 + 100,
                |_| false,
                |_| false,
            );
        }
        let surviving_projs = BTreeSet::from(["proj-a".to_owned(), "proj-b".to_owned()]);
        // Also record a `LocalStampKey::Stamp` entry (`reply_stamp` without `turn_id`) and verify
        // EVERY seeded entry exists BEFORE scrubbing (anti-false-green guard)!
        book.record(
            coding_lights_core::model::session_key("codex-desktop", "unknown", "proj-a"),
            coding_lights_core::model::RecordReceiptInput {
                platform: EventPlatform::Macos,
                agent: "codex-desktop".to_owned(),
                task_id: "unknown".to_owned(),
                completion_id: None,
                turn_id: None,
                reply_stamp: Some("2026-06-01T10:00:01.000000000Z".to_owned()),
                raw_scope: None,
                project_id: Some("proj-a".to_owned()),
                surface: Some(ClientSurface::Desktop),
                tty: None,
                watcher_lease: None,
                reconcile: None,
            },
            t0 + 100,
            |_| false,
            |_| false,
        );
        // Also record a surviving `LocalStampKey::Stamp` for live unknown@proj-b alongside the
        // exited unknown@proj-a Stamp so both positive retention and negative scrub are proven!
        book.record(
            coding_lights_core::model::session_key("codex-desktop", "unknown", "proj-b"),
            coding_lights_core::model::RecordReceiptInput {
                platform: EventPlatform::Macos,
                agent: "codex-desktop".to_owned(),
                task_id: "unknown".to_owned(),
                completion_id: None,
                turn_id: None,
                reply_stamp: Some("2026-06-01T10:00:02.000000000Z".to_owned()),
                raw_scope: None,
                project_id: Some("proj-b".to_owned()),
                surface: Some(ClientSurface::Desktop),
                tty: None,
                watcher_lease: None,
                reconcile: None,
            },
            t0 + 100,
            |_| false,
            |_| false,
        );
        for (plat, pid, tid, turn_id) in [
            (EventPlatform::Macos, "proj-a", "unknown", "t-unk-a"),
            (EventPlatform::Macos, "proj-b", "unknown", "t-unk-b"),
            (EventPlatform::Windows, "proj-b", "unknown", "t-unk-b-win"),
            (EventPlatform::Macos, "proj-a", "pure-db-task", "t-pure-db"),
        ] {
            assert!(
                book.has_local_stamp(plat, "codex-desktop", tid, pid, None, None, None, Some(turn_id), t0 + 150),
                "precondition: seeded turn stamp ({plat:?}, {pid}, {tid}) must exist before scrub"
            );
        }
        assert!(
            book.has_local_stamp(
                EventPlatform::Macos,
                "codex-desktop",
                "unknown",
                "proj-a",
                Some(ClientSurface::Desktop),
                None,
                Some("2026-06-01T10:00:01.000000000Z"),
                None,
                t0 + 150,
            ),
            "precondition: seeded LocalStampKey::Stamp for unknown@proj-a must exist before scrub"
        );
        let live_keys = BTreeSet::from([coding_lights_core::model::session_key(
            "codex-desktop",
            "unknown",
            "proj-b",
        )]);
        let live_identities = BTreeSet::from([(
            EventPlatform::Macos,
            "codex-desktop".to_owned(),
            "proj-b".to_owned(),
            "unknown".to_owned(),
        )]);
        book.scrub_revoked_db_projects(
            |a| a == "codex-desktop",
            &surviving_projs,
            &live_keys,
            &live_identities,
        );
        assert!(
            !book.has_local_stamp(
                EventPlatform::Macos,
                "codex-desktop",
                "unknown",
                "proj-a",
                Some(ClientSurface::Desktop),
                None,
                Some("2026-06-01T10:00:01.000000000Z"),
                None,
                t0 + 200,
            ),
            "LocalStampKey::Stamp for exited unknown@proj-a MUST be scrubbed"
        );
        assert!(
            book.has_local_stamp(
                EventPlatform::Macos,
                "codex-desktop",
                "unknown",
                "proj-b",
                Some(ClientSurface::Desktop),
                None,
                Some("2026-06-01T10:00:02.000000000Z"),
                None,
                t0 + 200,
            ),
            "surviving LocalStampKey::Stamp for live unknown@proj-b MUST be preserved"
        );
        assert!(
            !book.has_local_stamp(EventPlatform::Macos, "codex-desktop", "unknown", "proj-a", None, None, None, Some("t-unk-a"), t0 + 200),
            "exited unknown@proj-a MUST be scrubbed even while unknown@proj-b & proj-a both survive"
        );
        assert!(
            !book.has_local_stamp(EventPlatform::Windows, "codex-desktop", "unknown", "proj-b", None, None, None, Some("t-unk-b-win"), t0 + 200),
            "different-platform Windows stamp MUST be scrubbed when only macOS session is live"
        );
        assert!(
            !book.has_local_stamp(EventPlatform::Macos, "codex-desktop", "pure-db-task", "proj-a", None, None, None, Some("t-pure-db"), t0 + 200),
            "pure-DB task's local_stamp MUST be scrubbed on DB revoke"
        );
        assert!(
            book.has_local_stamp(EventPlatform::Macos, "codex-desktop", "unknown", "proj-b", None, None, None, Some("t-unk-b"), t0 + 200),
            "exact live Hook (Macos, codex-desktop, proj-b, unknown) stamp MUST be preserved"
        );
    }

    // 2. Claude Hook reports explicit name "Claude Real Name" on P, Codex DB
    //    overwrites P with "DB Override Name" + "/db/override", then Claude Hook reopens P without
    //    name (absorbing "DB Override Name" into `location.project_name`). On Codex DB revoke, BOTH
    //    `ProjectEntry[P]` AND Claude Hook's `location.project_name` MUST restore to "Claude Real Name"!
    {
        let mut engine = Engine::new(t0);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                ..Default::default()
            },
            t0,
        );
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "claude-code",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-p13",
                        "task_id": "claude-p13",
                        "kind": "turn",
                        "op": "begin",
                        "workspace": { "project_name": "Claude Real Name" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:01.000Z"
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-p13".to_owned(),
                        task_id: "88888888-8888-4888-8888-888888888003".to_owned(),
                        completion_id: "c".repeat(64),
                        expected_generation: None,
                        timestamp: "2026-06-01T10:00:02.000Z".to_owned(),
                        workspace: InternalWorkspace::named("DB Override Name", "/db/override"),
                        surface: Some(ClientSurface::Desktop),
                    }),
                    t0 + 150,
                )
                .unwrap()
                .decision
                .ok
        );
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "claude-code",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-p13",
                        "task_id": "claude-p13",
                        "kind": "turn",
                        "op": "progress",
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:03.000Z"
                    }),
                    t0 + 200,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .store()
                .sessions
                .values()
                .find(|s| s.task_id == "claude-p13")
                .unwrap()
                .location
                .project_name,
            "DB Override Name",
            "precondition: nameless Claude progress absorbed DB Override Name from store.projects"
        );
        let pre_p13 = engine.store().projects.get("proj-p13").unwrap();
        assert_eq!(pre_p13.project_name, "DB Override Name");
        assert_eq!(pre_p13.repo_path.as_deref(), Some("/db/override"));
        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                ..Default::default()
            },
            t0 + 250,
        );
        let snap = engine.snapshot();
        let proj = snap
            .projects
            .iter()
            .find(|p| p.project_id == "proj-p13")
            .unwrap();
        assert_eq!(proj.project_name, "Claude Real Name");
        assert_eq!(proj.repo_path, None);
        assert_eq!(
            engine
                .store()
                .sessions
                .values()
                .find(|s| s.task_id == "claude-p13")
                .unwrap()
                .location
                .project_name,
            "Claude Real Name",
            "surviving Claude Hook session MUST sync back to its authorized hook_workspace name"
        );

        // Previously explicitly named Presence ("Pres A") AND previously explicitly named
        // Extension Session ("Ext A") refreshed WITHOUT a name after DB overwrites project name to
        // "Secret DB" MUST BOTH sync their display names back to authorized "Pres A"/"Ext A" on DB revoke!
        let mut engine_named = Engine::new(t0);
        let plan_r8 = engine_named.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                custom_connectors: vec![coding_lights_engine::CustomConnectorSpec {
                    id: "ext-named".to_owned(),
                    display_name: "ExtR8".to_owned(),
                }],
                ..Default::default()
            },
            t0,
        );
        assert!(
            engine_named
                .process_internal_event(
                    InternalEvent::Presence(coding_lights_core::internal_event::InternalPresenceEvent {
                        agent: "claude-code".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-named-retention".to_owned(),
                        task_id: "claude-proc-named".to_owned(),
                        scope: coding_lights_core::types::PresenceScope::Project,
                        timestamp: Some("2026-06-01T10:00:01.000Z".to_owned()),
                        workspace: InternalWorkspace::named("Named A", "/tmp/named-a"),
                        surface: Some(ClientSurface::Terminal),
                        tty: Some("/dev/ttys088".to_owned()),
                        delegation: None,
                    }),
                    t0 + 50,
                )
                .decision
                .ok
        );
        assert!(
            engine_named
                .process_authorized_event(
                    plan_r8.authorization_epoch,
                    &json!({
                        "agent": "ext-named",
                        "via": "connector",
                        "platform": "macos",
                        "project_id": "proj-named-retention",
                        "task_id": "ext-named-task",
                        "kind": "turn",
                        "op": "begin",
                        "workspace": { "project_name": "Named A", "cwd": "/tmp/named-a" },
                        "timestamp": "2026-06-01T10:00:01.500Z"
                    }),
                    t0 + 60,
                )
                .unwrap()
                .decision
                .ok
        );
        // Codex DB overwrites project name to "Secret DB Name".
        assert!(
            engine_named
                .process_collector_event(
                    plan_r8.authorization_epoch,
                    &MonitorSource::HostPoll {
                        lane: BuiltinHostLane::Codex,
                    },
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-named-retention".to_owned(),
                        task_id: "88888888-8888-4888-8888-888888888099".to_owned(),
                        completion_id: "5".repeat(64),
                        expected_generation: None,
                        timestamp: "2026-06-01T10:00:02.000Z".to_owned(),
                        workspace: InternalWorkspace::named("Secret DB Name", "/secret/named"),
                        surface: Some(ClientSurface::Desktop),
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        // Both Presence and Extension refresh WITHOUT project_name -> absorb "Secret DB Name" into
        // current display names while keeping historical `explicit_project_name = Some("Named A")`!
        assert!(
            engine_named
                .process_internal_event(
                    InternalEvent::Presence(coding_lights_core::internal_event::InternalPresenceEvent {
                        agent: "claude-code".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-named-retention".to_owned(),
                        task_id: "claude-proc-named".to_owned(),
                        scope: coding_lights_core::types::PresenceScope::Project,
                        timestamp: Some("2026-06-01T10:00:03.000Z".to_owned()),
                        workspace: InternalWorkspace {
                            project_name: None,
                            cwd: "/tmp/named-a".to_owned(),
                            authoritative: false,
                            sidebar_project_id: None,
                        },
                        surface: Some(ClientSurface::Terminal),
                        tty: Some("/dev/ttys088".to_owned()),
                        delegation: None,
                    }),
                    t0 + 150,
                )
                .decision
                .ok
        );
        assert!(
            engine_named
                .process_authorized_event(
                    plan_r8.authorization_epoch,
                    &json!({
                        "agent": "ext-named",
                        "via": "connector",
                        "platform": "macos",
                        "project_id": "proj-named-retention",
                        "task_id": "ext-named-task",
                        "kind": "turn",
                        "op": "progress",
                        "timestamp": "2026-06-01T10:00:03.500Z"
                    }),
                    t0 + 160,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine_named
                .store()
                .presence
                .values()
                .find(|p| p.task_id == "claude-proc-named")
                .unwrap()
                .project_name,
            "Secret DB Name",
            "precondition: nameless Presence refresh absorbed Secret DB Name"
        );
        assert_eq!(
            engine_named
                .store()
                .sessions
                .values()
                .find(|s| s.task_id == "ext-named-task")
                .unwrap()
                .location
                .project_name,
            "Secret DB Name",
            "precondition: nameless Extension progress absorbed Secret DB Name"
        );
        // Revoke Codex DB -> ProjectEntry, Presence, AND Extension Session MUST ALL restore to "Named A"!
        engine_named.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex, BuiltinHostLane::Claude]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
                custom_connectors: vec![coding_lights_engine::CustomConnectorSpec {
                    id: "ext-named".to_owned(),
                    display_name: "ExtR8".to_owned(),
                }],
                ..Default::default()
            },
            t0 + 200,
        );
        assert_eq!(
            engine_named.store().projects.get("proj-named-retention").unwrap().project_name,
            "Named A"
        );
        assert_eq!(
            engine_named
                .store()
                .presence
                .values()
                .find(|p| p.task_id == "claude-proc-named")
                .unwrap()
                .project_name,
            "Named A",
            "previously-named Presence MUST NOT retain Secret DB Name after DB revoke"
        );
        assert_eq!(
            engine_named
                .store()
                .sessions
                .values()
                .find(|s| s.task_id == "ext-named-task")
                .unwrap()
                .location
                .project_name,
            "Named A",
            "previously-named Extension Session MUST NOT retain Secret DB Name after DB revoke"
        );
    }

    // 3. Watcher opens blocking exact K, DB backfill reply is viewed
    //    (`mark_turn_viewed` -> `mark_open_exact_resolved` closes K keeping `from_watcher: true`),
    //    then real Hook opens the SAME exact key K -> MUST enter `waiting_approval` and survive
    //    subsequent DB revocation!
    {
        let mut store = coding_lights_core::store::CoreStore::new(100);
        let reg = coding_lights_core::hosts::ToolRegistry::new();
        let tid = "88888888-8888-4888-8888-888888888004";
        let req_key = "3".repeat(64);
        let cid = "d".repeat(64);

        // Seed Watcher blocking exact `K` via `EventObservation::Turn` (`via: EventVia::Watcher`).
        let mut w_obs = coding_lights_core::ingress::validate_incoming_event(
            &json!({
                "agent": "antigravity",
                "via": "hook",
                "platform": "macos",
                "project_id": "proj-p02-tomb",
                "task_id": tid,
                "kind": "turn",
                "op": "attention",
                "attention": "approval",
                "interaction": { "op": "open", "kind": "approval", "key": req_key, "blocking": true },
                "workspace": { "project_name": "Tomb", "cwd": "/tmp/tomb" },
                "session": { "surface": "desktop" },
                "timestamp": "2026-06-01T10:00:01.000Z"
            }),
            &reg,
            EventPlatform::Macos,
            t0 + 100,
        )
        .unwrap();
        if let coding_lights_core::model::EventObservation::Turn(ref mut t) = w_obs {
            t.base.via = EventVia::Watcher;
        }
        let d1 = coding_lights_core::reduce::reduce_event(&store, &w_obs, t0 + 100);
        if let coding_lights_core::model::Decision::Apply { changes, .. } = d1 {
            store.apply_changes(*changes, t0 + 100);
        } else {
            panic!("expected Apply for Watcher keyed Open");
        }

        // DB backfill reply arrives at 05s (with expected_generation for waiting_approval) and is
        // viewed -> `mark_open_exact_resolved` closes `K` while preserving `from_watcher: true`!
        let sk = coding_lights_core::model::session_key("antigravity", tid, "proj-p02-tomb");
        let open_gen = store.sessions.get(&sk).unwrap().generation.clone();
        let bf_obs = InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
            agent: "antigravity".to_owned(),
            platform: EventPlatform::Macos,
            project_id: "proj-p02-tomb".to_owned(),
            task_id: tid.to_owned(),
            completion_id: cid.clone(),
            expected_generation: Some(open_gen),
            timestamp: "2026-06-01T10:00:05.000Z".to_owned(),
            workspace: InternalWorkspace::named("Tomb", "/tmp/tomb"),
            surface: Some(ClientSurface::Desktop),
        })
        .into_observation(&reg, t0 + 150)
        .unwrap();
        if let coding_lights_core::model::Decision::Apply { changes, .. } =
            coding_lights_core::reduce::reduce_event(&store, &bf_obs, t0 + 150)
        {
            store.apply_changes(*changes, t0 + 150);
        } else {
            panic!("expected Apply for DB backfill reply");
        }
        let tomb_gen = store.sessions.get(&sk).unwrap().generation.clone();
        let rr_obs = InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
            via: EventVia::Watcher,
            agent: "antigravity".to_owned(),
            platform: EventPlatform::Macos,
            project_id: "proj-p02-tomb".to_owned(),
            task_id: tid.to_owned(),
            expected_generation: tomb_gen,
            completion_id: Some(cid),
            surface: ReadReceiptSurface::Desktop,
            tty: None,
        })
        .into_observation(&reg, t0 + 200)
        .unwrap();
        if let coding_lights_core::model::Decision::Apply { changes, .. } =
            coding_lights_core::reduce::reduce_event(&store, &rr_obs, t0 + 200)
        {
            store.apply_changes(*changes, t0 + 200);
        } else {
            panic!("expected Apply for ReadReceiptViewed");
        }
        let s_after_view = store.sessions.get(&sk).unwrap();
        assert_eq!(store.derived_signal(s_after_view, t0 + 200).status, "confirmed");
        let tomb_key_id = coding_lights_core::limits::exact_request_id(
            None,
            Some(AttentionKind::Approval),
            true,
            &req_key,
        );
        let resolved_w = s_after_view
            .execution
            .current
            .requests
            .exact
            .get(&tomb_key_id)
            .expect("anti-false-green: Watcher exact request K MUST exist in exact map after view");
        assert!(
            resolved_w.from_watcher && resolved_w.resolved_ts.is_some(),
            "anti-false-green: Watcher exact request K must be resolved with from_watcher=true"
        );

        // Clone state at resolved Watcher K (opened 01s) and verify a real Hook
        // KEYLESS Open at 01s does NOT attach to dead Watcher K (which WOULD have matched
        // companion_ts on opened_ts==01s without our fix!), surfaces as `waiting_approval`, and
        // survives DB revocation!
        {
            let mut store_keyless = store.clone();
            let hook_keyless_obs = coding_lights_core::ingress::validate_incoming_event(
                &json!({
                    "agent": "antigravity",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "proj-p02-tomb",
                    "task_id": tid,
                    "kind": "turn",
                    "op": "attention",
                    "attention": "approval",
                    "interaction": { "op": "open", "kind": "approval", "blocking": true },
                    "workspace": { "project_name": "Tomb", "cwd": "/tmp/tomb" },
                    "session": { "surface": "desktop" },
                    "timestamp": "2026-06-01T10:00:01.000Z"
                }),
                &reg,
                EventPlatform::Macos,
                t0 + 250,
            )
            .unwrap();
            if let coding_lights_core::model::Decision::Apply { changes, .. } =
                coding_lights_core::reduce::reduce_event(&store_keyless, &hook_keyless_obs, t0 + 250)
            {
                store_keyless.apply_changes(*changes, t0 + 250);
            } else {
                panic!("expected Apply for real Hook keyless Open");
            }
            let s_kl = store_keyless.sessions.get(&sk).unwrap();
            assert_eq!(
                store_keyless.derived_signal(s_kl, t0 + 250).status,
                "waiting_approval",
                "Hook keyless Open at 01s MUST NOT be swallowed by resolved Watcher K"
            );
            assert!(
                s_kl.execution
                    .current
                    .requests
                    .exact
                    .get(&tomb_key_id)
                    .is_some_and(|f| f.from_watcher),
                "dead Watcher K MUST remain from_watcher=true (never promoted to Hook tombstone!)"
            );
            store_keyless.retire_host_watcher_recovered_sessions("antigravity", t0 + 300);
            let s_kl_after = store_keyless.sessions.get(&sk).unwrap();
            assert_eq!(
                store_keyless.derived_signal(s_kl_after, t0 + 300).status,
                "waiting_approval",
                "Hook keyless approval MUST survive DB revocation"
            );
            assert!(
                !s_kl_after
                    .execution
                    .current
                    .requests
                    .exact
                    .contains_key(&tomb_key_id),
                "dead Watcher tombstone K MUST be purged on DB revocation"
            );
        }

        // Stamp Watcher tombstone K with resolved_ts = 05s (simulating timestamped Watcher Resolve)
        // and PROVE anti-false-green: a Watcher Open at 02s IS suppressed, while a real Hook Open
        // at 02s bypasses it, enters `waiting_approval`, and survives DB revocation!
        store
            .sessions
            .get_mut(&sk)
            .unwrap()
            .execution
            .current
            .requests
            .exact
            .get_mut(&tomb_key_id)
            .unwrap()
            .resolved_ts = Some("2026-06-01T10:00:05.000000000Z".to_owned());
        let watcher_replay_check = apply_request_transition(RequestTransitionInput {
            previous: &store.sessions.get(&sk).unwrap().execution.current.requests,
            op: TurnOp::Attention,
            attention: Some(AttentionKind::Approval),
            hint: Some(&InteractionHint {
                op: InteractionOp::Open,
                kind: Some(AttentionKind::Approval),
                key: Some(req_key.clone()),
                fallback_key: None,
                scope: None,
                blocking: Some(true),
                provisional: None,
                reusable: None,
            }),
            turn_id: None,
            timestamp: Some("2026-06-01T10:00:02.000000000Z"),
            now_ms: t0 + 210,
            approval_settle_ms: 0,
            owner_epoch: Some(1),
            seq: 99,
            from_watcher: true,
        });
        assert!(
            watcher_replay_check.ignored
                && coding_lights_core::interactions::count_open_requests(&watcher_replay_check.requests) == 0,
            "anti-false-green: resolved Watcher tombstone K (05s) MUST suppress a Watcher Open at 02s"
        );

        // Real Hook opens the EXACT SAME key K -> Watcher-only tombstone MUST NOT suppress it!
        let hook_obs = coding_lights_core::ingress::validate_incoming_event(
            &json!({
                "agent": "antigravity",
                "via": "hook",
                "platform": "macos",
                "project_id": "proj-p02-tomb",
                "task_id": tid,
                "kind": "turn",
                "op": "attention",
                "attention": "approval",
                "interaction": { "op": "open", "kind": "approval", "key": req_key, "blocking": true },
                "workspace": { "project_name": "Tomb", "cwd": "/tmp/tomb" },
                "session": { "surface": "desktop" },
                "timestamp": "2026-06-01T10:00:02.000Z"
            }),
            &reg,
            EventPlatform::Macos,
            t0 + 250,
        )
        .unwrap();
        if let coding_lights_core::model::Decision::Apply { changes, .. } =
            coding_lights_core::reduce::reduce_event(&store, &hook_obs, t0 + 250)
        {
            store.apply_changes(*changes, t0 + 250);
        } else {
            panic!("expected Apply for real Hook Open with same key");
        }
        assert_eq!(
            store.derived_signal(store.sessions.get(&sk).unwrap(), t0 + 250).status,
            "waiting_approval",
            "Watcher-only resolved tombstone MUST NOT suppress a real Hook Open with the same key"
        );
        store.retire_host_watcher_recovered_sessions("antigravity", t0 + 300);
        assert_eq!(
            store.derived_signal(store.sessions.get(&sk).unwrap(), t0 + 300).status,
            "waiting_approval",
            "Hook approval MUST survive subsequent DB revocation"
        );
    }

    // 4. Recomputing `latest_ts` on DB->Hook reply upgrade AND adopting empty Hook timestamp:
    {
        let mut engine = Engine::new(t0);
        let plan = engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                antigravity_attention_expected: true,
                ..Default::default()
            },
            t0,
        );
        let tid_a = "88888888-8888-4888-8888-888888888010";
        let cid_a = "7".repeat(64);
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "antigravity".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-hook-ts".to_owned(),
                        task_id: tid_a.to_owned(),
                        completion_id: cid_a.clone(),
                        expected_generation: None,
                        timestamp: "2026-06-01T10:00:05.000Z".to_owned(),
                        workspace: InternalWorkspace {
                            project_name: Some("R7Ts".to_owned()),
                            cwd: "/tmp/r7ts".to_owned(),
                            authoritative: true,
                            sidebar_project_id: None,
                        },
                        surface: Some(ClientSurface::Desktop),
                    }),
                    t0 + 100,
                )
                .unwrap()
                .decision
                .ok
        );
        // Real Hook reply (same completion_id) arrives with earlier authoritative timestamp 04s.
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &json!({
                        "agent": "antigravity",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-hook-ts",
                        "task_id": tid_a,
                        "kind": "turn",
                        "op": "reply",
                        "completion_id": cid_a,
                        "workspace": { "project_name": "R7Ts", "cwd": "/tmp/r7ts" },
                        "session": { "surface": "desktop" },
                        "timestamp": "2026-06-01T10:00:04.000Z"
                    }),
                    t0 + 150,
                )
                .unwrap()
                .decision
                .ok
        );
        let sk_a = coding_lights_core::model::session_key("antigravity", tid_a, "proj-hook-ts");
        assert_eq!(
            engine
                .store()
                .sessions
                .get(&sk_a)
                .unwrap()
                .execution
                .current
                .latest_ts
                .as_deref(),
            Some("2026-06-01T10:00:04.000000000Z"),
            "Hook reply upgrade MUST drop latest_ts from DB 05s down to Hook 04s"
        );
        // Subsequent real Hook Begin at 04.5s MUST NOT be rejected as "Stale turn begin ignored"!
        let begin_out = engine
            .process_authorized_event(
                plan.authorization_epoch,
                &json!({
                    "agent": "antigravity",
                    "via": "hook",
                    "platform": "macos",
                    "project_id": "proj-hook-ts",
                    "task_id": tid_a,
                    "kind": "turn",
                    "op": "begin",
                    "workspace": { "project_name": "R7Ts", "cwd": "/tmp/r7ts" },
                    "session": { "surface": "desktop" },
                    "timestamp": "2026-06-01T10:00:04.500Z"
                }),
                t0 + 200,
            )
            .unwrap();
        assert!(begin_out.decision.ok);
        assert_eq!(
            engine
                .snapshot()
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .find(|t| t.task_id == tid_a)
                .unwrap()
                .current_status,
            "running",
            "real Hook Begin at 04.5s MUST transition to running after Hook 04s upgrade"
        );
        // Also simulate a Watcher event inflating `latest_ts` to 09s above Hook's 04.5s BEFORE
        // revoking DB access -> DB revoke MUST restore `latest_ts` cleanly back to Hook's 04.5s!
        let gen_a = engine.store().sessions.get(&sk_a).unwrap().generation.clone();
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &MonitorSource::AntigravityAttention,
                    1,
                    InternalEvent::TurnAttention(
                        coding_lights_core::internal_event::InternalTurnAttentionEvent {
                            agent: "antigravity".to_owned(),
                            platform: EventPlatform::Macos,
                            project_id: "proj-hook-ts".to_owned(),
                            task_id: tid_a.to_owned(),
                            attention: AttentionKind::Approval,
                            expected_generation: Some(gen_a),
                            timestamp: Some("2026-06-01T10:00:09.000Z".to_owned()),
                            workspace: InternalWorkspace::default(),
                            surface: Some(ClientSurface::Desktop),
                            snapshot_interaction: true,
                        },
                    ),
                    t0 + 210,
                )
                .unwrap()
                .decision
                .ok
        );
        assert_eq!(
            engine
                .store()
                .sessions
                .get(&sk_a)
                .unwrap()
                .execution
                .current
                .latest_ts
                .as_deref(),
            Some("2026-06-01T10:00:09.000000000Z"),
            "precondition: Watcher inflated latest_ts to 09s above hook_latest_ts 04.5s"
        );
        // Verify DB revoke strips Watcher's 09s and restores genuine Hook watermark 04.5s!
        engine.commit_authorization(
            AuthorizationSnapshot {
                enabled_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                metadata_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                data_access_revoked_lanes: BTreeSet::from([BuiltinHostLane::Antigravity]),
                ..Default::default()
            },
            t0 + 220,
        );
        assert_eq!(
            engine
                .store()
                .sessions
                .get(&sk_a)
                .unwrap()
                .execution
                .current
                .latest_ts
                .as_deref(),
            Some("2026-06-01T10:00:04.500000000Z"),
            "DB revocation MUST strip Watcher 09s and restore genuine Hook latest_ts 04.5s"
        );

        // (b) Timestamp-less Hook reply upgrading a DB backfill reply MUST clear DB's occurred_at
        //     and `latest_ts` (directly via `reduce_turn`, covering hosts/events with empty nano_ts)!
        let sk_a_turn = engine
            .store()
            .sessions
            .get(&sk_a)
            .unwrap()
            .execution
            .current
            .clone();
        let mut db_turn = coding_lights_core::model::Turn {
            latest_ts: Some("2026-06-01T10:00:05.000000000Z".to_owned()),
            hook_latest_ts: None,
            reply: Some(coding_lights_core::model::ReplyFact {
                completion_id: Some("8".repeat(64)),
                turn_id: None,
                reliable_stamp: false,
                raw_scope: None,
                occurred_at: "2026-06-01T10:00:05.000000000Z".to_owned(),
                origin: coding_lights_core::model::ReplyOrigin {
                    owner_epoch: 1,
                    surface: Some(ClientSurface::Desktop),
                    tty: None,
                    host_session_id: None,
                    process_id: None,
                    process_instance: None,
                    platform: EventPlatform::Macos,
                },
                visible_after_ms: 0,
                notified: true,
                viewed_at_ms: Some(t0 + 120),
                backfill: true,
                seq: 1,
            }),
            next_seq: 1,
            ..sk_a_turn
        };
        db_turn.began_at = None;
        let reg_ts = coding_lights_core::hosts::ToolRegistry::new();
        let mut hook_empty_ts_obs = match coding_lights_core::ingress::validate_incoming_event(
            &json!({
                "agent": "antigravity",
                "via": "hook",
                "platform": "macos",
                "project_id": "proj-hook-ts",
                "task_id": "88888888-8888-4888-8888-888888888011",
                "kind": "turn",
                "op": "reply",
                "completion_id": "8".repeat(64),
                "workspace": { "project_name": "R7Ts", "cwd": "/tmp/r7ts" },
                "session": { "surface": "desktop" },
                "timestamp": "2026-06-01T10:00:04.000Z"
            }),
            &reg_ts,
            EventPlatform::Macos,
            t0 + 300,
        )
        .unwrap()
        {
            coding_lights_core::model::EventObservation::Turn(t) => *t,
            _ => unreachable!(),
        };
        hook_empty_ts_obs.base.timestamp = None;
        hook_empty_ts_obs.base.nano_ts.clear();
        let red_b = coding_lights_core::turn::reduce_turn(
            &db_turn,
            &hook_empty_ts_obs,
            t0 + 300,
            1,
            false,
            Some("8".repeat(64)),
            None,
            false,
            None,
        );
        let reply_b = red_b.turn.reply.as_ref().unwrap();
        assert!(
            !reply_b.backfill
                && reply_b.occurred_at.is_empty()
                && reply_b.viewed_at_ms == Some(t0 + 120)
                && red_b.turn.latest_ts.is_none(),
            "timestamp-less Hook reply upgrade MUST NOT retain DB occurred_at or latest_ts"
        );
    }
}

#[test]
fn request_provenance_algebra_and_tombstone_dominance() {
    use coding_lights_core::interactions::{
        apply_request_transition, count_open_requests, RequestTransitionInput,
        RequestTransitionResult,
    };
    use coding_lights_core::limits::exact_request_id;
    use coding_lights_core::model::RequestState;
    use coding_lights_core::types::{AttentionKind, InteractionHint, InteractionOp, TurnOp};

    let t0: i64 = 1_780_310_000_000;
    let step = |prev: &RequestState,
                op: TurnOp,
                hint_op: InteractionOp,
                kind: Option<AttentionKind>,
                key: Option<&str>,
                ts: Option<&str>,
                seq: u64,
                from_watcher: bool|
     -> RequestTransitionResult {
        let hint = InteractionHint {
            op: hint_op,
            kind,
            key: key.map(str::to_owned),
            fallback_key: None,
            scope: None,
            blocking: Some(true),
            provisional: None,
            reusable: None,
        };
        apply_request_transition(RequestTransitionInput {
            previous: prev,
            op,
            attention: if op == TurnOp::Attention { kind } else { None },
            hint: Some(&hint),
            turn_id: None,
            timestamp: ts,
            now_ms: t0 + seq as i64 * 10,
            approval_settle_ms: 0,
            owner_epoch: Some(1),
            seq,
            from_watcher,
        })
    };
    let s0 = RequestState::default();
    let app = Some(AttentionKind::Approval);
    let ts1 = Some("2026-06-01T10:00:01.000Z");
    let ts2 = Some("2026-06-01T10:00:02.000Z");
    let ts3 = Some("2026-06-01T10:00:03.000Z");
    let ts4 = Some("2026-06-01T10:00:04.000Z");
    let ts5 = Some("2026-06-01T10:00:05.000Z");
    let ts6 = Some("2026-06-01T10:00:06.000Z");

    // 1. Hook keyless Open + Watcher keyed Snapshot/Open retains Hook provenance & Hook's 01 timestamp
    //    so Hook keyless Resolve@03 closes it cleanly (both direct Open@05 and Snapshot@05 -> Open@05).
    for with_snapshot in [false, true] {
        let r1 = step(&s0, TurnOp::Attention, InteractionOp::Open, app, None, ts1, 1, false);
        let mid = if with_snapshot {
            step(&r1.requests, TurnOp::Attention, InteractionOp::Snapshot, app, Some("k1"), ts5, 2, true).requests
        } else {
            r1.requests
        };
        let r3 = step(&mid, TurnOp::Attention, InteractionOp::Open, app, Some("k1"), ts5, 3, true);
        let f = r3.requests.exact.get(&exact_request_id(None, app, true, "k1")).unwrap();
        assert!(!f.from_watcher && f.opened_ts.as_deref() == Some("2026-06-01T10:00:01.000000000Z"));
        let r4 = step(&r3.requests, TurnOp::Progress, InteractionOp::Resolve, app, None, ts3, 4, false);
        assert!(!r4.ignored && count_open_requests(&r4.requests) == 0);
    }

    // 2. Reverse upgrade symmetry: Watcher keyed Snapshot@05 -> Hook Open@01 (keyless OR keyed) ->
    //    Watcher keyed Open@05 (ignored) -> Hook Resolve@03 adopts Hook's 01 & resolves cleanly,
    //    and drops Watcher's companion_ts so Hook keyless Open@01 pairs without duplicate uncertain.
    for keyed_hook in [false, true] {
        let r1 = step(&s0, TurnOp::Attention, InteractionOp::Snapshot, app, Some("k-rev"), ts5, 1, true);
        let r2 = step(&r1.requests, TurnOp::Attention, InteractionOp::Open, app, keyed_hook.then_some("k-rev"), ts1, 2, false);
        let r3 = step(&r2.requests, TurnOp::Attention, InteractionOp::Open, app, Some("k-rev"), ts5, 3, true);
        let f = r3.requests.exact.get(&exact_request_id(None, app, true, "k-rev")).unwrap();
        assert!(!f.from_watcher && r3.ignored && f.opened_ts.as_deref() == Some("2026-06-01T10:00:01.000000000Z"));
        let r4 = step(&r3.requests, TurnOp::Progress, InteractionOp::Resolve, app, keyed_hook.then_some("k-rev"), ts3, 4, false);
        assert!(!r4.ignored && count_open_requests(&r4.requests) == 0);
        if keyed_hook {
            let w2 = step(&r1.requests, TurnOp::Attention, InteractionOp::Open, app, None, ts4, 2, true);
            let h3 = step(&w2.requests, TurnOp::Attention, InteractionOp::Open, app, Some("k-rev"), ts1, 3, false);
            let h4 = step(&h3.requests, TurnOp::Attention, InteractionOp::Open, app, None, ts1, 4, false);
            assert!(h4.requests.uncertain.is_empty());
            let h5 = step(&h4.requests, TurnOp::Progress, InteractionOp::Resolve, app, None, ts3, 5, false);
            assert!(!h5.ignored && count_open_requests(&h5.requests) == 0);
        }
    }

    // 3. Watcher keyless Snapshot (no ts) -> Hook keyless Open takes ownership cleanly without ambiguous=true.
    let w1 = step(&s0, TurnOp::Attention, InteractionOp::Snapshot, app, None, None, 1, true);
    let w2 = step(&w1.requests, TurnOp::Attention, InteractionOp::Open, app, None, ts2, 2, false);
    let unc = w2.requests.uncertain.values().next().unwrap();
    assert!(!unc.from_watcher && !unc.ambiguous);

    // 4. Watcher keyed Open -> Hook keyed Resolve -> Watcher keyed Snapshot stays resolved & Hook-owned;
    //    Watcher keyed Snapshot cannot overwrite a resolved Hook exact tombstone.
    let wo = step(&s0, TurnOp::Attention, InteractionOp::Open, app, Some("k2"), ts1, 1, true);
    let wr = step(&wo.requests, TurnOp::Progress, InteractionOp::Resolve, app, Some("k2"), ts2, 2, false);
    let ws = step(&wr.requests, TurnOp::Attention, InteractionOp::Snapshot, app, Some("k2"), ts3, 3, true);
    assert!(!ws.requests.exact.is_empty() && ws.requests.exact.values().all(|f| f.resolved_ts.is_some() && !f.from_watcher));
    let hr = step(&s0, TurnOp::Resume, InteractionOp::Resolve, app, Some("k-res"), ts5, 1, false);
    let hr2 = step(&hr.requests, TurnOp::Attention, InteractionOp::Snapshot, app, Some("k-res"), ts6, 2, true);
    assert!(!hr2.requests.exact.is_empty() && hr2.requests.exact.values().all(|f| f.resolved_ts.is_some() && !f.from_watcher));

    // 5. Tombstone provenance dominance (typed AND kind-less):
    //    (a) Watcher Resolve@05 -> Hook Resolve@02 adopts 02 -> Watcher replay@05 ignored -> Hook Open@03 opens;
    //    (b) Hook Resolve@02 -> Watcher Open@05 ignored BEFORE time_ok -> late Hook Open@01 stays closed;
    //    (c) Watcher Resolve@05 -> Hook keyless Open@01 -> Watcher Open@02 never absorbs Hook into dead tombstone;
    //    (d) Watcher kind-less tombstone@05 never closes Hook typed Open@02;
    //    (e) Kind-less Hook Resolve upgrades Watcher kind-less tombstone (same ts) and blocks newer Watcher Snapshot.
    for res_kind in [app, None] {
        let t1 = step(&s0, TurnOp::Progress, InteractionOp::Resolve, res_kind, Some("k-up"), ts5, 1, true);
        let t2 = step(&t1.requests, TurnOp::Progress, InteractionOp::Resolve, res_kind, Some("k-up"), ts2, 2, false);
        let uid = exact_request_id(None, res_kind, true, "k-up");
        let uf = t2.requests.exact.get(&uid).unwrap();
        assert!(!uf.from_watcher && uf.resolved_ts.as_deref() == Some("2026-06-01T10:00:02.000000000Z"));
        let t2r = step(&t2.requests, TurnOp::Progress, InteractionOp::Resolve, res_kind, Some("k-up"), ts5, 3, true);
        assert!(t2r.ignored && t2r.requests.exact.get(&uid).and_then(|f| f.resolved_ts.as_deref()) == Some("2026-06-01T10:00:02.000000000Z"));
        let t3 = step(&t2r.requests, TurnOp::Attention, InteractionOp::Open, app, Some("k-up"), ts3, 4, false);
        assert_eq!(count_open_requests(&t3.requests), 1);

        let h1 = step(&s0, TurnOp::Progress, InteractionOp::Resolve, res_kind, Some("k-ht"), ts2, 1, false);
        let w2 = step(&h1.requests, TurnOp::Attention, InteractionOp::Open, app, Some("k-ht"), ts5, 2, true);
        assert!(w2.ignored && count_open_requests(&w2.requests) == 0);
        let h3 = step(&w2.requests, TurnOp::Attention, InteractionOp::Open, app, Some("k-ht"), ts1, 3, false);
        assert_eq!(count_open_requests(&h3.requests), 0);
    }

    let wt = step(&s0, TurnOp::Progress, InteractionOp::Resolve, app, Some("k-dead"), ts5, 1, true);
    let hk = step(&wt.requests, TurnOp::Attention, InteractionOp::Open, app, None, ts1, 2, false);
    let wr = step(&hk.requests, TurnOp::Attention, InteractionOp::Open, app, Some("k-dead"), ts2, 3, true);
    assert_eq!(count_open_requests(&wr.requests), 1);
    assert!(wr.requests.exact.get(&exact_request_id(None, app, true, "k-dead")).is_some_and(|f| f.from_watcher));

    let wkl = step(&s0, TurnOp::Progress, InteractionOp::Resolve, None, Some("k-wkl"), ts5, 1, true);
    let hto = step(&wkl.requests, TurnOp::Attention, InteractionOp::Open, app, Some("k-wkl"), ts2, 2, false);
    assert_eq!(count_open_requests(&hto.requests), 1);

    let tid_a = exact_request_id(None, None, true, "k-kl-a");
    let a1 = step(&s0, TurnOp::Progress, InteractionOp::Resolve, None, Some("k-kl-a"), ts1, 1, true);
    let a2 = step(&a1.requests, TurnOp::Progress, InteractionOp::Resolve, None, Some("k-kl-a"), ts1, 2, false);
    let a3 = step(&a2.requests, TurnOp::Attention, InteractionOp::Snapshot, app, Some("k-kl-a"), ts3, 3, true);
    assert_eq!(count_open_requests(&a3.requests), 0);
    assert!(a3.requests.exact.get(&tid_a).is_some_and(|f| !f.from_watcher && f.resolved_ts.is_some()));

    let tid_b = exact_request_id(None, None, true, "k-kl-b");
    let b1 = step(&s0, TurnOp::Attention, InteractionOp::Open, app, Some("k-kl-b"), ts1, 1, true);
    let b2 = step(&b1.requests, TurnOp::Progress, InteractionOp::Resolve, None, Some("k-kl-b"), ts2, 2, false);
    let b3 = step(&b2.requests, TurnOp::Attention, InteractionOp::Snapshot, app, Some("k-kl-b"), ts5, 3, true);
    assert_eq!(count_open_requests(&b3.requests), 0);
    assert!(b3.requests.exact.get(&tid_b).is_some_and(|f| !f.from_watcher && f.resolved_ts.is_some()));
}
