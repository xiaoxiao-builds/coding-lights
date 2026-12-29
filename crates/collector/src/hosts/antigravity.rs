use crate::hosts::{
    is_worker_stop_unconfirmed, process_incomplete_failure, submit_core_sample, CollectorPaths,
    GuardedEnhancer, GuardedResult, SampleMeta,
};
use crate::worker::{DatabaseReaderClient, WorkerError, DEFAULT_READER_TIMEOUT};
use coding_lights_core::health::{
    CollectorFailure, FailureCause, FailureStage, MonitorSource, SampleCoverage,
};
use coding_lights_core::hosts::{is_antigravity_conversation_id, BuiltinHostLane};
use coding_lights_core::internal_event::{
    InternalEvent, InternalPresentationEvent, InternalPresenceEvent, InternalReadReceiptEvent,
    InternalSessionEndEvent, InternalTurnAttentionEvent, InternalTurnBeginEvent,
    InternalTurnIdleEvent, InternalTurnReplyBackfillEvent, InternalWorkspace,
    InternalWorkspaceMetadataEvent,
};
use coding_lights_core::signal::derive_signal;
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::{
    AttentionKind, ClientSurface, ConversationPresentation, EventPlatform, EventVia,
    PresenceScope, ReadReceiptSurface, ANTIGRAVITY_APP_PROJECT_ID,
};
use coding_lights_engine::EngineHandle;
use coding_lights_os_lite::identity::antigravity_process_task_id;
use coding_lights_os_lite::process::{sanitize_tty, ProcessEnumerator};
use coding_lights_os_lite::reader_protocol::{
    AntigravityAttentionKind, AntigravityAttentionRequest, AntigravityTrackedTask,
};
use coding_lights_os_lite::workspace::resolve_workspace_identity;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::watch;

const APP_EXECUTABLE_SUFFIX: &str = "/Antigravity.app/Contents/MacOS/Antigravity";
const ANTIGRAVITY_UNLINKED_PROJECT_ID: &str = "antigravity-unlinked";

#[derive(Debug)]
pub struct AntigravityPollOutcome {
    pub app_open: bool,
    pub host_coverage: SampleCoverage,
    pub attention_expected: bool,
    pub attention_coverage: Option<SampleCoverage>,
    pub worker_stop_unconfirmed: bool,
}

pub struct AntigravityCollector {
    paths: CollectorPaths,
    reader_timeout: Duration,
}

impl AntigravityCollector {
    pub fn new(paths: CollectorPaths) -> Self {
        Self {
            paths,
            reader_timeout: DEFAULT_READER_TIMEOUT,
        }
    }

    pub fn with_reader_timeout(mut self, timeout: Duration) -> Self {
        self.reader_timeout = timeout;
        self
    }

    pub fn reset_metadata_state(&mut self) {}

    pub fn reset_data_access_state(&mut self) {}

    pub fn summaries_db_path(&self) -> PathBuf {
        self.paths
            .home_dir
            .join(".gemini")
            .join("antigravity")
            .join("conversation_summaries.db")
    }

    pub async fn poll_once(
        &mut self,
        engine: &EngineHandle,
        enumerator: &dyn ProcessEnumerator,
        reader: &dyn DatabaseReaderClient,
        meta: SampleMeta,
        cancel: watch::Receiver<bool>,
    ) -> Result<AntigravityPollOutcome, &'static str> {
        let auth_epoch = meta.auth_epoch;
        let started_ms = engine.now_ms();
        let host_source = MonitorSource::HostPoll {
            lane: BuiltinHostLane::Antigravity,
        };
        let snap = enumerator.enumerate_snapshot(started_ms);
        let partial_proc = !snap.is_complete();

        let mut app_task_ids = BTreeSet::new();
        let mut live_cli_ttys = BTreeSet::new();
        let mut desktop_open = false;

        for row in &snap.rows {
            if row.is_zombie_or_exiting() {
                continue;
            }
            if row.executable.starts_with('/') && row.executable.ends_with(APP_EXECUTABLE_SUFFIX)
                && let Some(tid) = antigravity_process_task_id(row.pid, &row.start_identity)
            {
                desktop_open = true;
                app_task_ids.insert(tid);
            } else if row.executable.rsplit('/').next() == Some("agy")
                && let Some(tty) = sanitize_tty(&row.terminal_tty)
            {
                live_cli_ttys.insert(tty);
            }
        }

