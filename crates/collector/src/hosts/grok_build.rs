//! Grok Build / Cursor collector (Core process tracking + Enhancer SQLite metadata + Accelerator wake socket).
//! Explicitly ZERO `molten.log` reading anywhere:
//! failed turns remain raw `failed` without text log scraping.

use crate::hosts::{
    conversation_presentation_from_parts, delegation_from_process, is_worker_stop_unconfirmed,
    process_failed_failure, process_incomplete_failure, submit_core_sample, CollectorPaths,
    GuardedEnhancer, GuardedResult, ReadMarkerBook, SampleMeta,
};
use crate::worker::{DatabaseReaderClient, DEFAULT_READER_TIMEOUT};
use coding_lights_core::health::{MonitorSource, SampleCoverage};
use coding_lights_core::hosts::{is_uuid_lower, BuiltinHostLane};
use coding_lights_core::internal_event::{
    InternalEvent, InternalPresentationEvent, InternalPresenceEvent, InternalReadReceiptEvent,
    InternalSessionEndEvent, InternalWorkspace,
};
use coding_lights_core::time_util::{format_iso_ms, parse_timestamp_ms};
use coding_lights_core::types::{
    ClientSurface, EventPlatform, EventVia, PresenceScope, ReadReceiptSurface,
};
use coding_lights_engine::EngineHandle;
use coding_lights_os_lite::identity::grok_build_process_task_id;
use coding_lights_os_lite::process::{
    resolve_process_orchestration, sanitize_tty, CwdObservation, ProcessEnumerator, ProcessRow,
};
use coding_lights_os_lite::reader_protocol::GrokBuildMetadataRequest;
use coding_lights_os_lite::workspace::resolve_workspace_identity;
use std::collections::{BTreeMap, BTreeSet};
use tokio::sync::watch;

pub const GROK_BUILD_APPLICATION_PRESENCE_PROJECT_ID: &str = "grok-build-application-presence";
const GROK_BUILD_HOOK_PREFIX: &str = "grok-build-hook-";
const GROK_BUILD_PROCESS_LIMIT: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GrokProcessFamily {
    DesktopApp,
    AgentCli,
    ExtensionHost,
    DetachedWorker,
}

fn classify_grok_process(row: &ProcessRow) -> Option<GrokProcessFamily> {
    if row.is_zombie_or_exiting() {
        return None;
    }
    let exe = row.executable.trim();
    if exe.is_empty() {
        return None;
    }
    if exe.starts_with('/')
        && exe.ends_with("/Library/Application Support/Cursor/User/globalStorage/anysphere.cursor-agent-worker/agent-cli/.local/bin/cursor-agent")
        && sanitize_tty(&row.terminal_tty).is_none()
    {
        return Some(GrokProcessFamily::DetachedWorker);
    }
    let lower = exe.to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or("");
    if base == "cursor-agent" || base == "grok-build" {
        return Some(GrokProcessFamily::AgentCli);
    }
    if lower.ends_with("/cursor.app/contents/macos/cursor")
        || lower.ends_with("/grok build.app/contents/macos/cursor")
        || base == "cursor"
    {
        return Some(GrokProcessFamily::DesktopApp);
    }
    if exe.starts_with("Cursor Helper (Plugin): extension-host") {
        return Some(GrokProcessFamily::ExtensionHost);
    }
    None
}

#[derive(Debug)]
pub struct GrokBuildPollOutcome {
    pub host_present: bool,
    pub coverage: SampleCoverage,
    pub enhancer_failed: bool,
    pub applied_receipt_count: usize,
    pub worker_stop_unconfirmed: bool,
}

pub struct GrokBuildCollector {
    paths: CollectorPaths,
    cwd_cache: BTreeMap<u32, ((u64, u64), String, i64)>,
    seen_unread_generations: BTreeMap<String, String>,
    read_markers: ReadMarkerBook,
}

impl GrokBuildCollector {
    pub fn new(paths: CollectorPaths) -> Self {
        Self {
            paths,
            cwd_cache: BTreeMap::new(),
            seen_unread_generations: BTreeMap::new(),
            read_markers: ReadMarkerBook::new(),
        }
    }

    pub fn reset_metadata_state(&mut self) {
        self.read_markers.clear();
        self.seen_unread_generations.clear();
    }

