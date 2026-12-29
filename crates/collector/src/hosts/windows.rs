//! Native Windows process collector.
//! - Enumerates `claude.exe`, `codex.exe`, `cursor.exe`, `cursor-agent.exe` via `ProcessEnumerator`.
//! - Honestly marks CWD as `WindowsCwdUnavailable` and NEVER fabricates a project when CWD is absent.
//! - NEVER reads private third-party SQLite snapshots on Windows.
//! - Separates `server_ready` from `monitoring_ready` via `MonitorSource::ExternalCollector { lane: "windows" }`.

use crate::hosts::{process_incomplete_failure, submit_core_sample, SampleMeta};
use coding_lights_core::health::{MonitorSource, SampleCoverage};
use coding_lights_core::internal_event::{
    InternalEvent, InternalPresenceEvent, InternalSessionEndEvent, InternalWorkspace,
};
use coding_lights_core::time_util::format_iso_ms;
use coding_lights_core::types::{EventPlatform, PresenceScope};
use coding_lights_engine::EngineHandle;
use coding_lights_os_lite::identity::{
    is_valid_windows_creation_identity, windows_process_task_id,
};
use coding_lights_os_lite::process::{
    classify_windows_process, CwdObservation, ProcessEnumerator, WINDOWS_PROCESS_SNAPSHOT_LIMIT,
};
use coding_lights_os_lite::workspace::resolve_workspace_identity;
use std::collections::BTreeSet;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsPollOutcome {
    pub coverage: SampleCoverage,
    pub matched_process_count: usize,
    pub fabricated_project_count: usize,
    pub published_presence_count: usize,
    pub cwd_unavailable_count: usize,
}

pub struct WindowsCollector {
    support_dir: Option<std::path::PathBuf>,
}

impl WindowsCollector {
    pub fn new(support_dir: Option<std::path::PathBuf>) -> Self {
        Self { support_dir }
    }

    pub fn poll_once(
        &self,
        engine: &EngineHandle,
        enumerator: &dyn ProcessEnumerator,
        meta: SampleMeta,
    ) -> Result<WindowsPollOutcome, &'static str> {
        let auth_epoch = meta.auth_epoch;
        let started_ms = engine.now_ms();
        let source = MonitorSource::ExternalCollector {
            lane: "windows".to_owned(),
        };
        let snap = enumerator.enumerate_snapshot(started_ms);
        let mut partial = !snap.is_complete();

        let now_ms = engine.now_ms();
        let ts = format_iso_ms(now_ms);
        let projects_before = engine.with_engine(|e| e.store().projects.len());
        let mut matched_count = 0usize;
        let mut published_count = 0usize;
        let mut cwd_unavailable_count = 0usize;
        let mut live_task_ids = BTreeSet::new();
        let mut present_agents = BTreeSet::new();

