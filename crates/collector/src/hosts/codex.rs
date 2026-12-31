use crate::hosts::{
    conversation_presentation_from_parts, delegation_from_process, is_worker_stop_unconfirmed,
    process_failed_failure, process_incomplete_failure, submit_core_sample, CollectorPaths,
    GuardedEnhancer, GuardedResult, SampleMeta,
};
use crate::worker::{DatabaseReaderClient, DEFAULT_READER_TIMEOUT};
use coding_lights_core::health::{MonitorSource, SampleCoverage};
use coding_lights_core::hosts::{is_hex_lower, is_uuid_lower, sha256_hex, BuiltinHostLane};
use coding_lights_core::internal_event::{
    InternalEvent, InternalPresentationEvent, InternalPresenceEvent, InternalReadReceiptEvent,
    InternalSessionEndEvent, InternalTurnReplyBackfillEvent, InternalWorkspace,
};
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::{
    ClientSurface, EventPlatform, EventVia, PresenceScope, ReadReceiptSurface,
};
use coding_lights_engine::EngineHandle;
use coding_lights_os_lite::identity::{
    codex_cli_process_task_id, codex_desktop_process_task_id, codex_floor_started_at_ms,
};
use coding_lights_os_lite::private_files::{
    parse_strict_json, read_codex_unread_binding, read_private_text_file_status, PrivateReadStatus,
};
use coding_lights_os_lite::process::{
    cli_agent_from_executable, is_nested_cli_process, resolve_process_orchestration, sanitize_tty,
    CwdObservation, ProcessEnumerator, ProcessRow,
};
use coding_lights_os_lite::reader_protocol::{
    CodexColdBootUnread, CodexGlobalStateRequest, CodexStateDbRequest, CodexTurnReadReceipt,
};
use coding_lights_os_lite::workspace::resolve_workspace_identity;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use tokio::sync::watch;

pub const CODEX_DESKTOP_PRESENCE_PROJECT_ID: &str = "codex-desktop-presence";
const CODEX_DESKTOP_UNLINKED_PROJECT_ID: &str = "codex-desktop-unlinked";
const CODEX_CLI_PROCESS_LIMIT: usize = 64;
const CODEX_DESKTOP_PROCESS_LIMIT: usize = 16;
const CODEX_GLOBAL_STATE_JSON_MAX_BYTES: usize = 4 * 1024 * 1024;
const CODEX_GLOBAL_STATE_ROOT_PATH_LIMIT: usize = 16;
const CODEX_COLD_BOOT_UNREAD_CAP: usize = 64;
const CODEX_CONSUMED_REVISIONS_PER_TURN_CAP: usize = 64;
const CODEX_CONSUMED_REVISION_KEYS_CAP: usize = 256;

fn is_valid_local_project_id(id: &str) -> bool {
    is_uuid_lower(id)
        || id
            .strip_prefix("local-")
            .is_some_and(|hex| is_hex_lower(hex, 32))
}

fn codex_unread_completion_id(thread_id: &str, turn_hash: &str) -> String {
    sha256_hex(
        format!(
            "coding-lights:codex-unread:v2\0{}\0{turn_hash}",
            thread_id.trim().to_ascii_lowercase()
        )
        .as_bytes(),
    )
}

struct CodexProjectRootsLoaded {
    roots_by_thread: BTreeMap<String, Vec<String>>,
    projectless_threads: BTreeSet<String>,
    complete: bool,
}

struct CodexProjectRootsError {
    worker_stop_unconfirmed: bool,
}