    pub async fn poll_once(
        &mut self,
        engine: &EngineHandle,
        enumerator: &dyn ProcessEnumerator,
        reader: Option<&dyn DatabaseReaderClient>,
        meta: SampleMeta,
        cancel: watch::Receiver<bool>,
    ) -> Result<GrokBuildPollOutcome, &'static str> {
        let auth_epoch = meta.auth_epoch;
        let started_ms = engine.now_ms();
        let source = MonitorSource::HostPoll {
            lane: BuiltinHostLane::GrokBuild,
        };
        let snap = enumerator.enumerate_snapshot(started_ms);
        let mut partial = !snap.is_complete();
        let mut core_cwd_failed = false;

        let mut matched: Vec<(&ProcessRow, GrokProcessFamily)> = Vec::new();
        for row in &snap.rows {
            if let Some(fam) = classify_grok_process(row) {
                if matched.len() >= GROK_BUILD_PROCESS_LIMIT {
                    partial = true;
                    break;
                }
                matched.push((row, fam));
            }
        }

        let live_pids: BTreeSet<u32> = matched.iter().map(|(r, _)| r.pid).collect();
        self.cwd_cache.retain(|pid, _| live_pids.contains(pid));

        let now_ms = engine.now_ms();
        let ts = format_iso_ms(now_ms);
        let mut host_present = false;
        let mut detached_present = false;
        let mut live_task_ids = BTreeSet::new();

        for (row, family) in &matched {
            if *family == GrokProcessFamily::DetachedWorker {
                detached_present = true;
                continue;
            }
            host_present = true;
            let Some(task_id) = grok_build_process_task_id(row.pid, &row.start_identity) else {
                continue;
            };
            if *family == GrokProcessFamily::DesktopApp {
                live_task_ids.insert(task_id.clone());
                let ev = InternalEvent::Presence(InternalPresenceEvent {
                    agent: "grok-build".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: GROK_BUILD_APPLICATION_PRESENCE_PROJECT_ID.to_owned(),
                    task_id,
                    scope: PresenceScope::Host,
                    timestamp: Some(ts.clone()),
                    workspace: InternalWorkspace::named("Grok Build", ""),
                    surface: Some(ClientSurface::Desktop),
                    tty: None,
                    delegation: None,
                });
                engine.process_collector_event(auth_epoch, &source, meta.run, ev)?;
                continue;
            }

            let cwd_opt = match row.cwd.clone() {
                Some(c) if !c.is_empty() => Some(c),
                _ => {
                    let cached = self
                        .cwd_cache
                        .get(&row.pid)
                        .filter(|(b, _, at)| *b == row.birth_us && now_ms - *at < 300_000)
                        .map(|(_, p, _)| p.clone());
                    if let Some(c) = cached {
                        Some(c)
                    } else {
                        match enumerator.observe_cwd(row) {
                            CwdObservation::Resolved { path } => {
                                self.cwd_cache.insert(row.pid, (row.birth_us, path.clone(), now_ms));
                                Some(path)
                            }
                            CwdObservation::ProcessExited | CwdObservation::PidReused => {
                                self.cwd_cache.remove(&row.pid);
                                continue;
                            }
                            CwdObservation::CoreReadFailed => {
                                core_cwd_failed = true;
                                continue;
                            }
                            CwdObservation::OptionalMetadataUnavailable
                            | CwdObservation::WindowsCwdUnavailable => None,
                        }
                    }
                }
            };
            let Some(cwd) = cwd_opt else {
                continue;
            };
            let Some(ident) = resolve_workspace_identity(&cwd, Some(&self.paths.support_dir)) else {
                continue;
            };
            let delegation = if *family == GrokProcessFamily::AgentCli {
                resolve_process_orchestration(&snap.rows, row.pid, "grok-build")
                    .and_then(delegation_from_process)
            } else {
                None
            };
            let tty = sanitize_tty(&row.terminal_tty);
            let surface =
                if *family == GrokProcessFamily::AgentCli && delegation.is_none() && tty.is_some() {
                    ClientSurface::Terminal
                } else if *family == GrokProcessFamily::ExtensionHost {
                    ClientSurface::Desktop
                } else {
                    ClientSurface::Unknown
                };
            live_task_ids.insert(task_id.clone());
            let scope = if surface == ClientSurface::Desktop {
                PresenceScope::Host
            } else {
                PresenceScope::Project
            };
            let ev = InternalEvent::Presence(InternalPresenceEvent {
                agent: "grok-build".to_owned(),
                platform: EventPlatform::Macos,
                project_id: ident.project_id,
                task_id,
                scope,
                timestamp: Some(ts.clone()),
                workspace: InternalWorkspace::named(ident.project_name, ident.project_path),
                surface: Some(surface),
                tty: None,
                delegation,
            });
            engine.process_collector_event(auth_epoch, &source, meta.run, ev)?;
        }