        let app_open = desktop_open || !live_cli_ttys.is_empty();
        let now_ms = engine.now_ms();
        let ts = format_iso_ms(now_ms);

        for tid in &app_task_ids {
            let ev = InternalEvent::Presence(InternalPresenceEvent {
                agent: "antigravity".to_owned(),
                platform: EventPlatform::Macos,
                project_id: ANTIGRAVITY_APP_PROJECT_ID.to_owned(),
                task_id: tid.clone(),
                scope: PresenceScope::Host,
                timestamp: Some(ts.clone()),
                workspace: InternalWorkspace::named("Antigravity", ""),
                surface: Some(ClientSurface::Desktop),
                tty: None,
                delegation: None,
            });
            engine.process_collector_event(auth_epoch, &host_source, meta.run, ev)?;
        }

        if !partial_proc {
            let to_retire = engine.with_engine(|e| {
                if app_open {
                    e.observe_collector_watcher_lease(
                        auth_epoch,
                        &host_source,
                        meta.run,
                        BuiltinHostLane::Antigravity.macos_watcher_lease(),
                        now_ms,
                    );
                }
                let mut retire = Vec::new();
                for p in e.store().presence.values() {
                    if p.agent != "antigravity" || p.platform.as_str() != "macos" {
                        continue;
                    }
                    if p.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if p.project_id == ANTIGRAVITY_APP_PROJECT_ID && !app_task_ids.contains(&p.task_id)
                    {
                        retire.push((p.project_id.clone(), p.task_id.clone(), p.generation.clone(), None));
                    }
                }
                for s in e.store().sessions.values() {
                    if s.agent != "antigravity" || s.platform.as_str() != "macos" {
                        continue;
                    }
                    if s.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if s.owner.surface == Some(ClientSurface::Terminal)
                        && let Some(ref tty) = s.owner.tty
                        && !live_cli_ttys.contains(tty)
                    {
                        retire.push((
                            s.location.project_id.clone(),
                            s.task_id.clone(),
                            s.generation.clone(),
                            Some(tty.clone()),
                        ));
                    }
                }
                retire
            });

            for (proj_id, task_id, generation, tty_opt) in to_retire {
                let surface = tty_opt.as_ref().map(|_| ClientSurface::Terminal);
                let ev = InternalEvent::SessionEnd(InternalSessionEndEvent {
                    agent: "antigravity".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: proj_id,
                    task_id,
                    expected_generation: Some(generation),
                    backfill: false,
                    timestamp: Some(ts.clone()),
                    surface,
                    tty: tty_opt,
                });
                let _ = engine.process_collector_event(auth_epoch, &host_source, meta.run, ev)?;
            }
        }

        let host_coverage = if partial_proc {
            SampleCoverage::Partial
        } else {
            SampleCoverage::Complete
        };
        let host_failure = partial_proc.then(process_incomplete_failure);
        submit_core_sample(
            engine,
            meta,
            host_source,
            host_coverage,
            host_failure,
            engine.now_ms().saturating_sub(started_ms),
        )?;

        // Core 2: Independent `MonitorSource::AntigravityAttention` check.
        let hook_guard = GuardedEnhancer::new(&self.paths.runtime_config_path, |cfg| {
            cfg.antigravity_hook_access_enabled
        });
        let pre_cfg = hook_guard.read_allowed();
        let hook_access = pre_cfg.is_some();
        let title_access_pre = pre_cfg
            .as_ref()
            .is_some_and(|cfg| cfg.antigravity_conversation_metadata_access_enabled);
        let _ = engine.sync_host_disk_consent(
            auth_epoch,
            BuiltinHostLane::Antigravity,
            title_access_pre,
            hook_access,
        );

