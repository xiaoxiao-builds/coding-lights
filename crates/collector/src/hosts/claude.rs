use crate::hosts::{
    delegation_from_process, process_failed_failure, process_incomplete_failure,
    submit_core_sample, CollectorPaths, GuardedEnhancer, ReadMarkerBook, SampleMeta,
};
use coding_lights_core::health::{
    CollectorFailure, FailureCause, FailureStage, MonitorSource, SampleCoverage,
};
use coding_lights_core::hosts::{
    is_claude_cli_process_task_id, is_claude_desktop_process_task_id, is_uuid_lower,
    BuiltinHostLane,
};
use coding_lights_core::internal_event::{
    InternalEvent, InternalPresentationEvent, InternalPresenceEvent, InternalReadReceiptEvent,
    InternalSessionEndEvent, InternalWorkspace,
};
use coding_lights_core::time_util::{format_iso_ms, parse_timestamp_ms};
use coding_lights_core::types::{
    ClientSurface, ConversationPresentation, ConversationRelation, EventPlatform, EventVia,
    PresenceScope, ReadReceiptSurface,
};
use coding_lights_engine::EngineHandle;
use coding_lights_os_lite::identity::claude_process_task_id;
use coding_lights_os_lite::private_files::ExclusiveDirectoryLock;
use coding_lights_os_lite::process::{
    cli_agent_from_executable, is_nested_cli_process, resolve_process_orchestration, sanitize_tty,
    CwdObservation, ProcessEnumerator, ProcessRow,
};
use coding_lights_os_lite::workspace::resolve_workspace_identity;
use std::collections::{BTreeMap, BTreeSet};

const CLAUDE_UNLINKED_PROJECT_ID: &str = "claude-code-unlinked";
const CLAUDE_DESKTOP_PROJECT_ID: &str = "claude-desktop";
const PROCESS_LIMIT: usize = 64;
const HOOK_START_CLOCK_SKEW_MS: i64 = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClaudeFamily {
    Cli,
    Desktop,
}

impl ClaudeFamily {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Cli => "cli",
            Self::Desktop => "desktop",
        }
    }
}

fn classify_claude_family(row: &ProcessRow) -> Option<ClaudeFamily> {
    if row.is_zombie_or_exiting() {
        return None;
    }
    let exe = row.executable.trim().replace('\\', "/").to_ascii_lowercase();
    if exe.contains("coding_lights")
        || exe.contains("coding-lights")
        || exe.contains("/claude.app/contents/frameworks/")
    {
        return None;
    }
    if exe.ends_with("/claude.app/contents/macos/claude") {
        return Some(ClaudeFamily::Desktop);
    }
    if cli_agent_from_executable(&row.executable) == Some("claude-code")
        || exe.rsplit('/').next() == Some("claude.exe")
    {
        return Some(ClaudeFamily::Cli);
    }
    None
}

#[derive(Debug)]
pub struct ClaudePollOutcome {
    pub tool_present: bool,
    pub coverage: SampleCoverage,
    pub lock_contended: bool,
    pub enhancer_failed: bool,
}

pub struct ClaudeCollector {
    paths: CollectorPaths,
    lock: Option<ExclusiveDirectoryLock>,
    pub lock_backoff_attempts: u32,
    cwd_cache: BTreeMap<u32, ((u64, u64), String, i64)>,
    read_markers: ReadMarkerBook,
    pending_presentation_cursor: usize,
    other_presentation_cursor: usize,
    parent_checked_seq: BTreeMap<String, u64>,
    parent_check_counter: u64,
}

impl ClaudeCollector {
    pub fn new(paths: CollectorPaths) -> Self {
        Self {
            paths,
            lock: None,
            lock_backoff_attempts: 0,
            cwd_cache: BTreeMap::new(),
            read_markers: ReadMarkerBook::new(),
            pending_presentation_cursor: 0,
            other_presentation_cursor: 0,
            parent_checked_seq: BTreeMap::new(),
            parent_check_counter: 0,
        }
    }

    pub fn reset_metadata_state(&mut self) {
        self.read_markers.clear();
        self.pending_presentation_cursor = 0;
        self.other_presentation_cursor = 0;
        self.parent_checked_seq.clear();
        self.parent_check_counter = 0;
    }

    pub fn release_lock(&mut self) {
        self.lock = None;
    }

    pub fn holds_lock(&self) -> bool {
        self.lock.is_some()
    }

    /// Exponential backoff delay when the exclusive publisher flock is contended
    /// (`500ms -> 1s -> 2s -> 4s -> 5s` cap; `Duration::ZERO` when uncontended).
    pub fn backoff_delay(&self) -> std::time::Duration {
        if self.lock_backoff_attempts == 0 {
            return std::time::Duration::ZERO;
        }
        let shift = self.lock_backoff_attempts.saturating_sub(1).min(4);
        let ms = (500u64 << shift).min(5_000);
        std::time::Duration::from_millis(ms)
    }

    fn ensure_publisher_lock(&mut self) -> bool {
        if let Some(ref lock) = self.lock {
            if lock.assert_current().is_ok() {
                self.lock_backoff_attempts = 0;
                return true;
            }
            self.lock = None;
        }
        match ExclusiveDirectoryLock::try_acquire(&self.paths.support_dir) {
            Ok(lock) => {
                self.lock = Some(lock);
                self.lock_backoff_attempts = 0;
                true
            }
            Err(_) => {
                self.lock_backoff_attempts = self.lock_backoff_attempts.saturating_add(1);
                false
            }
        }
    }

    pub fn poll_once(
        &mut self,
        engine: &EngineHandle,
        enumerator: &dyn ProcessEnumerator,
        meta: SampleMeta,
    ) -> Result<ClaudePollOutcome, &'static str> {
        let auth_epoch = meta.auth_epoch;
        let started_ms = engine.now_ms();
        let source = MonitorSource::HostPoll {
            lane: BuiltinHostLane::Claude,
        };

        // Core requirement: Claude exclusive publisher lock (controlled backoff on contention).
        if !self.ensure_publisher_lock() {
            let duration = engine.now_ms().saturating_sub(started_ms);
            submit_core_sample(
                engine,
                meta,
                source,
                SampleCoverage::Failed,
                Some(CollectorFailure {
                    stage: FailureStage::Publisher,
                    cause: FailureCause::Failed,
                }),
                duration,
            )?;
            return Ok(ClaudePollOutcome {
                tool_present: false,
                coverage: SampleCoverage::Failed,
                lock_contended: true,
                enhancer_failed: false,
            });
        }