/// Resolves project root paths for a bounded list of Codex thread IDs from
/// `.codex-global-state.sqlite` (via the isolated `database-reader`), falling back to
/// `.codex-global-state.json` (<= 4 MiB) ONLY when the SQLite file is absent.
/// Enforces identical strict fail-closed validation across both formats and propagates
/// `KillFailed`/`ReapTimeout` so caller never swallows unconfirmed worker termination.
async fn load_codex_thread_project_roots(
    codex_home: &Path,
    thread_ids: &[String],
    reader_client: &dyn DatabaseReaderClient,
    cancel: watch::Receiver<bool>,
) -> Result<CodexProjectRootsLoaded, CodexProjectRootsError> {
    if thread_ids.is_empty() {
        return Ok(CodexProjectRootsLoaded {
            roots_by_thread: BTreeMap::new(),
            projectless_threads: BTreeSet::new(),
            complete: true,
        });
    }
    let sqlite_path = codex_home.join(".codex-global-state.sqlite");
    match std::fs::symlink_metadata(&sqlite_path) {
        Ok(_) => {
            let req = CodexGlobalStateRequest {
                database_path: sqlite_path.to_string_lossy().into_owned(),
                requested_thread_ids: thread_ids.to_vec(),
            };
            return match reader_client
                .codex_global_state(req, DEFAULT_READER_TIMEOUT, cancel)
                .await
            {
                Ok(resp) if resp.loaded => {
                    let mut roots_by_thread = BTreeMap::new();
                    for (tid, pid) in &resp.thread_project_ids {
                        if let Some(roots) = resp.project_roots_by_id.get(pid)
                            && !roots.is_empty()
                        {
                            roots_by_thread.insert(tid.clone(), roots.clone());
                        }
                    }
                    let projectless_threads: BTreeSet<String> =
                        resp.projectless_thread_ids.into_iter().collect();
                    let complete = resp.local_projects_loaded
                        && resp.thread_project_assignments_loaded
                        && resp.thread_project_mappings_complete;
                    Ok(CodexProjectRootsLoaded {
                        roots_by_thread,
                        projectless_threads,
                        complete,
                    })
                }
                Ok(_) => Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                }),
                Err(err) => Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: is_worker_stop_unconfirmed(&err),
                }),
            };
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {
            return Err(CodexProjectRootsError {
                worker_stop_unconfirmed: false,
            });
        }
    }

    let json_path = codex_home.join(".codex-global-state.json");
    let raw = match read_private_text_file_status(&json_path, CODEX_GLOBAL_STATE_JSON_MAX_BYTES) {
        PrivateReadStatus::Read(raw) => raw,
        PrivateReadStatus::Missing | PrivateReadStatus::Invalid => {
            return Err(CodexProjectRootsError {
                worker_stop_unconfirmed: false,
            });
        }
    };
    let Ok(parsed) = parse_strict_json(&raw, false) else {
        return Err(CodexProjectRootsError {
            worker_stop_unconfirmed: false,
        });
    };
    let Some(root_obj) = parsed.as_object() else {
        return Err(CodexProjectRootsError {
            worker_stop_unconfirmed: false,
        });
    };

    let has_local_projects = root_obj.contains_key("local-projects");
    let has_assignments = root_obj.contains_key("thread-project-assignments");
    let has_projectless = root_obj.contains_key("projectless-thread-ids");

    let mut thread_project_ids: BTreeMap<String, String> = BTreeMap::new();
    if has_assignments {
        let Some(assignments) = root_obj
            .get("thread-project-assignments")
            .and_then(Value::as_object)
        else {
            return Err(CodexProjectRootsError {
                worker_stop_unconfirmed: false,
            });
        };
        for tid in thread_ids {
            let Some(raw_entry) = assignments.get(tid) else {
                continue;
            };
            let Some(entry) = raw_entry.as_object() else {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            };
            let (Some(kind), Some(pid)) = (
                entry.get("projectKind").and_then(Value::as_str),
                entry.get("projectId").and_then(Value::as_str),
            ) else {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            };
            if kind != "local" {
                continue;
            }
            if !is_valid_local_project_id(pid) {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            }
            thread_project_ids.insert(tid.clone(), pid.to_owned());
        }
    }

    let requested_set: BTreeSet<&str> = thread_ids.iter().map(String::as_str).collect();
    let mut projectless_threads = BTreeSet::new();
    if has_projectless {
        let Some(raw_projectless) = root_obj
            .get("projectless-thread-ids")
            .and_then(Value::as_array)
        else {
            return Err(CodexProjectRootsError {
                worker_stop_unconfirmed: false,
            });
        };
        for item in raw_projectless {
            let Some(tid) = item.as_str() else {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            };
            if !is_uuid_lower(tid) {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            }
            if requested_set.contains(tid) && !thread_project_ids.contains_key(tid) {
                projectless_threads.insert(tid.to_owned());
            }
        }
    }

    let mut project_roots_by_id: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if has_local_projects {
        let Some(local_projects) = root_obj.get("local-projects").and_then(Value::as_object) else {
            return Err(CodexProjectRootsError {
                worker_stop_unconfirmed: false,
            });
        };
        let referenced: BTreeSet<&str> = thread_project_ids.values().map(String::as_str).collect();
        for pid in referenced {
            let Some(raw_proj) = local_projects.get(pid) else {
                continue;
            };
            let Some(proj) = raw_proj.as_object() else {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            };
            if proj.get("id").and_then(Value::as_str) != Some(pid) {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            }
            let Some(raw_roots) = proj.get("rootPaths").and_then(Value::as_array) else {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            };
            if raw_roots.is_empty() || raw_roots.len() > CODEX_GLOBAL_STATE_ROOT_PATH_LIMIT {
                return Err(CodexProjectRootsError {
                    worker_stop_unconfirmed: false,
                });
            }
            let mut roots = Vec::with_capacity(raw_roots.len());
            for item in raw_roots {
                let Some(s) = item.as_str() else {
                    return Err(CodexProjectRootsError {
                        worker_stop_unconfirmed: false,
                    });
                };
                let trimmed = s.trim();
                if !trimmed.is_empty() && trimmed.len() <= 4096 {
                    roots.push(trimmed.to_owned());
                }
            }
            if !roots.is_empty() {
                project_roots_by_id.insert(pid.to_owned(), roots);
            }
        }
    }

    let mut roots_by_thread = BTreeMap::new();
    for (tid, pid) in &thread_project_ids {
        if let Some(roots) = project_roots_by_id.get(pid) {
            roots_by_thread.insert(tid.clone(), roots.clone());
        }
    }
    let only_projectless = has_projectless && !has_local_projects && !has_assignments;
    let local_projects_loaded = has_local_projects || only_projectless;
    let assignments_loaded = has_assignments || only_projectless;
    let mappings_complete = roots_by_thread.len() == thread_project_ids.len();

    Ok(CodexProjectRootsLoaded {
        roots_by_thread,
        projectless_threads,
        complete: local_projects_loaded && assignments_loaded && mappings_complete,
    })
}

fn is_codex_desktop_exe(executable: &str) -> bool {
    let lower = executable.replace('\\', "/").to_ascii_lowercase();
    lower.ends_with("/codex.app/contents/macos/codex")
        || lower.ends_with("/chatgpt.app/contents/macos/chatgpt")
}

#[derive(Debug)]
pub struct CodexPollOutcome {
    pub tool_present: bool,
    pub coverage: SampleCoverage,
    pub enhancer_failed: bool,
    pub worker_stop_unconfirmed: bool,
}

pub struct CodexCollector {
    paths: CollectorPaths,
    cwd_cache: BTreeMap<u32, ((u64, u64), String, i64)>,
    consumed_receipt_revisions: BTreeMap<String, Vec<String>>,
    consumed_revision_order: Vec<String>,
    cold_boot_account_key: Option<String>,
    cold_boot_desktop_sig: Option<String>,
    cold_boot_initialized: bool,
    cold_boot_unread: BTreeMap<String, CodexColdBootUnread>,
}

impl CodexCollector {
    pub fn new(paths: CollectorPaths) -> Self {
        Self {
            paths,
            cwd_cache: BTreeMap::new(),
            consumed_receipt_revisions: BTreeMap::new(),
            consumed_revision_order: Vec::new(),
            cold_boot_account_key: None,
            cold_boot_desktop_sig: None,
            cold_boot_initialized: false,
            cold_boot_unread: BTreeMap::new(),
        }
    }

    /// Revoking titles alone MUST NOT wipe `cold_boot_account_key` or cold-boot tracking while
    /// `codex_session_access_enabled` keeps DB sessions alive (prevents cross-account pollution).
    pub fn reset_metadata_state(&mut self) {}

    /// Called only after underlying Codex DB session access is revoked (and Engine has already
    /// atomically retired Codex DB-recovered sessions).
    pub fn reset_data_access_state(&mut self) {
        self.reset_enhancer_state();
    }

    pub fn reset_enhancer_state(&mut self) {
        self.cold_boot_account_key = None;
        self.cold_boot_desktop_sig = None;
        self.cold_boot_initialized = false;
        self.cold_boot_unread.clear();
        self.consumed_receipt_revisions.clear();
        self.consumed_revision_order.clear();
    }