        let tracked_tasks: Vec<(String, String, Option<String>, AntigravityTrackedTask)> = engine.with_engine(|e| {
            let ctx = e.store().signal_context();
            let mut out = Vec::new();
            for s in e.store().sessions.values() {
                if s.agent != "antigravity"
                    || s.platform.as_str() != "macos"
                    || s.owner.surface != Some(ClientSurface::Desktop)
                    || s.owner.tty.is_some()
                    || !is_antigravity_conversation_id(&s.task_id)
                {
                    continue;
                }
                let sig = derive_signal(s, Some(&ctx), now_ms);
                // Use `changed_at_ms` (state-transition / reply occurrence timestamp) rather than
                // `observed_at_ms`, which advances on every poll and would otherwise push the
                // read-receipt floor past the user's real click timestamp in `conversation_summaries.db`.
                let updated_ms = s.changed_at_ms;
                let has_delegation = e.store().has_active_delegated_model(&s.key)
                    || e.store().delegations.values().any(|d| {
                        !d.released && d.parent_key.as_deref() == Some(s.key.as_str())
                    });
                // Never pass previously cached titles back into the reader when title consent is off!
                let current_title = title_access_pre.then(|| {
                    e.store()
                        .presentations
                        .get(&s.key)
                        .and_then(|p| p.value.title.clone())
                }).flatten();
                let reply_completion_id = s
                    .execution
                    .current
                    .reply
                    .as_ref()
                    .and_then(|r| r.completion_id.clone());
                out.push((
                    s.location.project_id.clone(),
                    s.generation.clone(),
                    reply_completion_id,
                    AntigravityTrackedTask {
                        task_id: s.task_id.clone(),
                        status: sig.status,
                        updated_at_ms: updated_ms,
                        backfill: s
                            .execution
                            .current
                            .reply
                            .as_ref()
                            .is_some_and(|r| r.backfill),
                        has_active_delegation: has_delegation,
                        current_title,
                        current_sidebar_project_id: s.location.sidebar_project_id.clone(),
                    },
                ));
            }
            out
        });

        let db_path = self.summaries_db_path();
        let db_exists = std::fs::symlink_metadata(&db_path).is_ok();

        // When Antigravity is NOT running, has NO tracked desktop tasks
        // awaiting reconciliation, and `conversation_summaries.db` does NOT exist (or hook access
        // is disabled), do NOT permanently red-light!
        if !hook_access || (!desktop_open && tracked_tasks.is_empty() && !db_exists) {
            if hook_access {
                let _ = engine.set_antigravity_attention_expected_for_epoch(
                    auth_epoch,
                    meta.run,
                    false,
                );
            }
            return Ok(AntigravityPollOutcome {
                app_open,
                host_coverage,
                attention_expected: false,
                attention_coverage: None,
                worker_stop_unconfirmed: false,
            });
        }

        let _ = engine.set_antigravity_attention_expected_for_epoch(auth_epoch, meta.run, true);
        let batch_overflow = tracked_tasks.len() > 32;
        let tracked_meta: BTreeMap<String, (String, String)> = tracked_tasks
            .iter()
            .map(|(proj, generation, _, t)| (t.task_id.clone(), (proj.clone(), generation.clone())))
            .collect();
        let tracked_completion_ids: BTreeMap<String, Option<String>> = tracked_tasks
            .iter()
            .map(|(_, _, cid, t)| (t.task_id.clone(), cid.clone()))
            .collect();
        let tracked_list: Vec<AntigravityTrackedTask> = tracked_tasks
            .into_iter()
            .take(32)
            .map(|(_, _, _, t)| t)
            .collect();

        let attn_start = engine.now_ms();
        let reader_timeout = self.reader_timeout;
        let db_path_str = db_path.to_string_lossy().into_owned();
        let guarded_res = hook_guard
            .run_guarded(
                |snap| {
                    let include_titles = snap.antigravity_conversation_metadata_access_enabled;
                    let mut tasks = tracked_list;
                    if !include_titles {
                        for t in &mut tasks {
                            t.current_title = None;
                        }
                        let _ = engine.sync_host_disk_consent(
                            auth_epoch,
                            BuiltinHostLane::Antigravity,
                            false,
                            true,
                        );
                    }
                    let req = AntigravityAttentionRequest {
                        database_path: db_path_str,
                        desktop_open,
                        now_ms,
                        tracked_tasks: tasks,
                        include_titles,
                        include_receipts: true,
                        include_workspace_metadata: true,
                        batch_overflow,
                    };
                    reader.antigravity_attention(req, reader_timeout, cancel)
                },
                || true,
                || {
                    let _ = engine.sync_host_disk_consent(
                        auth_epoch,
                        BuiltinHostLane::Antigravity,
                        false,
                        false,
                    );
                },
            )
            .await;
        let attn_duration = engine.now_ms().saturating_sub(attn_start);