        let snap = enumerator.enumerate_snapshot(started_ms);
        let mut raw_candidates: Vec<(&ProcessRow, ClaudeFamily)> = Vec::new();
        let mut partial = !snap.is_complete();
        let mut core_cwd_failed = false;

        for row in &snap.rows {
            if let Some(fam) = classify_claude_family(row) {
                if raw_candidates.len() >= PROCESS_LIMIT {
                    partial = true;
                    break;
                }
                raw_candidates.push((row, fam));
            }
        }

        let cli_pids: BTreeSet<u32> = raw_candidates
            .iter()
            .filter(|(_, f)| *f == ClaudeFamily::Cli)
            .map(|(r, _)| r.pid)
            .collect();
        let candidates: Vec<(&ProcessRow, ClaudeFamily)> = raw_candidates
            .into_iter()
            .filter(|(row, fam)| {
                !(*fam == ClaudeFamily::Cli
                    && is_nested_cli_process(&snap.rows, row.pid, "claude-code", Some(&cli_pids)))
            })
            .collect();

        let live_cli_pids: BTreeSet<u32> = candidates
            .iter()
            .filter(|(_, f)| *f == ClaudeFamily::Cli)
            .map(|(r, _)| r.pid)
            .collect();
        self.cwd_cache.retain(|pid, _| live_cli_pids.contains(pid));

        struct LiveClaudeEntry {
            family: ClaudeFamily,
            started_at_ms: i64,
            task_id: String,
            tty: Option<String>,
            delegated: bool,
            event: InternalEvent,
        }

        let now_ms = engine.now_ms();
        let ts = format_iso_ms(now_ms);
        let mut live_entries: Vec<LiveClaudeEntry> = Vec::new();