        for row in &snap.rows {
            if row.is_zombie_or_exiting() {
                continue;
            }
            let Some(kind) = classify_windows_process(&row.executable, Some(&row.executable)) else {
                continue;
            };
            if matched_count >= WINDOWS_PROCESS_SNAPSHOT_LIMIT {
                partial = true;
                break;
            }
            matched_count += 1;
            let agent = kind.canonical_agent();
            present_agents.insert(agent);

            if !is_valid_windows_creation_identity(&row.start_identity) {
                continue;
            }
            let Some(task_id) = windows_process_task_id(agent, row.pid, &row.start_identity) else {
                continue;
            };

            // Honest CWD observation: on Windows without verified CWD, NEVER fabricate a project!
            let cwd_obs = match row.cwd.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(path) => CwdObservation::Resolved {
                    path: path.to_owned(),
                },
                None => enumerator.observe_cwd(row),
            };
            match cwd_obs {
                CwdObservation::WindowsCwdUnavailable | CwdObservation::OptionalMetadataUnavailable => {
                    cwd_unavailable_count += 1;
                    // Still remember the exact task_id so reconciliation knows this host is alive,
                    // without fabricating any fake project row!
                    live_task_ids.insert(task_id);
                }
                CwdObservation::ProcessExited | CwdObservation::PidReused => {}
                CwdObservation::CoreReadFailed => {
                    partial = true;
                }
                CwdObservation::Resolved { path } => {
                    if let Some(ident) = resolve_windows_project_path(&path, self.support_dir.as_deref()) {
                        live_task_ids.insert(task_id.clone());
                        let ev = InternalEvent::Presence(InternalPresenceEvent {
                            agent: agent.to_owned(),
                            platform: EventPlatform::Windows,
                            project_id: ident.project_id,
                            task_id,
                            scope: PresenceScope::Project,
                            timestamp: Some(ts.clone()),
                            workspace: InternalWorkspace::named(
                                ident.project_name,
                                ident.project_path,
                            ),
                            surface: None,
                            tty: None,
                            delegation: None,
                        });
                        if engine
                            .process_collector_event(auth_epoch, &source, meta.run, ev)?
                            .decision
                            .ok
                        {
                            published_count += 1;
                        }
                    }
                }
            }
        }

        // Only retire disappeared Windows tasks when snapshot coverage is COMPLETE!
        if !partial {
            let to_retire = engine.with_engine(|e| {
                e.observe_collector_watcher_lease(auth_epoch, &source, meta.run, "windows", now_ms);
                let mut retire = Vec::new();
                for p in e.store().presence.values() {
                    if p.platform.as_str() != "windows" || p.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if !live_task_ids.contains(&p.task_id) {
                        retire.push((
                            p.agent.clone(),
                            p.project_id.clone(),
                            p.task_id.clone(),
                            p.generation.clone(),
                        ));
                    }
                }
                for s in e.store().sessions.values() {
                    if s.platform.as_str() != "windows" {
                        continue;
                    }
                    if s.observed_at_ms >= snap.collected_at_ms {
                        continue;
                    }
                    if !present_agents.contains(s.agent.as_str()) {
                        retire.push((
                            s.agent.clone(),
                            s.location.project_id.clone(),
                            s.task_id.clone(),
                            s.generation.clone(),
                        ));
                    }
                }
                retire
            });

            for (agent, proj_id, task_id, generation) in to_retire {
                let end_ev = InternalEvent::SessionEnd(InternalSessionEndEvent {
                    agent,
                    platform: EventPlatform::Windows,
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

        let (coverage, failure) = if partial {
            (SampleCoverage::Partial, Some(process_incomplete_failure()))
        } else {
            (SampleCoverage::Complete, None)
        };
        let duration = engine.now_ms().saturating_sub(started_ms);
        submit_core_sample(engine, meta, source, coverage, failure, duration)?;

        // Measure actual fabricated projects from store delta (when published_count == 0,
        // zero new projects may have been added to CoreStore!).
        let projects_after = engine.with_engine(|e| e.store().projects.len());
        let fabricated_project_count = projects_after
            .saturating_sub(projects_before)
            .saturating_sub(published_count);

        Ok(WindowsPollOutcome {
            coverage,
            matched_process_count: matched_count,
            fabricated_project_count,
            published_presence_count: published_count,
            cwd_unavailable_count,
        })
    }
}

fn resolve_windows_project_path(
    raw: &str,
    support_dir: Option<&Path>,
) -> Option<coding_lights_os_lite::workspace::ProjectIdentity> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.replace('/', "\\").to_ascii_lowercase();
    for excluded in [
        "c:\\windows\\",
        "c:\\program files\\",
        "c:\\program files (x86)\\",
        "c:\\programdata\\",
        "c:\\users\\public\\",
    ] {
        if lower.starts_with(excluded) {
            return None;
        }
    }
    // Exclude private user profile system/agent folders.
    for segment in ["\\appdata\\", "\\.codex\\", "\\.claude\\", "\\.cursor\\", "\\.npm\\"] {
        if lower.contains(segment) || lower.ends_with(segment.trim_end_matches('\\')) {
            return None;
        }
    }
    resolve_workspace_identity(trimmed, support_dir)
}