        if !partial && !core_cwd_failed {
            let to_retire = engine.with_engine(|e| {
                e.observe_collector_watcher_lease(
                    auth_epoch,
                    &source,
                    meta.run,
                    BuiltinHostLane::GrokBuild.macos_watcher_lease(),
                    now_ms,
                );
                let mut retire = Vec::new();
                for p in e.store().presence.values() {
                    if p.agent != "grok-build" || p.platform.as_str() != "macos" {
                        continue;
                    }
                    if p.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if !live_task_ids.contains(&p.task_id) {
                        retire.push((p.project_id.clone(), p.task_id.clone(), p.generation.clone()));
                    }
                }
                if !host_present && !detached_present {
                    for s in e.store().sessions.values() {
                        if s.agent != "grok-build" || s.platform.as_str() != "macos" {
                            continue;
                        }
                        if s.observed_at_ms >= snap.collected_at_ms {
                            continue;
                        }
                        retire.push((
                            s.location.project_id.clone(),
                            s.task_id.clone(),
                            s.generation.clone(),
                        ));
                    }
                }
                retire
            });

            for (proj_id, task_id, generation) in to_retire {
                let end_ev = InternalEvent::SessionEnd(InternalSessionEndEvent {
                    agent: "grok-build".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: proj_id,
                    task_id,
                    expected_generation: Some(generation),
                    backfill: false,
                    timestamp: Some(ts.clone()),
                    surface: None,
                    tty: None,
                });
                let _ = engine.process_collector_event(auth_epoch, &source, meta.run, end_ev)?;
            }
        }

        // Core health report is submitted IMMEDIATELY after process enumeration/reconciliation,
        // BEFORE optional SQLite Enhancer runs so slow Enhancers NEVER delay or red-light core!
        let (coverage, failure) = if core_cwd_failed {
            (SampleCoverage::Failed, Some(process_failed_failure()))
        } else if partial {
            (SampleCoverage::Partial, Some(process_incomplete_failure()))
        } else {
            (SampleCoverage::Complete, None)
        };
        let core_duration = engine.now_ms().saturating_sub(started_ms);
        submit_core_sample(engine, meta, source.clone(), coverage, failure, core_duration)?;