        for (row, family) in candidates {
            let mut project_id = CLAUDE_UNLINKED_PROJECT_ID.to_owned();
            let mut project_name = "未关联项目".to_owned();
            let mut project_path = String::new();

            if family == ClaudeFamily::Cli {
                let cwd_str = match row.cwd.clone() {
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
                if let Some(ref cwd) = cwd_str
                    && let Some(ident) =
                        resolve_workspace_identity(cwd, Some(&self.paths.support_dir))
                {
                    project_id = ident.project_id;
                    project_name = ident.project_name;
                    project_path = ident.project_path;
                }
            } else {
                project_id = CLAUDE_DESKTOP_PROJECT_ID.to_owned();
                project_name = "Claude Desktop".to_owned();
            }

            let delegation = if family == ClaudeFamily::Cli {
                resolve_process_orchestration(&snap.rows, row.pid, "claude-code")
                    .and_then(delegation_from_process)
            } else {
                None
            };
            let tty = if family == ClaudeFamily::Desktop || delegation.is_some() {
                None
            } else {
                sanitize_tty(&row.terminal_tty)
            };
            let surface = if family == ClaudeFamily::Desktop {
                ClientSurface::Desktop
            } else if delegation.is_some() || tty.is_none() {
                ClientSurface::Unknown
            } else {
                ClientSurface::Terminal
            };
            let task_id = claude_process_task_id(family.as_str(), row.pid, row.started_at_ms);
            let delegated = delegation.is_some();
            let ev = InternalEvent::Presence(InternalPresenceEvent {
                agent: "claude-code".to_owned(),
                platform: EventPlatform::Macos,
                project_id,
                task_id: task_id.clone(),
                scope: PresenceScope::Host,
                timestamp: Some(ts.clone()),
                workspace: InternalWorkspace::named(project_name, project_path),
                surface: Some(surface),
                tty: tty.clone(),
                delegation,
            });
            live_entries.push(LiveClaudeEntry {
                family,
                started_at_ms: row.started_at_ms,
                task_id,
                tty,
                delegated,
                event: ev,
            });
        }

        // Publish positive reportable presence events first (never blocked by Partial!).
        let reportable_ids: BTreeSet<String> = live_entries
            .iter()
            .filter(|entry| {
                entry.family == ClaudeFamily::Desktop || entry.tty.is_some() || entry.delegated
            })
            .map(|entry| entry.task_id.clone())
            .collect();

        for entry in &live_entries {
            if entry.family == ClaudeFamily::Desktop || entry.tty.is_some() || entry.delegated {
                engine.process_collector_event(auth_epoch, &source, meta.run, entry.event.clone())?;
            }
        }

        // Only retire disappeared sessions when the process snapshot is COMPLETE and no core CWD error occurred!
        if !partial && !core_cwd_failed {
            let to_retire = engine.with_engine(|e| {
                e.observe_collector_watcher_lease(
                    auth_epoch,
                    &source,
                    meta.run,
                    BuiltinHostLane::Claude.macos_watcher_lease(),
                    now_ms,
                );
                let mut retire = Vec::new();
                for p in e.store().presence.values() {
                    if p.agent != "claude-code" || p.platform.as_str() != "macos" {
                        continue;
                    }
                    if p.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if !reportable_ids.contains(&p.task_id) {
                        retire.push((p.project_id.clone(), p.task_id.clone(), p.generation.clone()));
                    }
                }
                for s in e.store().sessions.values() {
                    if s.agent != "claude-code" || s.platform.as_str() != "macos" {
                        continue;
                    }
                    let updated_ms = s.observed_at_ms;
                    if updated_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if is_claude_cli_process_task_id(&s.task_id)
                        || is_claude_desktop_process_task_id(&s.task_id)
                    {
                        if !reportable_ids.contains(&s.task_id) {
                            retire.push((
                                s.location.project_id.clone(),
                                s.task_id.clone(),
                                s.generation.clone(),
                            ));
                        }
                        continue;
                    }
                    // Hook-originated session retirement check (corroborate against live processes).
                    let absent = if let Some(ref linked) = s.owner.process_id
                        && is_claude_cli_process_task_id(linked)
                    {
                        !live_entries.iter().any(|entry| &entry.task_id == linked)
                    } else if let Some(ref tty) = s.owner.tty {
                        let matching: Vec<_> = live_entries
                            .iter()
                            .filter(|entry| {
                                entry.family == ClaudeFamily::Cli
                                    && entry.tty.as_deref() == Some(tty.as_str())
                            })
                            .collect();
                        matching.is_empty()
                            || matching
                                .iter()
                                .all(|entry| entry.started_at_ms > updated_ms + HOOK_START_CLOCK_SKEW_MS)
                    } else {
                        live_entries.is_empty()
                    };
                    if absent {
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
                    agent: "claude-code".to_owned(),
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

        // Submit CORE health sample BEFORE optional Claude Desktop conversation metadata enhancer!
        let (coverage, failure) = if core_cwd_failed {
            (SampleCoverage::Failed, Some(process_failed_failure()))
        } else if partial {
            (SampleCoverage::Partial, Some(process_incomplete_failure()))
        } else {
            (SampleCoverage::Complete, None)
        };

        let duration = engine.now_ms().saturating_sub(started_ms);
        submit_core_sample(engine, meta, source.clone(), coverage, failure, duration)?;

        // Optional Claude Desktop conversation metadata enhancer (focus-verified read
        // receipts + titles & parent lineage; failure NEVER turns core light red).
        let runtime_config_path = self.paths.runtime_config_path.clone();
        let metadata_guard = GuardedEnhancer::new(&runtime_config_path, |cfg| {
            cfg.claude_conversation_metadata_access_enabled
        });
        let enhancer_failed = if metadata_guard.check_or_clear(|| {
            self.reset_metadata_state();
            let _ = engine.sync_host_disk_consent(
                auth_epoch,
                BuiltinHostLane::Claude,
                false,
                true,
            );
        }) {
            let _ = engine.sync_host_disk_consent(
                auth_epoch,
                BuiltinHostLane::Claude,
                true,
                true,
            );
            self.poll_desktop_metadata(engine, auth_epoch, &source, meta.run)
        } else {
            false
        };

        Ok(ClaudePollOutcome {
            tool_present: !reportable_ids.is_empty(),
            coverage,
            lock_contended: false,
            enhancer_failed,
        })
    }

    fn poll_desktop_metadata(
        &mut self,
        engine: &EngineHandle,
        auth_epoch: u64,
        source: &MonitorSource,
        run: u64,
    ) -> bool {
        #[derive(Clone)]
        struct ClaudeDesktopRow {
            proj_id: String,
            task_id: String,
            host_session_id: String,
            generation: String,
            pending_reply: Option<(Option<String>, i64)>,
            already_viewed: bool,
            current_presentation: Option<ConversationPresentation>,
        }

        let all_rows: Vec<ClaudeDesktopRow> = engine.with_engine(|e| {
            let mut list = Vec::new();
            for s in e.store().sessions.values() {
                if s.agent != "claude-code"
                    || s.platform.as_str() != "macos"
                    || s.owner.surface != Some(ClientSurface::Desktop)
                    || s.owner.tty.is_some()
                {
                    continue;
                }
                let Some(ref hsid) = s.owner.host_session_id else {
                    continue;
                };
                if !is_claude_local_session_id(hsid) {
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
                let current_presentation = e
                    .store()
                    .presentations
                    .get(&s.key)
                    .map(|p| p.value.clone());
                list.push(ClaudeDesktopRow {
                    proj_id: s.location.project_id.clone(),
                    task_id: s.task_id.clone(),
                    host_session_id: hsid.clone(),
                    generation: s.generation.clone(),
                    pending_reply,
                    already_viewed,
                    current_presentation,
                });
            }
            list
        });

        if all_rows.is_empty() {
            self.parent_checked_seq.clear();
            return false;
        }
        let live_hsids: BTreeSet<&str> = all_rows
            .iter()
            .map(|r| r.host_session_id.as_str())
            .collect();
        self.parent_checked_seq
            .retain(|id, _| live_hsids.contains(id.as_str()));

        // Select <= 32 sessions for disk reading WITHOUT starving sessions #33+ OR letting
        // mutating `pending` sessions starve `other` sessions: rotate `pending` and `other` with
        // completely independent cursors and split the Step 3 title post quota fairly.
        let mut pending_rows: Vec<ClaudeDesktopRow> = Vec::new();
        let mut other_rows: Vec<ClaudeDesktopRow> = Vec::new();
        for row in all_rows {
            if row.pending_reply.is_some() {
                pending_rows.push(row);
            } else {
                other_rows.push(row);
            }
        }
        const MAX_SESSION_READS_PER_POLL: usize = 24;
        const MAX_TITLE_POSTS: usize = 8;
        let max_pending = if other_rows.is_empty() {
            MAX_SESSION_READS_PER_POLL
        } else {
            16
        };
        let pending_take = pending_rows.len().min(max_pending);
        let pending_start = if pending_rows.is_empty() {
            0
        } else {
            self.pending_presentation_cursor % pending_rows.len()
        };
        let mut pending_selected: Vec<ClaudeDesktopRow> = Vec::with_capacity(pending_take);
        for offset in 0..pending_take {
            pending_selected
                .push(pending_rows[(pending_start + offset) % pending_rows.len()].clone());
        }
        let other_budget = MAX_SESSION_READS_PER_POLL.saturating_sub(pending_selected.len());
        let other_take = other_rows.len().min(other_budget);
        let other_start = if other_rows.is_empty() {
            0
        } else {
            self.other_presentation_cursor % other_rows.len()
        };
        let mut other_selected: Vec<ClaudeDesktopRow> = Vec::with_capacity(other_take);
        for offset in 0..other_take {
            other_selected.push(other_rows[(other_start + offset) % other_rows.len()].clone());
        }

        let (pending_quota, other_quota) =
            match (pending_selected.is_empty(), other_selected.is_empty()) {
                (false, false) => (MAX_TITLE_POSTS / 2, MAX_TITLE_POSTS - MAX_TITLE_POSTS / 2),
                (false, true) => (MAX_TITLE_POSTS, 0),
                (true, false) => (0, MAX_TITLE_POSTS),
                (true, true) => (0, 0),
            };
        // All <= 24 selected sessions fit inside Pass 1 of the 32-file cap; interleaving both
        // pools' fair-quota front slices guarantees Pass 2's 1 MiB external-parent budget is
        // shared fairly between `pending` and `other` (preventing 4 x 250 KiB pending sessions
        // from permanently starving `other` external parents!).
        let p_front = pending_selected.len().min(pending_quota);
        let o_front = other_selected.len().min(other_quota);
        let mut ordered_wanted: Vec<String> = Vec::with_capacity(
            pending_selected.len() + other_selected.len(),
        );
        for i in 0..p_front.max(o_front) {
            if let Some(r) = pending_selected.get(i).filter(|_| i < p_front) {
                ordered_wanted.push(r.host_session_id.clone());
            }
            if let Some(r) = other_selected.get(i).filter(|_| i < o_front) {
                ordered_wanted.push(r.host_session_id.clone());
            }
        }
        ordered_wanted.extend(
            pending_selected[p_front..]
                .iter()
                .chain(other_selected[o_front..].iter())
                .map(|r| r.host_session_id.clone()),
        );
        let sessions_root = self
            .paths
            .home_dir
            .join("Library")
            .join("Application Support")
            .join("Claude")
            .join("claude-code-sessions");
        let runtime_config_path = self.paths.runtime_config_path.clone();
        let Some(batch) = read_claude_session_observations(
            &sessions_root,
            &ordered_wanted,
            &self.parent_checked_seq,
        ) else {
            let guard = GuardedEnhancer::new(&runtime_config_path, |cfg| {
                cfg.claude_conversation_metadata_access_enabled
            });
            let _ = guard.check_or_clear(|| {
                self.reset_metadata_state();
                let _ = engine.sync_host_disk_consent(
                    auth_epoch,
                    BuiltinHostLane::Claude,
                    false,
                    true,
                );
            });
            return true;
        };
        let observations = batch.observations;
        let exhausted_sessions = batch.exhausted_sessions;
        let parent_checked_set: BTreeSet<String> = batch.parent_checked_ids.into_iter().collect();

        let post_guard = GuardedEnhancer::new(&runtime_config_path, |cfg| {
            cfg.claude_conversation_metadata_access_enabled
        });
        if !post_guard.check_or_clear(|| {
            self.reset_metadata_state();
            let _ = engine.sync_host_disk_consent(
                auth_epoch,
                BuiltinHostLane::Claude,
                false,
                true,
            );
        }) {
            return false;
        }

        let now_ms = engine.now_ms();

        // 1. Record confirmed focus/turn-edge baseline for already-viewed sessions.
        for row in other_selected.iter().filter(|r| r.already_viewed) {
            if let Some(obs) = observations.get(&row.host_session_id)
                && let Some(marker_ms) = obs.last_turn_edge_at_ms.or(obs.last_focused_at_ms)
            {
                let key = format!("{}\0{}\0{}", row.proj_id, row.task_id, row.host_session_id);
                self.read_markers.remember(&key, marker_ms, now_ms);
            }
        }

        // 2. Deliver focus-verified desktop read receipts for pending replies.
        let mut updated_generations: BTreeMap<(String, String), String> = BTreeMap::new();
        for row in &pending_selected {
            let Some((ref comp_id, reply_at_ms)) = row.pending_reply else {
                continue;
            };
            let Some(obs) = observations.get(&row.host_session_id) else {
                continue;
            };
            let Some(focused_ms) = obs.last_focused_at_ms else {
                continue;
            };
            if let Some(edge_ms) = obs.last_turn_edge_at_ms
                && focused_ms < edge_ms
            {
                continue;
            }
            let key = format!("{}\0{}\0{}", row.proj_id, row.task_id, row.host_session_id);
            let fresh_focus = self.read_markers.is_current(
                &key,
                reply_at_ms,
                focused_ms,
                obs.last_turn_edge_at_ms,
                500,
                now_ms,
            );
            if !fresh_focus {
                continue;
            }
            let ack = InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
                via: EventVia::Metadata,
                agent: "claude-code".to_owned(),
                platform: EventPlatform::Macos,
                project_id: row.proj_id.clone(),
                task_id: row.task_id.clone(),
                expected_generation: row.generation.clone(),
                completion_id: comp_id.clone(),
                surface: ReadReceiptSurface::Desktop,
                tty: None,
            });
            if let Ok(out) = engine.process_collector_event(auth_epoch, source, run, ack)
                && out.decision.ok
            {
                let confirmed_ms = obs.last_turn_edge_at_ms.unwrap_or(focused_ms);
                self.read_markers.remember(&key, confirmed_ms, now_ms);
                if let Some(new_gen) = out
                    .snapshot
                    .projects
                    .iter()
                    .flat_map(|p| p.tasks.iter())
                    .find(|t| {
                        t.project_id == row.proj_id
                            && t.task_id == row.task_id
                            && t.agent == "claude-code"
                    })
                    .map(|t| t.generation.clone())
                {
                    updated_generations.insert((row.proj_id.clone(), row.task_id.clone()), new_gen);
                }
            }
        }

        // 3. Deliver optional titles & parent lineage presentations (bounded to 8 changed posts per
        //    poll, with guaranteed split quota + work-conserving spillover and independent cursors
        //    so 8 constantly-mutating `pending` sessions can NEVER starve `other` sessions).
        let mut total_posts = 0usize;
        let mut pending_scanned = 0usize;
        let mut other_scanned = 0usize;
        let mut pending_posted = 0usize;
        let mut other_posted = 0usize;

        let post_slice =
            |slice: &[ClaudeDesktopRow],
             scanned: &mut usize,
             quota: usize,
             pool_posts: &mut usize,
             total_posts: &mut usize| {
                let mut posted_here = 0usize;
                while *scanned < slice.len()
                    && posted_here < quota
                    && *total_posts < MAX_TITLE_POSTS
                {
                    let row = &slice[*scanned];
                    // Stop before the first session skipped due to 4 MiB / 32-file budget
                    // so the cursor lands on it next poll (prevents fixed-point starvation!).
                    if exhausted_sessions.contains(&row.host_session_id) {
                        break;
                    }
                    *scanned += 1;
                    let Some(obs) = observations.get(&row.host_session_id) else {
                        continue;
                    };
                    let mut effective_presentation = obs.presentation.clone();
                    if let Some((ref pid, rel)) = obs.unresolved_parent
                        && let Some(ref cur) = row.current_presentation
                        && cur.parent_id.as_deref() == Some(pid.as_str())
                        && cur.relation == Some(rel)
                    {
                        match effective_presentation.as_mut() {
                            Some(pres) => {
                                pres.parent_id = cur.parent_id.clone();
                                pres.parent_title = cur.parent_title.clone();
                                pres.relation = cur.relation;
                            }
                            None => {
                                effective_presentation = Some(ConversationPresentation {
                                    id: row.host_session_id.clone(),
                                    title: None,
                                    parent_id: cur.parent_id.clone(),
                                    parent_title: cur.parent_title.clone(),
                                    relation: cur.relation,
                                });
                            }
                        }
                    }
                    if row.current_presentation == effective_presentation {
                        continue;
                    }
                    let current_gen = updated_generations
                        .get(&(row.proj_id.clone(), row.task_id.clone()))
                        .unwrap_or(&row.generation)
                        .clone();
                    let ev = InternalEvent::Presentation(InternalPresentationEvent {
                        agent: "claude-code".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: row.proj_id.clone(),
                        task_id: row.task_id.clone(),
                        expected_generation: current_gen,
                        host_session_id: Some(row.host_session_id.clone()),
                        timestamp: None,
                        conversation: effective_presentation,
                    });
                    let _ = engine.process_collector_event(auth_epoch, source, run, ev);
                    posted_here += 1;
                    *pool_posts += 1;
                    *total_posts += 1;
                }
            };

        // Pass 1: guaranteed fair quota for both pools.
        post_slice(
            &pending_selected,
            &mut pending_scanned,
            pending_quota,
            &mut pending_posted,
            &mut total_posts,
        );
        post_slice(
            &other_selected,
            &mut other_scanned,
            other_quota,
            &mut other_posted,
            &mut total_posts,
        );

        // Pass 2: work-conserving spillover of any unused post budget.
        let rem_after_pass1 = MAX_TITLE_POSTS.saturating_sub(total_posts);
        if rem_after_pass1 > 0 {
            post_slice(
                &pending_selected,
                &mut pending_scanned,
                rem_after_pass1,
                &mut pending_posted,
                &mut total_posts,
            );
        }
        let rem_after_pending = MAX_TITLE_POSTS.saturating_sub(total_posts);
        if rem_after_pending > 0 {
            post_slice(
                &other_selected,
                &mut other_scanned,
                rem_after_pending,
                &mut other_posted,
                &mut total_posts,
            );
        }

        // Advance Pass-2 parent LRU only for rows whose observations were actually consumed by
        // `post_slice` (never burning LRU priority on rows cut off by the 8-post quota).
        for row in pending_selected[..pending_scanned]
            .iter()
            .chain(other_selected[..other_scanned].iter())
        {
            if parent_checked_set.contains(&row.host_session_id) {
                self.parent_check_counter = self.parent_check_counter.wrapping_add(1).max(1);
                self.parent_checked_seq
                    .insert(row.host_session_id.clone(), self.parent_check_counter);
            }
        }

        if !pending_rows.is_empty() {
            self.pending_presentation_cursor =
                (pending_start + pending_scanned.max(1)) % pending_rows.len();
        } else {
            self.pending_presentation_cursor = 0;
        }
        if !other_rows.is_empty() {
            self.other_presentation_cursor =
                (other_start + other_scanned.max(1)) % other_rows.len();
        } else {
            self.other_presentation_cursor = 0;
        }
        false
    }
}

struct ClaudeSessionObservation {
    presentation: Option<ConversationPresentation>,
    unresolved_parent: Option<(String, ConversationRelation)>,
    last_focused_at_ms: Option<i64>,
    last_turn_edge_at_ms: Option<i64>,
}

fn is_claude_local_session_id(s: &str) -> bool {
    s.strip_prefix("local_").is_some_and(is_uuid_lower)
}

fn is_claude_scope_dir(name: &str) -> bool {
    let len = name.len();
    (20..=80).contains(&len)
        && name
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
}

fn sanitize_claude_title(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || c == '\u{007f}')
    {
        return None;
    }
    let bounded: String = trimmed.chars().take(128).collect();
    let final_str = bounded.trim_end();
    (!final_str.is_empty()).then(|| final_str.to_owned())
}

fn extract_claude_parent(
    val: &serde_json::Value,
    session_id: &str,
) -> Option<(String, ConversationRelation)> {
    if let Some(detached) = val.get("lineageDetached")
        && detached.as_bool() != Some(false)
    {
        return None;
    }
    let spawned = val.get("spawnedFrom").and_then(serde_json::Value::as_object);
    if let Some(obj) = spawned {
        for key in ["sideSession", "userFork", "handOff"] {
            if let Some(v) = obj.get(key)
                && !v.is_boolean()
            {
                return None;
            }
        }
    }
    let forked_raw = val.get("forkedFromSessionId").and_then(serde_json::Value::as_str);
    let side = spawned
        .and_then(|o| o.get("sideSession"))
        .and_then(serde_json::Value::as_bool)
        == Some(true)
        && spawned
            .and_then(|o| o.get("userFork"))
            .and_then(serde_json::Value::as_bool)
            != Some(true)
        && forked_raw.is_none();
    let raw = if side {
        spawned
            .and_then(|o| o.get("sessionId"))
            .and_then(serde_json::Value::as_str)?
    } else {
        forked_raw?
    };
    let id = if raw.starts_with("local_") {
        raw.to_owned()
    } else {
        format!("local_{raw}")
    };
    if id == session_id || !is_claude_local_session_id(&id) {
        return None;
    }
    let relation = if side {
        if spawned
            .and_then(|o| o.get("handOff"))
            .and_then(serde_json::Value::as_bool)
            == Some(true)
        {
            ConversationRelation::Handoff
        } else {
            ConversationRelation::SideSession
        }
    } else {
        ConversationRelation::Fork
    };
    Some((id, relation))
}

enum BudgetedRead {
    Value(Option<serde_json::Value>),
    Exhausted,
}

struct ClaudeObservationBatch {
    observations: BTreeMap<String, ClaudeSessionObservation>,
    exhausted_sessions: BTreeSet<String>,
    parent_checked_ids: Vec<String>,
    #[cfg_attr(not(test), allow(dead_code))]
    files_read: usize,
    #[cfg_attr(not(test), allow(dead_code))]
    bytes_read: usize,
}

/// Reads at most `read_cap` bytes from `reader` into `buf` (NEVER `read_cap + 1`).
/// Callers MUST account `buf.len()` against their byte budget even when an `Err` is returned
/// after partial bytes were read.
fn read_exact_capped<R: std::io::Read>(
    reader: R,
    read_cap: usize,
    buf: &mut Vec<u8>,
) -> std::io::Result<()> {
    let mut capped = std::io::Read::take(reader, read_cap as u64);
    std::io::Read::read_to_end(&mut capped, buf)?;
    Ok(())
}

fn read_bounded_owned_json(
    path: &std::path::Path,
    budget: &mut usize,
    max_total_bytes: usize,
    files_read: &mut usize,
    max_files: usize,
) -> BudgetedRead {
    const MAX_FILE_BYTES: u64 = 256 * 1024;
    if *files_read >= max_files {
        return BudgetedRead::Exhausted;
    }
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return BudgetedRead::Value(None);
    };
    if !meta.file_type().is_file() || meta.len() == 0 || meta.len() > MAX_FILE_BYTES {
        return BudgetedRead::Value(None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid || meta.nlink() != 1 {
            return BudgetedRead::Value(None);
        }
    }
    let size = meta.len() as usize;
    let remaining_budget = max_total_bytes.saturating_sub(*budget);
    if size > remaining_budget {
        return BudgetedRead::Exhausted;
    }
    *files_read += 1;

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let Ok(file) = opts.open(path) else {
        return BudgetedRead::Value(None);
    };
    let Ok(opened) = file.metadata() else {
        return BudgetedRead::Value(None);
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.dev() != meta.dev() || opened.ino() != meta.ino() || opened.len() != meta.len() {
            return BudgetedRead::Value(None);
        }
    }
    #[cfg(not(unix))]
    if opened.len() != meta.len() {
        return BudgetedRead::Value(None);
    }
    // Hard-bound actual bytes read via `Read::take(read_cap)` (NEVER `read_cap + 1`) AND
    // account partial bytes read into `*budget` BEFORE checking I/O error so actual total bytes
    // read can NEVER exceed `MAX_FILE_BYTES` (256 KiB) or `max_total_bytes` (<= 4 MiB) by even 1 byte!
    let read_cap = (MAX_FILE_BYTES as usize).min(remaining_budget);
    let mut buf = Vec::with_capacity(size.min(read_cap));
    let read_res = read_exact_capped(&file, read_cap, &mut buf);
    *budget = budget.saturating_add(buf.len());
    if read_res.is_err() {
        return BudgetedRead::Value(None);
    }
    let Ok(post_meta) = file.metadata() else {
        return BudgetedRead::Value(None);
    };
    if post_meta.len() > MAX_FILE_BYTES {
        return BudgetedRead::Value(None);
    }
    if post_meta.len() as usize > remaining_budget {
        return BudgetedRead::Exhausted;
    }
    if post_meta.len() != meta.len() || buf.len() != meta.len() as usize {
        return BudgetedRead::Value(None);
    }
    BudgetedRead::Value(serde_json::from_slice(&buf).ok())
}

fn read_claude_session_observations(
    root: &std::path::Path,
    ordered_wanted: &[String],
    parent_checked_seq: &BTreeMap<String, u64>,
) -> Option<ClaudeObservationBatch> {
    const MAX_ENTRIES: usize = 512;
    const MAX_DIRS: usize = 64;
    const MAX_FILES_READ: usize = 32;
    // Reserve 1 MiB of the 4 MiB total per-poll byte budget for Pass 2 external parent files so
    // even 16 x 256 KiB child sessions cannot starve external parent resolution!
    const MAX_SESSION_BYTES: usize = 3 * 1024 * 1024;
    const MAX_TOTAL_BYTES: usize = 4 * 1024 * 1024;
    let wanted: BTreeSet<&str> = ordered_wanted.iter().map(String::as_str).collect();
    let root_meta = std::fs::symlink_metadata(root).ok()?;
    if !root_meta.file_type().is_dir() {
        return None;
    }
    let canonical_root = std::fs::canonicalize(root).ok()?;
    if canonical_root != root {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if root_meta.uid() != unsafe { libc::geteuid() } {
            return None;
        }
    }

    let mut queue = std::collections::VecDeque::new();
    queue.push_back((root.to_path_buf(), 0usize));
    let mut dirs_visited = 1usize;
    let mut entries_seen = 0usize;
    let mut matches: BTreeMap<String, std::path::PathBuf> = BTreeMap::new();

    while let Some((dir, depth)) = queue.pop_front() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            entries_seen += 1;
            if entries_seen > MAX_ENTRIES {
                return Some(ClaudeObservationBatch {
                    observations: BTreeMap::new(),
                    exhausted_sessions: BTreeSet::new(),
                    parent_checked_ids: Vec::new(),
                    files_read: 0,
                    bytes_read: 0,
                });
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let name_os = entry.file_name();
            let Some(name) = name_os.to_str() else {
                continue;
            };
            if ft.is_file() && let Some(id) = name.strip_suffix(".json") {
                if !wanted.contains(id) {
                    continue;
                }
                if matches.contains_key(id) {
                    return Some(ClaudeObservationBatch {
                        observations: BTreeMap::new(),
                        exhausted_sessions: BTreeSet::new(),
                        parent_checked_ids: Vec::new(),
                        files_read: 0,
                        bytes_read: 0,
                    });
                }
                matches.insert(id.to_owned(), dir.clone());
            } else if depth < 2 && ft.is_dir() && is_claude_scope_dir(name) {
                if dirs_visited >= MAX_DIRS {
                    return Some(ClaudeObservationBatch {
                        observations: BTreeMap::new(),
                        exhausted_sessions: BTreeSet::new(),
                        parent_checked_ids: Vec::new(),
                        files_read: 0,
                        bytes_read: 0,
                    });
                }
                let child = dir.join(name);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    let Ok(cm) = std::fs::symlink_metadata(&child) else {
                        continue;
                    };
                    if cm.uid() != unsafe { libc::geteuid() } {
                        continue;
                    }
                }
                dirs_visited += 1;
                queue.push_back((child, depth + 1));
            }
        }
    }

    // Count BOTH session reads AND parent session reads against the single `MAX_FILES_READ`
    // (32) and `MAX_TOTAL_BYTES` (4 MiB) budgets, caching parsed files per `(dir, id)` so shared
    // or live parent sessions are never read twice. Pass 1 loads matched sessions up to
    // `MAX_SESSION_BYTES` (3 MiB) in priority order so external parent files always retain at
    // least 1 MiB of guaranteed rotation budget in Pass 2.
    let mut budget = 0usize;
    let mut files_read = 0usize;
    let mut parsed_cache: BTreeMap<(std::path::PathBuf, String), Option<serde_json::Value>> =
        BTreeMap::new();
    let mut read_cached = |dir: &std::path::Path, id: &str, byte_cap: usize| -> BudgetedRead {
        let key = (dir.to_path_buf(), id.to_owned());
        if let Some(cached) = parsed_cache.get(&key) {
            return BudgetedRead::Value(cached.clone());
        }
        let path = dir.join(format!("{id}.json"));
        match read_bounded_owned_json(&path, &mut budget, byte_cap, &mut files_read, MAX_FILES_READ)
        {
            BudgetedRead::Exhausted => BudgetedRead::Exhausted,
            BudgetedRead::Value(loaded) => {
                parsed_cache.insert(key, loaded.clone());
                BudgetedRead::Value(loaded)
            }
        }
    };

    let mut loaded_sessions: Vec<(String, std::path::PathBuf, serde_json::Value)> = Vec::new();
    let mut exhausted_sessions: BTreeSet<String> = BTreeSet::new();
    let mut seen_ids: BTreeSet<&str> = BTreeSet::new();
    for id in ordered_wanted {
        if !seen_ids.insert(id.as_str()) {
            continue;
        }
        let Some(dir) = matches.get(id) else {
            continue;
        };
        match read_cached(dir, id, MAX_SESSION_BYTES) {
            BudgetedRead::Exhausted => {
                exhausted_sessions.insert(id.clone());
            }
            BudgetedRead::Value(Some(val))
                if val.get("sessionId").and_then(serde_json::Value::as_str)
                    == Some(id.as_str()) =>
            {
                loaded_sessions.push((id.clone(), dir.clone(), val));
            }
            BudgetedRead::Value(_) => {}
        }
    }

    // Order Pass 2 external-parent resolution by least-recently-consumed (`parent_checked_seq`),
    // preserving `loaded_sessions` priority order on ties (`sort_by_key` is stable) so rows in
    // the immediate `post_slice` window are always checked first!
    let mut pass2_order: Vec<usize> = (0..loaded_sessions.len()).collect();
    pass2_order.sort_by_key(|&i| {
        parent_checked_seq
            .get(loaded_sessions[i].0.as_str())
            .copied()
            .unwrap_or(0)
    });
    let mut out = BTreeMap::new();
    let mut parent_checked_ids = Vec::new();
    for idx in pass2_order {
        let (id, dir, val) = &loaded_sessions[idx];
        let title = sanitize_claude_title(val.get("title").and_then(serde_json::Value::as_str));
        let mut parent_id = None;
        let mut relation = None;
        let mut parent_title = None;
        let mut unresolved_parent = None;
        if let Some((pid, rel)) = extract_claude_parent(val, id) {
            match read_cached(dir, &pid, MAX_TOTAL_BYTES) {
                BudgetedRead::Value(Some(pval))
                    if pval.get("sessionId").and_then(serde_json::Value::as_str)
                        == Some(pid.as_str()) =>
                {
                    parent_checked_ids.push(id.clone());
                    parent_id = Some(pid);
                    relation = Some(rel);
                    parent_title = sanitize_claude_title(
                        pval.get("title").and_then(serde_json::Value::as_str),
                    );
                }
                BudgetedRead::Exhausted => {
                    unresolved_parent = Some((pid, rel));
                }
                BudgetedRead::Value(_) => {
                    parent_checked_ids.push(id.clone());
                }
            }
        }
        let presentation = if title.is_some() || parent_id.is_some() {
            Some(ConversationPresentation {
                id: id.clone(),
                title,
                parent_id,
                parent_title,
                relation,
            })
        } else {
            None
        };
        let last_focused_at_ms = val.get("lastFocusedAt").and_then(serde_json::Value::as_i64);
        let last_turn_edge_at_ms = val.get("lastTurnEdgeAt").and_then(serde_json::Value::as_i64);
        out.insert(
            id.clone(),
            ClaudeSessionObservation {
                presentation,
                unresolved_parent,
                last_focused_at_ms,
                last_turn_edge_at_ms,
            },
        );
    }
    Some(ClaudeObservationBatch {
        observations: out,
        exhausted_sessions,
        parent_checked_ids,
        files_read,
        bytes_read: budget,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_single_poll_counts_external_parents_against_32_file_cap_and_caches_shared_parent()
    {
        let base = std::env::temp_dir().join(format!(
            "cl-claude-cap-unit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let root_raw = base.join("claude-code-sessions");
        let scope = root_raw.join("scope_abcdefghijklmnop111111");
        std::fs::create_dir_all(&scope).unwrap();
        let root = std::fs::canonicalize(&root_raw).unwrap();
        let scope = root.join("scope_abcdefghijklmnop111111");

        // Case 1: 20 children referencing 20 distinct external parents -> 40 files on disk.
        // Single poll MUST read at most 32 files (20 children + 12 parents), leaving 8 unresolved.
        let mut wanted = Vec::new();
        for i in 0..20usize {
            let cid = format!("local_30000000-0000-4000-8000-{i:012}");
            let pid = format!("local_40000000-0000-4000-8000-{i:012}");
            std::fs::write(
                scope.join(format!("{cid}.json")),
                serde_json::to_vec(&json!({
                    "sessionId": cid,
                    "title": format!("Child {i:02}"),
                    "forkedFromSessionId": pid
                }))
                .unwrap(),
            )
            .unwrap();
            std::fs::write(
                scope.join(format!("{pid}.json")),
                serde_json::to_vec(&json!({
                    "sessionId": pid,
                    "title": format!("Parent {i:02}")
                }))
                .unwrap(),
            )
            .unwrap();
            wanted.push(cid);
        }

        let empty_seq = BTreeMap::new();
        let batch =
            read_claude_session_observations(&root, &wanted, &empty_seq).expect("must read");
        assert_eq!(
            batch.files_read, 32,
            "single poll must read exactly 32 files (20 children + 12 parents)"
        );
        assert_eq!(batch.observations.len(), 20);
        let resolved_parents = batch
            .observations
            .values()
            .filter(|o| {
                o.presentation
                    .as_ref()
                    .and_then(|p| p.parent_title.as_deref())
                    .is_some()
            })
            .count();
        let unresolved = batch
            .observations
            .values()
            .filter(|o| o.unresolved_parent.is_some())
            .count();
        assert_eq!(resolved_parents, 12);
        assert_eq!(unresolved, 8);

        // Case 2: 16 children sharing 1 external parent -> parsed cache deduplicates parent read
        // so all 16 resolve the parent in only 17 total file reads.
        let scope2 = root.join("scope_abcdefghijklmnop222222");
        std::fs::create_dir_all(&scope2).unwrap();
        let shared_parent = "local_50000000-0000-4000-8000-000000000001".to_owned();
        std::fs::write(
            scope2.join(format!("{shared_parent}.json")),
            serde_json::to_vec(&json!({
                "sessionId": shared_parent,
                "title": "Shared Parent"
            }))
            .unwrap(),
        )
        .unwrap();
        let mut shared_wanted = Vec::new();
        for i in 0..16usize {
            let cid = format!("local_60000000-0000-4000-8000-{i:012}");
            std::fs::write(
                scope2.join(format!("{cid}.json")),
                serde_json::to_vec(&json!({
                    "sessionId": cid,
                    "title": format!("Shared Child {i:02}"),
                    "forkedFromSessionId": shared_parent
                }))
                .unwrap(),
            )
            .unwrap();
            shared_wanted.push(cid);
        }
        let batch2 =
            read_claude_session_observations(&root, &shared_wanted, &empty_seq).expect("must read");
        assert_eq!(batch2.files_read, 17, "shared parent must only be read once");
        assert_eq!(
            batch2
                .observations
                .values()
                .filter(|o| o
                    .presentation
                    .as_ref()
                    .and_then(|p| p.parent_title.as_deref())
                    == Some("Shared Parent"))
                .count(),
            16
        );

        // Case 3: Exact remaining byte budget allows reading up to 4 MiB exact
        // (`budget == 4 MiB`, never 4 MiB + 1!) and refuses the very next byte.
        let small_path = scope2.join("local_60000000-0000-4000-8000-000000000000.json");
        let small_len = std::fs::metadata(&small_path).unwrap().len() as usize;
        let mut exact_budget = 4 * 1024 * 1024 - small_len;
        let mut files_read = 0usize;
        assert!(matches!(
            read_bounded_owned_json(&small_path, &mut exact_budget, 4 * 1024 * 1024, &mut files_read, 32),
            BudgetedRead::Value(Some(_))
        ));
        assert_eq!(files_read, 1);
        assert_eq!(exact_budget, 4 * 1024 * 1024);
        assert!(matches!(
            read_bounded_owned_json(&small_path, &mut exact_budget, 4 * 1024 * 1024, &mut files_read, 32),
            BudgetedRead::Exhausted
        ));
        assert_eq!(exact_budget, 4 * 1024 * 1024, "budget MUST NEVER exceed 4 MiB by even 1 byte");

        // Direct capped-reader guard: BOTH `buf.len()` AND underlying `Cursor::position()` MUST
        // stop at exact `read_cap` bytes (so `read_cap + 1` or read-then-truncate fails immediately).
        let oversized = vec![b'a'; 256 * 1024 + 64];
        let mut cursor = std::io::Cursor::new(&oversized[..]);
        let mut capped_buf = Vec::new();
        read_exact_capped(&mut cursor, 256 * 1024, &mut capped_buf).unwrap();
        assert_eq!(
            capped_buf.len(),
            256 * 1024,
            "capped reader MUST NEVER read read_cap + 1 bytes"
        );
        assert_eq!(
            cursor.position(),
            (256 * 1024) as u64,
            "underlying stream position MUST NOT advance past read_cap"
        );

        // Partial-read I/O error guard: bytes read BEFORE an I/O error MUST still be present in
        // `buf` so callers unconditionally add `buf.len()` into the byte budget!
        struct PartialThenErrReader {
            remaining: usize,
        }
        impl std::io::Read for PartialThenErrReader {
            fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
                if self.remaining > 0 {
                    let n = out.len().min(self.remaining);
                    out[..n].fill(b'z');
                    self.remaining -= n;
                    Ok(n)
                } else {
                    Err(std::io::Error::other("injected read failure"))
                }
            }
        }
        let mut partial_buf = Vec::new();
        let partial_res = read_exact_capped(
            PartialThenErrReader { remaining: 4096 },
            256 * 1024,
            &mut partial_buf,
        );
        assert!(partial_res.is_err());
        assert_eq!(
            partial_buf.len(),
            4096,
            "partial bytes read before I/O error MUST be preserved in buf for budget accounting"
        );

        // Case 4: 16 x ~250 KiB children + 16 x ~250 KiB distinct external parents:
        // Pass 1 is capped at 3 MiB (12 children) so Pass 2 STILL gets 1 MiB (4 external parents)
        // within the single 4 MiB per-poll hard cap!
        let scope3 = root.join("scope_abcdefghijklmnop333333");
        std::fs::create_dir_all(&scope3).unwrap();
        let big_pad = "p".repeat(248 * 1024);
        let mut big_wanted = Vec::new();
        for i in 0..16usize {
            let cid = format!("local_71000000-0000-4000-8000-{i:012}");
            let pid = format!("local_72000000-0000-4000-8000-{i:012}");
            std::fs::write(
                scope3.join(format!("{cid}.json")),
                serde_json::to_vec(&json!({
                    "sessionId": cid,
                    "title": format!("BigChild {i:02}"),
                    "forkedFromSessionId": pid,
                    "pad": big_pad
                }))
                .unwrap(),
            )
            .unwrap();
            std::fs::write(
                scope3.join(format!("{pid}.json")),
                serde_json::to_vec(&json!({
                    "sessionId": pid,
                    "title": format!("BigParent {i:02}"),
                    "pad": big_pad
                }))
                .unwrap(),
            )
            .unwrap();
            big_wanted.push(cid);
        }
        let batch3 =
            read_claude_session_observations(&root, &big_wanted, &empty_seq).expect("must read");
        assert!(
            batch3.bytes_read <= 4 * 1024 * 1024,
            "total bytes read MUST stay <= 4 MiB (got {})",
            batch3.bytes_read
        );
        assert_eq!(batch3.observations.len(), 12, "Pass 1 reads 12 x ~250KiB children (<= 3 MiB)");
        assert_eq!(batch3.exhausted_sessions.len(), 4);
        let big_parents_resolved = batch3
            .observations
            .values()
            .filter(|o| {
                o.presentation
                    .as_ref()
                    .and_then(|p| p.parent_title.as_deref())
                    .is_some()
            })
            .count();
        assert_eq!(
            big_parents_resolved, 4,
            "Pass 2 MUST resolve 4 x ~250KiB external parents in the reserved 1 MiB budget"
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