    /// Retires all currently active `codex-desktop` `backfill: true` sessions in the engine.
    /// Returns `true` ONLY when every retirement succeeded (returns `false` if any event was
    /// rejected e.g. by a concurrent `authorization_epoch` bump so the caller retries next poll).
    fn retire_active_backfill_sessions(
        engine: &EngineHandle,
        auth_epoch: u64,
        source: &MonitorSource,
        run: u64,
        ts: &str,
    ) -> bool {
        let active_backfills: Vec<(String, String, String)> = engine.with_engine(|e| {
            e.store()
                .sessions
                .values()
                .filter(|s| {
                    s.agent == "codex-desktop"
                        && s.platform.as_str() == "macos"
                        && s.execution
                            .current
                            .reply
                            .as_ref()
                            .is_some_and(|r| r.backfill)
                })
                .map(|s| {
                    (
                        s.location.project_id.clone(),
                        s.task_id.clone(),
                        s.generation.clone(),
                    )
                })
                .collect()
        });
        let mut all_ok = true;
        for (proj_id, tid, generation) in active_backfills {
            let end_ev = InternalEvent::SessionEnd(InternalSessionEndEvent {
                agent: "codex-desktop".to_owned(),
                platform: EventPlatform::Macos,
                project_id: proj_id,
                task_id: tid,
                expected_generation: Some(generation),
                backfill: true,
                timestamp: Some(ts.to_owned()),
                surface: Some(ClientSurface::Desktop),
                tty: None,
            });
            match engine.process_collector_event(auth_epoch, source, run, end_ev) {
                Ok(out) if out.decision.ok => {}
                _ => all_ok = false,
            }
        }
        all_ok
    }

    fn has_consumed_revision(&self, key: &str, revision: &str) -> bool {
        self.consumed_receipt_revisions
            .get(key)
            .is_some_and(|revs| revs.iter().any(|r| r == revision))
    }

    fn record_consumed_revision(&mut self, key: String, revision: String) {
        if let Some(pos) = self.consumed_revision_order.iter().position(|k| k == &key) {
            self.consumed_revision_order.remove(pos);
        }
        self.consumed_revision_order.push(key.clone());
        let entry = self.consumed_receipt_revisions.entry(key).or_default();
        if !entry.iter().any(|r| r == &revision) {
            if entry.len() >= CODEX_CONSUMED_REVISIONS_PER_TURN_CAP {
                entry.remove(0);
            }
            entry.push(revision);
        }
        while self.consumed_revision_order.len() > CODEX_CONSUMED_REVISION_KEYS_CAP {
            let oldest = self.consumed_revision_order.remove(0);
            self.consumed_receipt_revisions.remove(&oldest);
        }
    }

    pub async fn poll_once(
        &mut self,
        engine: &EngineHandle,
        enumerator: &dyn ProcessEnumerator,
        reader: Option<&dyn DatabaseReaderClient>,
        meta: SampleMeta,
        cancel: watch::Receiver<bool>,
    ) -> Result<CodexPollOutcome, &'static str> {
        let auth_epoch = meta.auth_epoch;
        let started_ms = engine.now_ms();
        let source = MonitorSource::HostPoll {
            lane: BuiltinHostLane::Codex,
        };
        let snap = enumerator.enumerate_snapshot(started_ms);
        let mut partial = !snap.is_complete();
        let mut core_cwd_failed = false;

        let mut desktop_rows: Vec<&ProcessRow> = Vec::new();
        let mut raw_cli_rows: Vec<&ProcessRow> = Vec::new();
        for row in &snap.rows {
            if row.is_zombie_or_exiting() {
                continue;
            }
            if is_codex_desktop_exe(&row.executable) {
                if desktop_rows.len() >= CODEX_DESKTOP_PROCESS_LIMIT {
                    partial = true;
                } else {
                    desktop_rows.push(row);
                }
            } else if cli_agent_from_executable(&row.executable) == Some("codex-desktop") {
                if raw_cli_rows.len() >= CODEX_CLI_PROCESS_LIMIT {
                    partial = true;
                } else {
                    raw_cli_rows.push(row);
                }
            }
        }

        let cli_pids: BTreeSet<u32> = raw_cli_rows.iter().map(|r| r.pid).collect();
        let cli_rows: Vec<&ProcessRow> = raw_cli_rows
            .into_iter()
            .filter(|r| !is_nested_cli_process(&snap.rows, r.pid, "codex-desktop", Some(&cli_pids)))
            .collect();
        let live_cli_pids: BTreeSet<u32> = cli_rows.iter().map(|r| r.pid).collect();
        self.cwd_cache.retain(|pid, _| live_cli_pids.contains(pid));

        let now_ms = engine.now_ms();
        let ts = format_iso_ms(now_ms);
        let mut live_task_ids = BTreeSet::new();
        let mut live_cli_by_pid: BTreeMap<u32, i64> = BTreeMap::new();

        for row in &desktop_rows {
            let task_id =
                codex_desktop_process_task_id(row.pid, &row.start_identity, &row.executable);
            live_task_ids.insert(task_id.clone());
            let ev = InternalEvent::Presence(InternalPresenceEvent {
                agent: "codex-desktop".to_owned(),
                platform: EventPlatform::Macos,
                project_id: CODEX_DESKTOP_PRESENCE_PROJECT_ID.to_owned(),
                task_id,
                scope: PresenceScope::Host,
                timestamp: Some(ts.clone()),
                workspace: InternalWorkspace::named("Codex", ""),
                surface: Some(ClientSurface::Desktop),
                tty: None,
                delegation: None,
            });
            engine.process_collector_event(auth_epoch, &source, meta.run, ev)?;
        }