        match guarded_res {
            GuardedResult::Revoked => Ok(AntigravityPollOutcome {
                app_open,
                host_coverage,
                attention_expected: false,
                attention_coverage: None,
                worker_stop_unconfirmed: false,
            }),
            GuardedResult::Failed {
                error: err,
                revoked,
                post_config,
            } => {
                // Failed/Timeout -> compute worker stop confirmation FIRST so stale epoch on
                // revocation NEVER swallows `revocation-unconfirmed`!
                let worker_stop_unconfirmed = is_worker_stop_unconfirmed(&err);
                if revoked {
                    return Ok(AntigravityPollOutcome {
                        app_open,
                        host_coverage,
                        attention_expected: false,
                        attention_coverage: None,
                        worker_stop_unconfirmed,
                    });
                }
                // Even on DB failure/timeout, if title consent was revoked while hook
                // consent stayed on, clear cached titles immediately.
                if !post_config
                    .as_ref()
                    .is_some_and(|cfg| cfg.antigravity_conversation_metadata_access_enabled)
                {
                    let _ = engine.sync_host_disk_consent(
                        auth_epoch,
                        BuiltinHostLane::Antigravity,
                        false,
                        true,
                    );
                }
                let cause = if err == WorkerError::Timeout {
                    FailureCause::Timeout
                } else {
                    FailureCause::Failed
                };
                let submit_res = submit_core_sample(
                    engine,
                    meta,
                    MonitorSource::AntigravityAttention,
                    SampleCoverage::Failed,
                    Some(CollectorFailure {
                        stage: FailureStage::Lifecycle,
                        cause,
                    }),
                    attn_duration,
                );
                if worker_stop_unconfirmed {
                    return Ok(AntigravityPollOutcome {
                        app_open,
                        host_coverage,
                        attention_expected: true,
                        attention_coverage: Some(SampleCoverage::Failed),
                        worker_stop_unconfirmed: true,
                    });
                }
                submit_res?;
                Ok(AntigravityPollOutcome {
                    app_open,
                    host_coverage,
                    attention_expected: true,
                    attention_coverage: Some(SampleCoverage::Failed),
                    worker_stop_unconfirmed: false,
                })
            }
            GuardedResult::Ready {
                value: resp,
                post_config,
            } => {
                // 1. Positive attention findings are accepted under BOTH `Complete` and `Partial`.
                // Under `Partial`, NEVER emit replacement `interaction: { op: "snapshot" }`!
                // Only send additive `op: "attention"` so existing approval/input on the same session
                // can NEVER be overwritten by a partial sample.
                let is_complete = resp.coverage == SampleCoverage::Complete;
                let attn_source = MonitorSource::AntigravityAttention;
                // Keep `tracked_meta` immutable at pre-poll generations for ALL business state
                // transitions so a stale same-poll `idle_ids` entry can NEVER inherit a freshly
                // advanced generation from `TurnAttention` and wipe a real approval light.
                // Store refreshed `(project_id, generation)` in a separate map used ONLY for
                // post-lifecycle metadata (workspace/sidebar sync and `Presentation` titles).
                let mut metadata_targets: BTreeMap<String, (String, String)> = BTreeMap::new();
                let record_metadata_target = |targets: &mut BTreeMap<String, (String, String)>,
                                              out: &coding_lights_engine::ProcessEventOutput,
                                              task_id: &str| {
                    if out.decision.ok
                        && let Some((pid, new_gen)) = out
                            .snapshot
                            .projects
                            .iter()
                            .flat_map(|p| p.tasks.iter())
                            .find(|t| t.task_id == task_id && t.agent == "antigravity")
                            .map(|t| (t.project_id.clone(), t.generation.clone()))
                    {
                        targets.insert(task_id.to_owned(), (pid, new_gen));
                    }
                };
                if resp.coverage != SampleCoverage::Failed {
                    for finding in &resp.attention_findings {
                        let attention = match finding.attention {
                            AntigravityAttentionKind::WaitingApproval => AttentionKind::Approval,
                            AntigravityAttentionKind::WaitingInput => AttentionKind::Input,
                        };
                        if let Some((proj_id, generation)) = tracked_meta.get(&finding.conversation_id)
                        {
                            let ev = InternalEvent::TurnAttention(InternalTurnAttentionEvent {
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id.clone(),
                                task_id: finding.conversation_id.clone(),
                                attention,
                                expected_generation: Some(generation.clone()),
                                timestamp: None,
                                workspace: InternalWorkspace {
                                    sidebar_project_id: finding
                                        .sidebar_project_id
                                        .clone()
                                        .map(Some),
                                    ..Default::default()
                                },
                                surface: Some(ClientSurface::Desktop),
                                snapshot_interaction: is_complete,
                            });
                            let out = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            )?;
                            record_metadata_target(
                                &mut metadata_targets,
                                &out,
                                &finding.conversation_id,
                            );
                        } else {
                            let (proj_id, proj_name, cwd) = resolve_antigravity_project(
                                finding.workspace_root.as_deref(),
                                &self.paths.support_dir,
                            );
                            let linked = proj_id != ANTIGRAVITY_UNLINKED_PROJECT_ID;
                            let workspace = InternalWorkspace {
                                project_name: Some(proj_name),
                                cwd,
                                authoritative: linked,
                                sidebar_project_id: finding.sidebar_project_id.clone().map(Some),
                            };
                            let ev = InternalEvent::TurnAttention(InternalTurnAttentionEvent {
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id,
                                task_id: finding.conversation_id.clone(),
                                attention,
                                expected_generation: None,
                                timestamp: None,
                                workspace,
                                surface: Some(ClientSurface::Desktop),
                                snapshot_interaction: is_complete,
                            });
                            let _ = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            )?;
                        }
                    }

                    // Positive new running sessions: respect `requires_delegation`!
                    for running in &resp.new_running {
                        let (proj_id, proj_name, cwd) = resolve_antigravity_project(
                            running.workspace_root.as_deref(),
                            &self.paths.support_dir,
                        );
                        if running.requires_delegation {
                            let has_project_delegation = engine.with_engine(|e| {
                                e.store().sessions.values().any(|s| {
                                    s.location.project_id == proj_id
                                        && (e.store().has_active_delegated_model(&s.key)
                                            || e.store().delegations.values().any(|d| {
                                                !d.released
                                                    && d.parent_key.as_deref()
                                                        == Some(s.key.as_str())
                                            }))
                                })
                            });
                            if !has_project_delegation {
                                continue;
                            }
                        }
                        let linked = proj_id != ANTIGRAVITY_UNLINKED_PROJECT_ID;
                        let ev = InternalEvent::TurnBegin(InternalTurnBeginEvent {
                            agent: "antigravity".to_owned(),
                            platform: EventPlatform::Macos,
                            project_id: proj_id,
                            task_id: running.conversation_id.clone(),
                            expected_generation: None,
                            timestamp: None,
                            workspace: InternalWorkspace {
                                project_name: Some(proj_name),
                                cwd,
                                authoritative: linked,
                                sidebar_project_id: running.sidebar_project_id.clone().map(Some),
                            },
                            surface: Some(ClientSurface::Desktop),
                            snapshot_interaction: false,
                        });
                        let _ = engine.process_collector_event(
                            auth_epoch,
                            &attn_source,
                            meta.run,
                            ev,
                        )?;
                    }

                    // Publish cold-boot / startup unread completions discovered in DB!
                    for unread in &resp.unread {
                        let existing_linked = engine.with_engine(|e| {
                            e.store().sessions.values().find_map(|s| {
                                if s.agent == "antigravity"
                                    && s.task_id == unread.conversation_id
                                    && s.location.project_id != ANTIGRAVITY_APP_PROJECT_ID
                                    && s.location.project_id != ANTIGRAVITY_UNLINKED_PROJECT_ID
                                {
                                    let proj_name = e
                                        .store()
                                        .projects
                                        .get(&s.location.project_id)
                                        .map(|p| p.project_name.clone())
                                        .filter(|n| !n.is_empty())
                                        .unwrap_or_else(|| s.location.project_id.clone());
                                    Some((
                                        s.location.project_id.clone(),
                                        proj_name,
                                        s.location.cwd.clone(),
                                        s.generation.clone(),
                                    ))
                                } else {
                                    None
                                }
                            })
                        });
                        let (proj_id, proj_name, cwd, expected_gen, linked) =
                            if unread.workspace_root.is_none()
                                && let Some((pid, pname, pcwd, pgen)) = existing_linked
                            {
                                (pid, pname, pcwd, Some(pgen), true)
                            } else {
                                let (pid, pname, pcwd) = resolve_antigravity_project(
                                    unread.workspace_root.as_deref(),
                                    &self.paths.support_dir,
                                );
                                let is_linked = pid != ANTIGRAVITY_UNLINKED_PROJECT_ID;
                                let existing_gen = tracked_meta
                                    .get(&unread.conversation_id)
                                    .map(|(_, g)| g.clone());
                                (pid, pname, pcwd, existing_gen, is_linked)
                            };
                        let workspace = InternalWorkspace {
                            project_name: Some(proj_name),
                            cwd,
                            authoritative: linked,
                            sidebar_project_id: unread.sidebar_project_id.clone().map(Some),
                        };
                        let ev = InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                            agent: "antigravity".to_owned(),
                            platform: EventPlatform::Macos,
                            project_id: proj_id,
                            task_id: unread.conversation_id.clone(),
                            completion_id: unread.completion_id.clone(),
                            expected_generation: expected_gen,
                            timestamp: format_iso_ms(unread.modified_ms),
                            workspace,
                            surface: Some(ClientSurface::Desktop),
                        });
                        let _ = engine.process_collector_event(
                            auth_epoch,
                            &attn_source,
                            meta.run,
                            ev,
                        )?;
                    }
                }

                // 2. Negative transitions (clearing waiting attention, idle, retired, archived, viewed)
                //    are STRICTLY FORBIDDEN unless `resp.coverage == SampleCoverage::Complete`!
                if is_complete {
                    for id in &resp.resumed_running_ids {
                        if let Some((proj_id, generation)) = tracked_meta.get(id) {
                            let ev = InternalEvent::TurnBegin(InternalTurnBeginEvent {
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id.clone(),
                                task_id: id.clone(),
                                expected_generation: Some(generation.clone()),
                                timestamp: None,
                                workspace: InternalWorkspace::default(),
                                surface: Some(ClientSurface::Desktop),
                                snapshot_interaction: true,
                            });
                            let out = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            )?;
                            record_metadata_target(&mut metadata_targets, &out, id);
                        }
                    }
                    for id in &resp.idle_ids {
                        if let Some((proj_id, generation)) = tracked_meta.get(id) {
                            let ev = InternalEvent::TurnIdle(InternalTurnIdleEvent {
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id.clone(),
                                task_id: id.clone(),
                                expected_generation: Some(generation.clone()),
                                timestamp: None,
                                surface: Some(ClientSurface::Desktop),
                                snapshot_interaction: true,
                            });
                            let out = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            )?;
                            record_metadata_target(&mut metadata_targets, &out, id);
                        }
                    }
                    for id in &resp.viewed_ids {
                        if let Some((proj_id, generation)) = tracked_meta.get(id) {
                            let completion_id = tracked_completion_ids
                                .get(id)
                                .cloned()
                                .flatten();
                            let ev = InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
                                via: EventVia::Watcher,
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id.clone(),
                                task_id: id.clone(),
                                expected_generation: generation.clone(),
                                completion_id,
                                surface: ReadReceiptSurface::Desktop,
                                tty: None,
                            });
                            let out = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            )?;
                            record_metadata_target(&mut metadata_targets, &out, id);
                        }
                    }
                    for id in &resp.retired_ids {
                        if let Some((proj_id, generation)) = tracked_meta.get(id) {
                            let ev = InternalEvent::SessionEnd(InternalSessionEndEvent {
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id.clone(),
                                task_id: id.clone(),
                                expected_generation: Some(generation.clone()),
                                backfill: false,
                                timestamp: None,
                                surface: None,
                                tty: None,
                            });
                            let _ = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            )?;
                        }
                    }
                    for id in &resp.archived_ids {
                        if let Some((proj_id, generation)) = tracked_meta.get(id) {
                            let ev = InternalEvent::SessionEnd(InternalSessionEndEvent {
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id.clone(),
                                task_id: id.clone(),
                                expected_generation: Some(generation.clone()),
                                backfill: true,
                                timestamp: None,
                                surface: None,
                                tty: None,
                            });
                            let _ = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            )?;
                        }
                    }
                }

                // Sync authoritative workspace assignments and sidebar project UUIDs for tracked
                // desktop conversations (used by native AX sidebar navigation when folders are collapsed).
                if resp.coverage != SampleCoverage::Failed {
                    let ended_ids: BTreeSet<&str> = resp
                        .retired_ids
                        .iter()
                        .chain(resp.archived_ids.iter())
                        .map(String::as_str)
                        .collect();
                    let meta_ids: BTreeSet<&str> = resp
                        .workspace_assignments
                        .keys()
                        .chain(resp.sidebar_projects.keys())
                        .map(String::as_str)
                        .filter(|id| !ended_ids.contains(id))
                        .collect();
                    for id in meta_ids {
                        let Some((cur_proj_id, cur_gen)) = metadata_targets
                            .get(id)
                            .or_else(|| tracked_meta.get(id))
                            .cloned()
                        else {
                            continue;
                        };
                        let target_workspace =
                            resp.workspace_assignments.get(id).map(|root_opt| {
                                resolve_antigravity_project(
                                    root_opt.as_deref(),
                                    &self.paths.support_dir,
                                )
                            });
                        let sidebar_project_id = resp.sidebar_projects.get(id).cloned();
                        let ev = InternalEvent::WorkspaceMetadata(InternalWorkspaceMetadataEvent {
                            agent: "antigravity".to_owned(),
                            platform: EventPlatform::Macos,
                            project_id: cur_proj_id,
                            task_id: id.to_owned(),
                            expected_generation: cur_gen,
                            target_workspace,
                            sidebar_project_id,
                        });
                        if let Ok(out) = engine.process_collector_event(
                            auth_epoch,
                            &attn_source,
                            meta.run,
                            ev,
                        ) {
                            record_metadata_target(&mut metadata_targets, &out, id);
                        }
                    }
                }

                // Optional metadata enhancer (titles): clear cached presentations unconditionally
                // whenever title consent was revoked post-await (even on SampleCoverage::Failed).
                if !post_config.antigravity_conversation_metadata_access_enabled {
                    let _ = engine.sync_host_disk_consent(
                        auth_epoch,
                        BuiltinHostLane::Antigravity,
                        false,
                        true,
                    );
                } else if resp.coverage != SampleCoverage::Failed {
                    let _ = engine.sync_host_disk_consent(
                        auth_epoch,
                        BuiltinHostLane::Antigravity,
                        true,
                        true,
                    );
                    for (id, title_opt) in &resp.titles {
                        if let Some((proj_id, current_gen)) = metadata_targets
                            .get(id)
                            .or_else(|| tracked_meta.get(id))
                            .cloned()
                        {
                            let conversation = title_opt.as_ref().map(|title| {
                                ConversationPresentation {
                                    id: id.clone(),
                                    title: Some(title.clone()),
                                    parent_id: None,
                                    parent_title: None,
                                    relation: None,
                                }
                            });
                            let ev = InternalEvent::Presentation(InternalPresentationEvent {
                                agent: "antigravity".to_owned(),
                                platform: EventPlatform::Macos,
                                project_id: proj_id,
                                task_id: id.clone(),
                                expected_generation: current_gen,
                                host_session_id: None,
                                timestamp: None,
                                conversation,
                            });
                            let _ = engine.process_collector_event(
                                auth_epoch,
                                &attn_source,
                                meta.run,
                                ev,
                            );
                        }
                    }
                }

                let failure = match resp.coverage {
                    SampleCoverage::Complete => None,
                    SampleCoverage::Partial => Some(CollectorFailure {
                        stage: FailureStage::Lifecycle,
                        cause: FailureCause::Incomplete,
                    }),
                    SampleCoverage::Failed => Some(CollectorFailure {
                        stage: FailureStage::Lifecycle,
                        cause: FailureCause::Failed,
                    }),
                };
                submit_core_sample(
                    engine,
                    meta,
                    MonitorSource::AntigravityAttention,
                    resp.coverage,
                    failure,
                    attn_duration,
                )?;

                Ok(AntigravityPollOutcome {
                    app_open,
                    host_coverage,
                    attention_expected: true,
                    attention_coverage: Some(resp.coverage),
                    worker_stop_unconfirmed: false,
                })
            }
        }
    }
}

fn resolve_antigravity_project(
    root: Option<&str>,
    support_dir: &std::path::Path,
) -> (String, String, String) {
    if let Some(r) = root
        && let Some(ident) = resolve_workspace_identity(r, Some(support_dir))
        && ident.project_id != ANTIGRAVITY_APP_PROJECT_ID
        && ident.project_id != ANTIGRAVITY_UNLINKED_PROJECT_ID
    {
        return (ident.project_id, ident.project_name, ident.project_path);
    }
    (
        ANTIGRAVITY_UNLINKED_PROJECT_ID.to_owned(),
        "未关联项目".to_owned(),
        String::new(),
    )
}