        // Enhancer: Grok Build SQLite metadata via isolated `database-reader` (strict non-fallback
        // when modern session.sqlite exists; ZERO `molten.log`; failure NEVER turns light red!).
        let mut enhancer_failed = false;
        let mut applied_receipt_count = 0usize;
        let mut worker_stop_unconfirmed = false;
        let runtime_config_path = self.paths.runtime_config_path.clone();
        let metadata_guard = GuardedEnhancer::new(&runtime_config_path, |cfg| {
            cfg.grok_build_conversation_metadata_access_enabled
        });
        let metadata_allowed = metadata_guard.check_or_clear(|| {
            self.read_markers.clear();
            self.seen_unread_generations.clear();
            let _ = engine.sync_host_disk_consent(
                auth_epoch,
                BuiltinHostLane::GrokBuild,
                false,
                true,
            );
        });
        if metadata_allowed {
            let _ = engine.sync_host_disk_consent(
                auth_epoch,
                BuiltinHostLane::GrokBuild,
                true,
                true,
            );
        }
        if metadata_allowed
            && host_present
            && let Some(reader_client) = reader
        {
            struct GrokHookRow {
                proj_id: String,
                task_id: String,
                conv_id: String,
                generation: String,
                pending_reply: Option<(Option<String>, i64)>,
                already_viewed: bool,
            }
            let hook_rows: Vec<GrokHookRow> = engine.with_engine(|e| {
                let mut list = Vec::new();
                for s in e.store().sessions.values() {
                    if s.agent != "grok-build"
                        || s.platform.as_str() != "macos"
                        || s.owner.tty.is_some()
                    {
                        continue;
                    }
                    let Some(conv_id) = s.task_id.strip_prefix(GROK_BUILD_HOOK_PREFIX) else {
                        continue;
                    };
                    if !is_uuid_lower(conv_id) {
                        continue;
                    }
                    let (pending_reply, already_viewed) = match s.execution.current.reply.as_ref() {
                        Some(r) if r.viewed_at_ms.is_none() => (
                            Some((r.completion_id.clone(), parse_timestamp_ms(Some(&r.occurred_at)))),
                            false,
                        ),
                        Some(_) => (None, true),
                        None => (None, false),
                    };
                    list.push(GrokHookRow {
                        proj_id: s.location.project_id.clone(),
                        task_id: s.task_id.clone(),
                        conv_id: conv_id.to_owned(),
                        generation: s.generation.clone(),
                        pending_reply,
                        already_viewed,
                    });
                }
                // Prioritize pending unread replies first, then confirmed/active for watermark baseline & titles.
                list.sort_by_key(|row| if row.pending_reply.is_some() { 0u8 } else if row.already_viewed { 1 } else { 2 });
                list.truncate(32);
                list
            });

            if !hook_rows.is_empty() {
                let view_ids: Vec<String> = hook_rows
                    .iter()
                    .filter(|r| r.pending_reply.is_some() || r.already_viewed)
                    .map(|r| r.conv_id.clone())
                    .collect();
                let active_task_ids: BTreeSet<String> =
                    hook_rows.iter().map(|r| r.task_id.clone()).collect();
                self.seen_unread_generations
                    .retain(|tid, _| active_task_ids.contains(tid));
                let presentation_ids: Vec<String> =
                    hook_rows.iter().map(|r| r.conv_id.clone()).collect();
                let req = GrokBuildMetadataRequest {
                    home_dir: self.paths.home_dir.to_string_lossy().into_owned(),
                    view_ids,
                    presentation_ids,
                };
                match metadata_guard
                    .run_guarded(
                        |_| reader_client.grok_build_metadata(req, DEFAULT_READER_TIMEOUT, cancel),
                        || true,
                        || {
                            self.read_markers.clear();
                            self.seen_unread_generations.clear();
                            let _ = engine.sync_host_disk_consent(
                                auth_epoch,
                                BuiltinHostLane::GrokBuild,
                                false,
                                true,
                            );
                        },
                    )
                    .await
                {
                    GuardedResult::Ready { value: resp, .. } => {
                        for mut row in hook_rows {
                            let is_modern = resp.modern_session_ids.contains(&row.conv_id);
                            if let Some(view_state) = resp.states.get(&row.conv_id) {
                                // Record confirmed watermark baseline for tasks already viewed
                                // via foreground/jump using the MAX of marks_at_ms and last_updated_at_ms
                                // so a lagging mark can NEVER set a falsely low baseline for a newer turn!
                                if row.already_viewed {
                                    let baseline = if is_modern {
                                        [view_state.marks_at_ms, view_state.last_updated_at_ms]
                                            .into_iter()
                                            .flatten()
                                            .max()
                                    } else {
                                        view_state.last_updated_at_ms
                                    };
                                    if let Some(wm) = baseline {
                                        self.read_markers.remember(&row.task_id, wm, now_ms);
                                    }
                                } else if let Some((comp_id, reply_at_ms)) = row.pending_reply {
                                    if view_state.has_unread_messages == Some(1) {
                                        self.seen_unread_generations
                                            .insert(row.task_id.clone(), row.generation.clone());
                                    } else if view_state.has_unread_messages == Some(0) {
                                        let evidence_watermark = if is_modern {
                                            // Modern `session.sqlite` MUST verify `marks_at_ms >= last_updated_at_ms`
                                            // (when present) and pass strict `ReadMarkerBook::is_current` with
                                            // `last_updated_at_ms` as the independent turn-advance proof
                                            // (so a later mark on an OLD turn can NEVER unlock 500ms lag for a NEW reply!).
                                            let fresh_mark = view_state.marks_at_ms.filter(|&marks| {
                                                view_state
                                                    .last_updated_at_ms
                                                    .is_none_or(|updated| marks >= updated)
                                                    && self.read_markers.is_current(
                                                        &row.task_id,
                                                        reply_at_ms,
                                                        marks,
                                                        view_state.last_updated_at_ms,
                                                        500,
                                                        now_ms,
                                                    )
                                            });
                                            if let Some(marks) = fresh_mark {
                                                Some(marks)
                                            } else if self.seen_unread_generations.get(&row.task_id)
                                                == Some(&row.generation)
                                                && let Some(updated) = view_state.last_updated_at_ms
                                                && self.read_markers.is_current(
                                                    &row.task_id,
                                                    reply_at_ms,
                                                    updated,
                                                    Some(updated),
                                                    500,
                                                    now_ms,
                                                )
                                            {
                                                Some(updated)
                                            } else {
                                                None
                                            }
                                        } else {
                                            let seen_or_selected =
                                                self.seen_unread_generations.get(&row.task_id)
                                                    == Some(&row.generation)
                                                    || resp.selected_agent_id.as_deref()
                                                        == Some(row.conv_id.as_str());
                                            if seen_or_selected
                                                && let Some(updated) = view_state.last_updated_at_ms
                                                && self.read_markers.is_current(
                                                    &row.task_id,
                                                    reply_at_ms,
                                                    updated,
                                                    Some(updated),
                                                    500,
                                                    now_ms,
                                                )
                                            {
                                                Some(updated)
                                            } else {
                                                None
                                            }
                                        };

                                        if let Some(wm) = evidence_watermark {
                                            let ack = InternalEvent::ReadReceiptViewed(
                                                InternalReadReceiptEvent {
                                                    via: EventVia::Metadata,
                                                    agent: "grok-build".to_owned(),
                                                    platform: EventPlatform::Macos,
                                                    project_id: row.proj_id.clone(),
                                                    task_id: row.task_id.clone(),
                                                    expected_generation: row.generation.clone(),
                                                    completion_id: comp_id,
                                                    surface: ReadReceiptSurface::Desktop,
                                                    tty: None,
                                                },
                                            );
                                            if let Ok(out) = engine.process_collector_event(
                                                auth_epoch,
                                                &source,
                                                meta.run,
                                                ack,
                                            ) && out.decision.ok
                                            {
                                                self.seen_unread_generations.remove(&row.task_id);
                                                self.read_markers.remember(&row.task_id, wm, now_ms);
                                                applied_receipt_count += 1;
                                                if let Some(new_gen) = out
                                                    .snapshot
                                                    .projects
                                                    .iter()
                                                    .flat_map(|p| p.tasks.iter())
                                                    .find(|t| {
                                                        t.project_id == row.proj_id
                                                            && t.task_id == row.task_id
                                                            && t.agent == "grok-build"
                                                    })
                                                    .map(|t| t.generation.clone())
                                                {
                                                    row.generation = new_gen;
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            // Submit Grok Build conversation titles & lineage presentations!
                            if let Some(pres_opt) = resp.presentations.get(&row.conv_id) {
                                let conversation = match pres_opt {
                                    Some(pres) => {
                                        let Some(conv) = conversation_presentation_from_parts(
                                            pres.id.clone(),
                                            pres.title.clone(),
                                            pres.parent_id.clone(),
                                            pres.parent_title.clone(),
                                            pres.relation.as_deref(),
                                        ) else {
                                            continue;
                                        };
                                        Some(conv)
                                    }
                                    None => None,
                                };
                                let ev = InternalEvent::Presentation(InternalPresentationEvent {
                                    agent: "grok-build".to_owned(),
                                    platform: EventPlatform::Macos,
                                    project_id: row.proj_id,
                                    task_id: row.task_id,
                                    expected_generation: row.generation,
                                    host_session_id: None,
                                    timestamp: None,
                                    conversation,
                                });
                                let _ = engine.process_collector_event(
                                    auth_epoch,
                                    &source,
                                    meta.run,
                                    ev,
                                );
                            }
                        }
                    }
                    GuardedResult::Revoked => {}
                    GuardedResult::Failed { error, .. } => {
                        enhancer_failed = true;
                        if is_worker_stop_unconfirmed(&error) {
                            worker_stop_unconfirmed = true;
                        }
                    }
                }
            }
        }

        Ok(GrokBuildPollOutcome {
            host_present,
            coverage,
            enhancer_failed,
            applied_receipt_count,
            worker_stop_unconfirmed,
        })
    }
}