        for row in &cli_rows {
            let delegation = resolve_process_orchestration(&snap.rows, row.pid, "codex-desktop")
                .and_then(delegation_from_process);
            let tty = if delegation.is_some() {
                None
            } else {
                sanitize_tty(&row.terminal_tty)
            };
            if tty.is_none() && delegation.is_none() {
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
            // Only mark PID as live AFTER confirming it is not exited/reused!
            live_cli_by_pid.insert(row.pid, codex_floor_started_at_ms(row.started_at_ms));
            let Some(cwd) = cwd_opt else {
                continue;
            };
            let Some(ident) = resolve_workspace_identity(&cwd, Some(&self.paths.support_dir)) else {
                continue;
            };
            let task_id = codex_cli_process_task_id(
                row.pid,
                tty.as_deref(),
                &row.start_identity,
                &row.executable,
            );
            live_task_ids.insert(task_id.clone());
            let surface = if tty.is_some() {
                ClientSurface::Terminal
            } else {
                ClientSurface::Unknown
            };
            let ev = InternalEvent::Presence(InternalPresenceEvent {
                agent: "codex-desktop".to_owned(),
                platform: EventPlatform::Macos,
                project_id: ident.project_id,
                task_id,
                scope: PresenceScope::Project,
                timestamp: Some(ts.clone()),
                workspace: InternalWorkspace::named(ident.project_name, ident.project_path),
                surface: Some(surface),
                tty,
                delegation,
            });
            engine.process_collector_event(auth_epoch, &source, meta.run, ev)?;
        }

        let desktop_running = !desktop_rows.is_empty();
        if !partial && !core_cwd_failed {
            let to_retire = engine.with_engine(|e| {
                e.observe_collector_watcher_lease(
                    auth_epoch,
                    &source,
                    meta.run,
                    BuiltinHostLane::Codex.macos_watcher_lease(),
                    now_ms,
                );
                let mut retire = Vec::new();
                for p in e.store().presence.values() {
                    if p.agent != "codex-desktop" || p.platform.as_str() != "macos" {
                        continue;
                    }
                    if p.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if !live_task_ids.contains(&p.task_id) {
                        retire.push((p.project_id.clone(), p.task_id.clone(), p.generation.clone()));
                    }
                }
                for s in e.store().sessions.values() {
                    if s.agent != "codex-desktop" || s.platform.as_str() != "macos" {
                        continue;
                    }
                    if s.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if s.owner.surface == Some(coding_lights_core::types::ClientSurface::Unknown) {
                        continue;
                    }
                    let exited = if let Some(ref tty) = s.owner.tty {
                        let _ = tty;
                        s.owner.process_instance.as_deref().is_some_and(|pi| {
                            pi.split_once(':')
                                .and_then(|(p, b)| Some((p.parse::<u32>().ok()?, b.parse::<i64>().ok()?)))
                                .is_some_and(|(pid, birth_ms)| {
                                    live_cli_by_pid.get(&pid) != Some(&codex_floor_started_at_ms(birth_ms))
                                })
                        })
                    } else {
                        s.owner.surface != Some(coding_lights_core::types::ClientSurface::Terminal)
                            && !desktop_running
                    };
                    if exited {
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
                    agent: "codex-desktop".to_owned(),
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

        // Submit CORE health sample IMMEDIATELY before optional SQLite Enhancer runs!
        let (coverage, failure) = if core_cwd_failed {
            (SampleCoverage::Failed, Some(process_failed_failure()))
        } else if partial {
            (SampleCoverage::Partial, Some(process_incomplete_failure()))
        } else {
            (SampleCoverage::Complete, None)
        };
        let core_duration = engine.now_ms().saturating_sub(started_ms);
        submit_core_sample(engine, meta, source.clone(), coverage, failure, core_duration)?;

        // Enhancer: Codex state_5.sqlite exact read receipts, cold-boot unread & titles
        // (independent failure NEVER turns light red!).
        // Require `desktop_running`, strict `ClientSurface::Desktop`, and account-scoped revision memory!
        let mut enhancer_failed = false;
        let mut worker_stop_unconfirmed = false;
        let runtime_config_path = self.paths.runtime_config_path.clone();
        let session_guard = GuardedEnhancer::new(&runtime_config_path, |cfg| {
            cfg.codex_session_access_enabled
        });
        // Never wipe backfill sessions or revision history during a `Partial` process
        // enumeration where desktop processes may simply have been truncated!
        let desktop_confirmed_absent = !partial && !desktop_running;
        // Read runtime.json ONCE to evaluate correlated session + title permissions atomically.
        let pre_cfg = session_guard.read_allowed();
        let session_allowed = pre_cfg.is_some();
        let titles_allowed_pre = pre_cfg
            .as_ref()
            .is_some_and(|c| c.codex_conversation_metadata_access_enabled);
        let pre_sync_ok = engine
            .sync_host_disk_consent(
                auth_epoch,
                BuiltinHostLane::Codex,
                titles_allowed_pre,
                session_allowed,
            )
            .is_ok();
        if !session_allowed {
            // Direct disk revocation of `codex_session_access_enabled` is driven by
            // the `allowed -> revoked` consent edge so `revocation_epoch` bumps ONCE even if an
            // ordinary `SessionEnd` already removed all sessions (`changed == false`).
            if pre_sync_ok {
                self.reset_enhancer_state();
            }
        } else if desktop_confirmed_absent {
            let retired_ok = Self::retire_active_backfill_sessions(
                engine,
                auth_epoch,
                &source,
                meta.run,
                &ts,
            );
            if retired_ok {
                self.reset_enhancer_state();
            }
        }
        if session_allowed
            && desktop_running
            && let Some(reader_client) = reader
        {
            let auth_path = self.paths.codex_home.join("auth.json");
            let state_db = self.paths.codex_home.join("state_5.sqlite");
            let binding_opt = read_codex_unread_binding(&auth_path, now_ms);
            if binding_opt.is_none()
                && Self::retire_active_backfill_sessions(engine, auth_epoch, &source, meta.run, &ts)
            {
                self.reset_enhancer_state();
            }
            // Track account identity separately from Desktop PID signature!
            // - Account switch ALWAYS retires old backfill sessions even if `state_5.sqlite` is
            //   missing or `partial` is true, and ONLY updates scope if retirement succeeded.
            // - Desktop PID signature changes ONLY trigger reset when `!partial` so a truncated
            //   non-empty `Partial` process snapshot NEVER wipes backfill or revision history!
            if let Some(binding) = binding_opt {
                let account_changed = self
                    .cold_boot_account_key
                    .as_deref()
                    .is_some_and(|prev| prev != binding.identity_key.as_str());
                let desktop_sig = if !partial {
                    let mut sig: Vec<String> = desktop_rows
                        .iter()
                        .map(|r| {
                            format!("{}:{}", r.pid, codex_floor_started_at_ms(r.started_at_ms))
                        })
                        .collect();
                    sig.sort();
                    Some(sig.join(","))
                } else {
                    None
                };
                let desktop_sig_changed = desktop_sig.as_deref().is_some_and(|cur| {
                    self.cold_boot_desktop_sig
                        .as_deref()
                        .is_some_and(|prev| prev != cur)
                });
                let mut scope_ready = true;
                if account_changed || desktop_sig_changed {
                    if Self::retire_active_backfill_sessions(
                        engine,
                        auth_epoch,
                        &source,
                        meta.run,
                        &ts,
                    ) {
                        self.reset_enhancer_state();
                        self.cold_boot_account_key = Some(binding.identity_key.clone());
                        if let Some(sig) = desktop_sig {
                            self.cold_boot_desktop_sig = Some(sig);
                        }
                    } else {
                        // Retirement was rejected (e.g. concurrent epoch bump) — keep old
                        // scope intact so the very next poll retries retirement cleanly!
                        scope_ready = false;
                        enhancer_failed = true;
                    }
                } else {
                    if self.cold_boot_account_key.is_none() {
                        self.cold_boot_account_key = Some(binding.identity_key.clone());
                    }
                    if self.cold_boot_desktop_sig.is_none()
                        && let Some(sig) = desktop_sig
                    {
                        self.cold_boot_desktop_sig = Some(sig);
                    }
                }
                if scope_ready && state_db.is_file() {
                    let (pending_threads, tracked_desktop_threads, candidate_title_threads) =
                        engine.with_engine(|e| {
                            let mut pending = Vec::new();
                            let mut desktop = Vec::new();
                            let mut titles = Vec::new();
                            for s in e.store().sessions.values() {
                                if s.agent != "codex-desktop"
                                    || s.platform.as_str() != "macos"
                                    || s.owner.surface != Some(ClientSurface::Desktop)
                                    || s.owner.tty.is_some()
                                    || !is_uuid_lower(&s.task_id)
                                {
                                    continue;
                                }
                                let is_backfill = s
                                    .execution
                                    .current
                                    .reply
                                    .as_ref()
                                    .is_some_and(|r| r.backfill);
                                if desktop.len() < 576 {
                                    desktop.push((
                                        s.location.project_id.clone(),
                                        s.task_id.clone(),
                                        s.generation.clone(),
                                        is_backfill,
                                    ));
                                }
                                if let Some(ref reply) = s.execution.current.reply
                                    && reply.viewed_at_ms.is_none()
                                    && let Some(ref cid) = reply.completion_id
                                {
                                    pending.push((
                                        s.location.project_id.clone(),
                                        s.task_id.clone(),
                                        s.generation.clone(),
                                        cid.clone(),
                                        reply.turn_id.clone(),
                                        reply.backfill,
                                    ));
                                }
                                if titles.len() < 32 {
                                    titles.push((
                                        s.location.project_id.clone(),
                                        s.task_id.clone(),
                                        s.generation.clone(),
                                    ));
                                }
                            }
                            (pending, desktop, titles)
                        });
                    let mut receipt_id_set: BTreeSet<String> = pending_threads
                        .iter()
                        .map(|(_, tid, _, _, _, _)| tid.clone())
                        .collect();
                    for tid in self.cold_boot_unread.keys() {
                        receipt_id_set.insert(tid.clone());
                    }
                    let receipt_ids: Vec<String> = receipt_id_set.into_iter().collect();
                    let tracked_desktop_thread_ids: Vec<String> = tracked_desktop_threads
                        .iter()
                        .map(|(_, tid, _, _)| tid.clone())
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .collect();
                    let want_cold_boot = !self.cold_boot_initialized;
                    // Derive `title_thread_ids` from the SINGLE atomic `runtime.json` snapshot
                    // read inside `session_guard.run_guarded` right before launching the DB reader,
                    // so `(session=on, title=off) -> (session=off, title=on)` can NEVER trigger a title query!
                    let mut title_threads = Vec::new();
                    let state_res = if !receipt_ids.is_empty()
                        || !tracked_desktop_thread_ids.is_empty()
                        || !candidate_title_threads.is_empty()
                        || want_cold_boot
                    {
                        let state_db_path = state_db.to_string_lossy().into_owned();
                        let expected_id_key = binding.identity_key.clone();
                        let cancel_state = cancel.clone();
                        let mut skip_empty_query = false;
                        let res = session_guard
                            .run_guarded(
                                |snap| {
                                    let title_ids: Vec<String> =
                                        if snap.codex_conversation_metadata_access_enabled {
                                            title_threads = candidate_title_threads;
                                            title_threads
                                                .iter()
                                                .map(|(_, tid, _)| tid.clone())
                                                .collect()
                                        } else {
                                            let _ = engine.sync_host_disk_consent(
                                                auth_epoch,
                                                BuiltinHostLane::Codex,
                                                false,
                                                true,
                                            );
                                            Vec::new()
                                        };
                                    if receipt_ids.is_empty()
                                        && tracked_desktop_thread_ids.is_empty()
                                        && title_ids.is_empty()
                                        && !want_cold_boot
                                    {
                                        skip_empty_query = true;
                                        return futures_or_skip_codex(None);
                                    }
                                    let req = CodexStateDbRequest {
                                        database_path: state_db_path,
                                        expected_identity_key: expected_id_key,
                                        receipt_thread_ids: receipt_ids,
                                        tracked_desktop_thread_ids,
                                        include_cold_boot_unread: want_cold_boot,
                                        title_thread_ids: title_ids,
                                    };
                                    futures_or_skip_codex(Some(reader_client.codex_state_db(
                                        req,
                                        DEFAULT_READER_TIMEOUT,
                                        cancel_state,
                                    )))
                                },
                                || {
                                    read_codex_unread_binding(&auth_path, engine.now_ms()).as_ref()
                                        == Some(&binding)
                                },
                                || {
                                    let latest_cfg =
                                        crate::hosts::read_runtime_config(&runtime_config_path);
                                    let sync_ok = engine
                                        .sync_host_disk_consent(
                                            auth_epoch,
                                            BuiltinHostLane::Codex,
                                            false,
                                            false,
                                        )
                                        .is_ok();
                                    if sync_ok {
                                        self.reset_enhancer_state();
                                    }
                                    if let Some(cfg) =
                                        latest_cfg.filter(|c| c.codex_session_access_enabled)
                                    {
                                        // Scope change (account switch) while consent stayed on:
                                        // restore Engine consent flags after purging old account.
                                        let _ = engine.sync_host_disk_consent(
                                            auth_epoch,
                                            BuiltinHostLane::Codex,
                                            cfg.codex_conversation_metadata_access_enabled,
                                            true,
                                        );
                                    }
                                },
                            )
                            .await;
                        if skip_empty_query {
                            None
                        } else {
                            Some(res)
                        }
                    } else {
                        None
                    };
                    if let Some(state_res) = state_res {
                        match state_res {
                            GuardedResult::Ready {
                                value: Some(resp),
                                post_config: _,
                            } if resp.loaded => {
                                //                                 // Resolve project assignments BEFORE freezing cold-boot unread,
                                // propagate worker reap failure, and re-verify privacy consent +
                                // account binding AFTER the second async DB read!
                                let mut account_still_valid = true;
                                if !self.cold_boot_initialized && resp.cold_boot_available {
                                    let candidate_unread: Vec<CodexColdBootUnread> = resp
                                        .cold_boot_unread
                                        .iter()
                                        .filter(|item| is_uuid_lower(&item.thread_id))
                                        .cloned()
                                        .collect();
                                    let cold_ids: Vec<String> = candidate_unread
                                        .iter()
                                        .map(|item| item.thread_id.clone())
                                        .collect();
                                    let codex_home = self.paths.codex_home.clone();
                                    let roots_res = session_guard
                                        .run_guarded(
                                            |_| {
                                                load_codex_thread_project_roots(
                                                    &codex_home,
                                                    &cold_ids,
                                                    reader_client,
                                                    cancel.clone(),
                                                )
                                            },
                                            || {
                                                read_codex_unread_binding(
                                                    &auth_path,
                                                    engine.now_ms(),
                                                )
                                                .as_ref()
                                                    == Some(&binding)
                                            },
                                            || {
                                                let latest_cfg = crate::hosts::read_runtime_config(
                                                    &runtime_config_path,
                                                );
                                                let sync_ok = engine
                                                    .sync_host_disk_consent(
                                                        auth_epoch,
                                                        BuiltinHostLane::Codex,
                                                        false,
                                                        false,
                                                    )
                                                    .is_ok();
                                                if sync_ok {
                                                    self.reset_enhancer_state();
                                                }
                                                if let Some(cfg) = latest_cfg
                                                    .filter(|c| c.codex_session_access_enabled)
                                                {
                                                    let _ = engine.sync_host_disk_consent(
                                                        auth_epoch,
                                                        BuiltinHostLane::Codex,
                                                        cfg.codex_conversation_metadata_access_enabled,
                                                        true,
                                                    );
                                                }
                                            },
                                        )
                                        .await;

                                    match roots_res {
                                        GuardedResult::Revoked => {
                                            account_still_valid = false;
                                        }
                                        GuardedResult::Failed { error, revoked, .. } => {
                                            enhancer_failed = true;
                                            if error.worker_stop_unconfirmed {
                                                worker_stop_unconfirmed = true;
                                            }
                                            if revoked {
                                                account_still_valid = false;
                                            }
                                        }
                                        GuardedResult::Ready {
                                            value:
                                                CodexProjectRootsLoaded {
                                                    roots_by_thread,
                                                    projectless_threads,
                                                    complete: true,
                                                },
                                            ..
                                        } => {
                                            // Do NOT freeze `cold_boot_initialized = true` if any
                                            // unread thread has not yet appeared in either local assignments
                                            // or `projectless-thread-ids`, OR if engine rejected submission
                                            // (e.g. capacity limit or concurrent epoch bump). Keep `cold_boot_unread`
                                            // bounded to the current candidate set (<= 64).
                                            let mut all_accounted_for = true;
                                            let mut next_unread = BTreeMap::new();
                                            for item in candidate_unread
                                                .into_iter()
                                                .take(CODEX_COLD_BOOT_UNREAD_CAP)
                                            {
                                                let resolved = roots_by_thread
                                                    .get(&item.thread_id)
                                                    .and_then(|roots| {
                                                        roots.iter().find_map(|root| {
                                                            resolve_workspace_identity(
                                                                root,
                                                                Some(&self.paths.support_dir),
                                                            )
                                                        })
                                                    });
                                                let target = match resolved {
                                                    Some(ident) => Some((
                                                        ident.project_id,
                                                        ident.project_name,
                                                        ident.project_path,
                                                    )),
                                                    None if projectless_threads
                                                        .contains(&item.thread_id) =>
                                                    {
                                                        Some((
                                                            CODEX_DESKTOP_UNLINKED_PROJECT_ID
                                                                .to_owned(),
                                                            "未关联项目".to_owned(),
                                                            String::new(),
                                                        ))
                                                    }
                                                    None => None,
                                                };
                                                let Some((proj_id, proj_name, proj_cwd)) = target
                                                else {
                                                    all_accounted_for = false;
                                                    continue;
                                                };
                                                let cid = codex_unread_completion_id(
                                                    &item.thread_id,
                                                    &item.last_published_turn_hash,
                                                );
                                                let ev = InternalEvent::TurnReplyBackfill(
                                                    InternalTurnReplyBackfillEvent {
                                                        agent: "codex-desktop".to_owned(),
                                                        platform: EventPlatform::Macos,
                                                        project_id: proj_id,
                                                        task_id: item.thread_id.clone(),
                                                        completion_id: cid,
                                                        expected_generation: None,
                                                        timestamp: ts.clone(),
                                                        workspace: InternalWorkspace::named(
                                                            proj_name, proj_cwd,
                                                        ),
                                                        surface: Some(ClientSurface::Desktop),
                                                    },
                                                );
                                                if matches!(
                                                    engine.process_collector_event(
                                                        auth_epoch,
                                                        &source,
                                                        meta.run,
                                                        ev,
                                                    ),
                                                    Ok(out) if out.decision.ok
                                                ) {
                                                    next_unread
                                                        .insert(item.thread_id.clone(), item);
                                                } else {
                                                    all_accounted_for = false;
                                                }
                                            }
                                            self.cold_boot_unread = next_unread;
                                            if all_accounted_for {
                                                self.cold_boot_initialized = true;
                                            } else {
                                                enhancer_failed = true;
                                            }
                                        }
                                        GuardedResult::Ready {
                                            value:
                                                CodexProjectRootsLoaded {
                                                    complete: false,
                                                    ..
                                                },
                                            ..
                                        } => {
                                            // Fail-closed — do NOT fabricate unlinked projects or
                                            // freeze cold-boot state when global state is incomplete;
                                            // keep retrying on subsequent polls!
                                            enhancer_failed = true;
                                        }
                                    }
                                } else if self.cold_boot_initialized
                                    && !self.cold_boot_unread.is_empty()
                                    && resp.receipts_table_available
                                {
                                    let keys: Vec<String> =
                                        self.cold_boot_unread.keys().cloned().collect();
                                    for tid in keys {
                                        let Some(frozen) = self.cold_boot_unread.get(&tid) else {
                                            continue;
                                        };
                                        if let Some(receipt) = resp.receipts_by_thread.get(&tid) {
                                            let still_unread = matches!(
                                                receipt,
                                                CodexTurnReadReceipt::Unread {
                                                    last_published_turn_hash,
                                                    ..
                                                } if last_published_turn_hash
                                                    == &frozen.last_published_turn_hash
                                            );
                                            if !still_unread {
                                                self.cold_boot_unread.remove(&tid);
                                            }
                                        }
                                    }
                                }

                                if !account_still_valid {
                                    return Ok(CodexPollOutcome {
                                        tool_present: !live_task_ids.is_empty() || desktop_running,
                                        coverage,
                                        enhancer_failed,
                                        worker_stop_unconfirmed,
                                    });
                                }

                                // Retire tracked desktop sessions proven by `state_5.sqlite` to be
                                // archived, subagent/guardian, or non-interactive `exec` threads.
                                let non_interactive_set: BTreeSet<&str> = resp
                                    .non_interactive_thread_ids
                                    .iter()
                                    .map(String::as_str)
                                    .collect();
                                if !non_interactive_set.is_empty() {
                                    for (proj_id, tid, generation, backfill) in
                                        &tracked_desktop_threads
                                    {
                                        if !non_interactive_set.contains(tid.as_str()) {
                                            continue;
                                        }
                                        let end_ev =
                                            InternalEvent::SessionEnd(InternalSessionEndEvent {
                                                agent: "codex-desktop".to_owned(),
                                                platform: EventPlatform::Macos,
                                                project_id: proj_id.clone(),
                                                task_id: tid.clone(),
                                                expected_generation: Some(generation.clone()),
                                                backfill: *backfill,
                                                timestamp: Some(ts.clone()),
                                                surface: Some(ClientSurface::Desktop),
                                                tty: None,
                                            });
                                        if matches!(
                                            engine.process_collector_event(
                                                auth_epoch,
                                                &source,
                                                meta.run,
                                                end_ev,
                                            ),
                                            Ok(out) if out.decision.ok
                                        ) {
                                            self.cold_boot_unread.remove(tid);
                                        }
                                    }
                                }

                                // Exact per-turn read receipts (bounded multi-revision history per turn).
                                let mut updated_generations: BTreeMap<(String, String), String> =
                                    BTreeMap::new();
                                for (proj_id, tid, generation, cid, turn_id, backfill) in
                                    pending_threads
                                {
                                    if non_interactive_set.contains(tid.as_str()) {
                                        continue;
                                    }
                                    if let Some(CodexTurnReadReceipt::Read {
                                        last_published_turn_hash,
                                        revision,
                                    }) = resp.receipts_by_thread.get(&tid)
                                    {
                                        let turn_matches = if backfill {
                                            codex_unread_completion_id(
                                                &tid,
                                                last_published_turn_hash,
                                            ) == cid
                                        } else {
                                            turn_id
                                                .as_deref()
                                                .is_some_and(|t| t == last_published_turn_hash)
                                        };
                                        let key = format!(
                                            "{}\0{tid}\0{last_published_turn_hash}",
                                            binding.identity_key
                                        );
                                        if turn_matches
                                            && !self.has_consumed_revision(&key, revision)
                                        {
                                            let ack = InternalEvent::ReadReceiptViewed(
                                                InternalReadReceiptEvent {
                                                    via: EventVia::Watcher,
                                                    agent: "codex-desktop".to_owned(),
                                                    platform: EventPlatform::Macos,
                                                    project_id: proj_id.clone(),
                                                    task_id: tid.clone(),
                                                    expected_generation: generation,
                                                    completion_id: Some(cid),
                                                    surface: ReadReceiptSurface::Desktop,
                                                    tty: None,
                                                },
                                            );
                                            // Consume revision ONLY when business decision is ok!
                                            if let Ok(out) = engine.process_collector_event(
                                                auth_epoch,
                                                &source,
                                                meta.run,
                                                ack,
                                            ) && out.decision.ok
                                            {
                                                self.record_consumed_revision(
                                                    key,
                                                    revision.clone(),
                                                );
                                                if let Some(new_gen) = out
                                                    .snapshot
                                                    .projects
                                                    .iter()
                                                    .flat_map(|p| p.tasks.iter())
                                                    .find(|t| {
                                                        t.project_id == proj_id
                                                            && t.task_id == tid
                                                            && t.agent == "codex-desktop"
                                                    })
                                                    .map(|t| t.generation.clone())
                                                {
                                                    updated_generations.insert(
                                                        (proj_id.clone(), tid.clone()),
                                                        new_gen,
                                                    );
                                                }
                                            }
                                        }
                                    }
                                }

                                // ALWAYS perform one fresh atomic disk
                                // consent check right before committing titles, distinguishing
                                // session revocation (retire DB sessions + clear titles + reset
                                // enhancer state) from title-only revocation (clear titles only).
                                self.commit_titles_or_revoke_tail(
                                    engine,
                                    auth_epoch,
                                    &source,
                                    meta.run,
                                    resp.presentations.as_ref(),
                                    title_threads,
                                    &updated_generations,
                                );
                            }
                            GuardedResult::Ready { post_config, .. } => {
                                enhancer_failed = true;
                                if !post_config.codex_conversation_metadata_access_enabled {
                                    let _ = engine.sync_host_disk_consent(
                                        auth_epoch,
                                        BuiltinHostLane::Codex,
                                        false,
                                        true,
                                    );
                                }
                            }
                            GuardedResult::Revoked => {}
                            GuardedResult::Failed {
                                error,
                                post_config,
                                ..
                            } => {
                                enhancer_failed = true;
                                let post_session_ok = post_config
                                    .as_ref()
                                    .is_some_and(|c| c.codex_session_access_enabled);
                                let post_titles_ok = post_session_ok
                                    && post_config
                                        .as_ref()
                                        .is_some_and(|c| c.codex_conversation_metadata_access_enabled);
                                if !post_session_ok || !post_titles_ok {
                                    let sync_ok = engine
                                        .sync_host_disk_consent(
                                            auth_epoch,
                                            BuiltinHostLane::Codex,
                                            post_titles_ok,
                                            post_session_ok,
                                        )
                                        .is_ok();
                                    if !post_session_ok && sync_ok {
                                        self.reset_enhancer_state();
                                    }
                                }
                                if is_worker_stop_unconfirmed(&error) {
                                    worker_stop_unconfirmed = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(CodexPollOutcome {
            tool_present: !live_task_ids.is_empty(),
            coverage,
            enhancer_failed,
            worker_stop_unconfirmed,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn commit_titles_or_revoke_tail(
        &mut self,
        engine: &EngineHandle,
        auth_epoch: u64,
        source: &MonitorSource,
        run: u64,
        presentations: Option<
            &BTreeMap<String, Option<coding_lights_os_lite::reader_protocol::CodexPresentationRow>>,
        >,
        title_threads: Vec<(String, String, String)>,
        updated_generations: &BTreeMap<(String, String), String>,
    ) {
        let latest_cfg = crate::hosts::read_runtime_config(&self.paths.runtime_config_path);
        let latest_session_allowed = latest_cfg
            .as_ref()
            .is_some_and(|c| c.codex_session_access_enabled);
        let latest_titles_allowed = latest_session_allowed
            && latest_cfg
                .as_ref()
                .is_some_and(|c| c.codex_conversation_metadata_access_enabled);
        if !latest_session_allowed {
            if engine
                .sync_host_disk_consent(auth_epoch, BuiltinHostLane::Codex, false, false)
                .is_ok()
            {
                self.reset_enhancer_state();
            }
            return;
        }
        if !latest_titles_allowed {
            let _ = engine.sync_host_disk_consent(auth_epoch, BuiltinHostLane::Codex, false, true);
            return;
        }
        let _ = engine.sync_host_disk_consent(auth_epoch, BuiltinHostLane::Codex, true, true);
        if let Some(presentations) = presentations {
            for (proj_id, tid, generation) in title_threads {
                let Some(pres_opt) = presentations.get(&tid) else {
                    continue;
                };
                let current_gen = updated_generations
                    .get(&(proj_id.clone(), tid.clone()))
                    .unwrap_or(&generation)
                    .clone();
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
                    agent: "codex-desktop".to_owned(),
                    platform: EventPlatform::Macos,
                    project_id: proj_id,
                    task_id: tid,
                    expected_generation: current_gen,
                    host_session_id: None,
                    timestamp: None,
                    conversation,
                });
                let _ = engine.process_collector_event(auth_epoch, source, run, ev);
            }
        }
    }
}

async fn futures_or_skip_codex<T, E, F>(fut: Option<F>) -> Result<Option<T>, E>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    match fut {
        Some(f) => f.await.map(Some),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use coding_lights_engine::{AuthorizationSnapshot, Engine};
    use std::sync::Arc;

    #[test]
    fn tail_session_revocation_retires_db_sessions_clears_titles_and_resets_enhancer_state() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("cl-codex-tail-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rt_path = dir.join("runtime.json");
        std::fs::write(
            &rt_path,
            br#"{"schemaVersion":1,"codex":{"sessionAccessEnabled":false,"conversationMetadataAccessEnabled":true}}"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            std::fs::set_permissions(&rt_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        let t0 = 1_780_630_000_000i64;
        let engine = EngineHandle::from_engine(Engine::new(t0), Arc::new(move || t0));
        let plan = engine.commit_authorization(AuthorizationSnapshot {
            enabled_lanes: BTreeSet::from([BuiltinHostLane::Codex]),
            ..Default::default()
        });
        let source = MonitorSource::HostPoll {
            lane: BuiltinHostLane::Codex,
        };
        let db_tid = "66666666-6666-4666-8666-666666666001";
        let hook_tid = "66666666-6666-4666-8666-666666666002";
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &source,
                    1,
                    InternalEvent::TurnReplyBackfill(InternalTurnReplyBackfillEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-tail-db".to_owned(),
                        task_id: db_tid.to_owned(),
                        completion_id: "8".repeat(64),
                        expected_generation: None,
                        timestamp: format_iso_ms(t0),
                        workspace: InternalWorkspace::named("Tail DB", "/tmp/tail-db"),
                        surface: Some(ClientSurface::Desktop),
                    }),
                )
                .unwrap()
                .decision
                .ok
        );
        assert!(
            engine
                .process_authorized_event(
                    plan.authorization_epoch,
                    &serde_json::json!({
                        "agent": "codex-desktop",
                        "via": "hook",
                        "platform": "macos",
                        "project_id": "proj-tail-hook",
                        "task_id": hook_tid,
                        "kind": "turn",
                        "op": "begin",
                        "workspace": { "project_name": "Tail Hook", "cwd": "/tmp/tail-hook" },
                        "session": { "surface": "desktop" },
                        "timestamp": format_iso_ms(t0)
                    }),
                )
                .unwrap()
                .decision
                .ok
        );
        let hook_gen = engine
            .snapshot()
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == hook_tid)
            .unwrap()
            .generation
            .clone();
        assert!(
            engine
                .process_collector_event(
                    plan.authorization_epoch,
                    &source,
                    1,
                    InternalEvent::Presentation(InternalPresentationEvent {
                        agent: "codex-desktop".to_owned(),
                        platform: EventPlatform::Macos,
                        project_id: "proj-tail-hook".to_owned(),
                        task_id: hook_tid.to_owned(),
                        expected_generation: hook_gen.clone(),
                        host_session_id: None,
                        timestamp: None,
                        conversation: Some(
                            coding_lights_core::types::ConversationPresentation {
                                id: hook_tid.to_owned(),
                                title: Some("Cached Title".to_owned()),
                                parent_id: None,
                                parent_title: None,
                                relation: None,
                            },
                        ),
                    }),
                )
                .unwrap()
                .decision
                .ok
        );

        let mut collector = CodexCollector::new(
            CollectorPaths::new(&dir, &dir).with_runtime_config_path(rt_path),
        );
        collector.cold_boot_initialized = true;
        collector.cold_boot_account_key = Some("acct-tail".to_owned());

        let rev_before = engine.snapshot().version().revocation_epoch;
        let mut pres_map = BTreeMap::new();
        pres_map.insert(
            hook_tid.to_owned(),
            Some(coding_lights_os_lite::reader_protocol::CodexPresentationRow {
                id: hook_tid.to_owned(),
                title: Some("Should Not Commit".to_owned()),
                parent_id: None,
                parent_title: None,
                relation: None,
            }),
        );
        collector.commit_titles_or_revoke_tail(
            &engine,
            plan.authorization_epoch,
            &source,
            1,
            Some(&pres_map),
            vec![("proj-tail-hook".to_owned(), hook_tid.to_owned(), hook_gen)],
            &BTreeMap::new(),
        );

        let snap = engine.snapshot();
        assert_eq!(snap.version().revocation_epoch, rev_before + 1);
        assert!(
            !snap
                .projects
                .iter()
                .flat_map(|p| p.tasks.iter())
                .any(|t| t.task_id == db_tid),
            "tail session revocation MUST retire Codex DB session"
        );
        let hook_task = snap
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| t.task_id == hook_tid)
            .expect("genuine Hook session must survive");
        assert!(
            hook_task.conversation.is_none(),
            "tail session revocation MUST clear cached Codex titles"
        );
        assert!(
            !collector.cold_boot_initialized && collector.cold_boot_account_key.is_none(),
            "tail session revocation MUST reset Codex enhancer state"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
