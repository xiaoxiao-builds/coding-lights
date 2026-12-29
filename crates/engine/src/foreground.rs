//! Jump handle resolution and evidence-gated foreground/desktop read-receipt acknowledgement.

use crate::{Engine, ForegroundCandidate, ForegroundCandidateKind, ResolvedJumpTarget};
use coding_lights_core::hosts::{is_hex_lower, is_uuid_lower};
use coding_lights_core::internal_event::{InternalEvent, InternalReadReceiptEvent};
use coding_lights_core::projections::{live_rows, public_task};
use coding_lights_core::tool_group::ToolGroupLifecycleStore;
use coding_lights_core::types::{
    is_competing_terminal_task, is_completion_status, ClientSurface, EventPlatform, EventVia,
    ReadReceiptSurface, RowKind,
};
use std::collections::{BTreeMap, BTreeSet};

impl Engine {
    pub fn is_jump_target_current(
        &self,
        project_id: &str,
        task_id: &str,
        agent: &str,
        handle: &str,
        now_ms: i64,
    ) -> bool {
        let canonical = ToolGroupLifecycleStore::canonical_agent(&self.registry, agent);
        if !self.store.projects.contains_key(project_id)
            || canonical.as_deref().is_some_and(|c| {
                self.committed_tool_states
                    .iter()
                    .any(|t| t.agent == c && t.dismissed == Some(true))
            })
        {
            return false;
        }
        live_rows(&self.store, now_ms, false, Some(project_id))
            .into_iter()
            .find(|r| r.task_id == task_id && r.agent == agent)
            .is_some_and(|r| public_task(&self.store, &r, &self.jump_secret).opaque_jump_handle == handle)
    }

    /// Resolve a live `opaque_jump_handle` into authoritative Rust-side navigation metadata
    /// (so the frontend never sends raw `cwd`, `tty`, or `host_session_id` over IPC).
    pub fn resolve_jump_handle(&self, handle: &str, now_ms: i64) -> Option<ResolvedJumpTarget> {
        let dismissed: BTreeSet<&str> = self
            .committed_tool_states
            .iter()
            .filter(|t| t.dismissed == Some(true))
            .map(|t| t.agent.as_str())
            .collect();
        for row in live_rows(&self.store, now_ms, false, None) {
            if let Some(c) = ToolGroupLifecycleStore::canonical_agent(&self.registry, row.agent)
                && dismissed.contains(c.as_str())
            {
                continue;
            }
            let task = public_task(&self.store, &row, &self.jump_secret);
            if task.opaque_jump_handle != handle {
                continue;
            }
            let target_label = self
                .registry
                .resolve(row.agent)
                .map(|d| d.display_name)
                .unwrap_or_else(|| row.agent.to_owned());
            if let Some(s) = row.session {
                let project_name = self
                    .store
                    .projects
                    .get(&s.location.project_id)
                    .map(|p| p.project_name.clone())
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| s.location.project_id.clone());
                return Some(ResolvedJumpTarget {
                    engine_epoch: self.engine_epoch.clone(),
                    authorization_epoch: self.authorization_epoch,
                    project_id: s.location.project_id.clone(),
                    project_name,
                    task_id: s.task_id.clone(),
                    agent: s.agent.clone(),
                    target_label,
                    current_status: task.current_status,
                    platform: s.platform,
                    cwd: (!s.location.cwd.is_empty()).then(|| s.location.cwd.clone()),
                    surface: s.owner.surface,
                    tty: s.owner.tty.clone(),
                    reply_origin_surface: task.reply_origin_surface,
                    reply_origin_tty: task.reply_origin_tty,
                    host_session_id: (!s.location.nav_host_revoked)
                        .then(|| s.owner.host_session_id.clone())
                        .flatten(),
                    sidebar_project_id: s.location.sidebar_project_id.clone(),
                    generation: s.generation.clone(),
                    completion_id: task.completion_id,
                });
            }
            if let Some(p) = row.presence {
                let project_name = self
                    .store
                    .projects
                    .get(&p.project_id)
                    .map(|proj| proj.project_name.clone())
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| p.project_id.clone());
                return Some(ResolvedJumpTarget {
                    engine_epoch: self.engine_epoch.clone(),
                    authorization_epoch: self.authorization_epoch,
                    project_id: p.project_id.clone(),
                    project_name,
                    task_id: p.task_id.clone(),
                    agent: p.agent.clone(),
                    target_label,
                    current_status: task.current_status,
                    platform: p.platform,
                    cwd: (!p.cwd.is_empty()).then(|| p.cwd.clone()),
                    surface: p.surface,
                    tty: p.tty.clone(),
                    reply_origin_surface: None,
                    reply_origin_tty: None,
                    host_session_id: None,
                    sidebar_project_id: None,
                    generation: p.generation.clone(),
                    completion_id: None,
                });
            }
        }
        None
    }

    pub fn has_competing_terminal_task(&self, target: &ResolvedJumpTarget) -> bool {
        let Some(target_tty) = proof_terminal_tty(
            target.reply_origin_surface,
            target.reply_origin_tty.as_deref(),
            target.surface,
            target.tty.as_deref(),
        ) else {
            return false;
        };
        has_competing_terminal_in_projects(
            &self.cached_snapshot.projects,
            &target.project_id,
            &target.agent,
            &target.task_id,
            &target_tty,
            target.platform,
        )
    }

    /// Snapshots exact unread foreground candidates *before* native OS observation so stale
    /// observations can NEVER acknowledge a newer reply or dead Claude CLI session.
    pub fn foreground_candidates(&self) -> Vec<ForegroundCandidate> {
        let live_claude_ttys = live_claude_watcher_ttys(&self.cached_snapshot.projects);
        let mut terminal_raw: Vec<(String, ForegroundCandidate)> = Vec::new();
        let mut chat_tabs: BTreeMap<String, ForegroundCandidate> = BTreeMap::new();

        for project in &self.cached_snapshot.projects {
            for task in &project.tasks {
                if task.row_kind != RowKind::Session
                    || !is_completion_status(&task.current_status)
                    || task.platform != EventPlatform::Macos
                    || !is_hex_lower(&task.generation, 32)
                {
                    continue;
                }
                let canonical = self
                    .registry
                    .resolve(&task.agent)
                    .map(|d| d.id)
                    .unwrap_or_else(|| task.agent.trim().to_ascii_lowercase());

                // 1. Terminal completion candidate.
                if let Some(tty) = proof_terminal_tty(
                    task.reply_origin_surface,
                    task.reply_origin_tty.as_deref(),
                    task.client_surface,
                    task.terminal_tty.as_deref(),
                ) {
                    let is_connector = task.source == EventVia::Connector;
                    let migrated = task.reply_origin_surface == Some(ClientSurface::Terminal);
                    let direct_terminal = task.client_surface != Some(ClientSurface::Desktop);
                    let connector_ok = !is_connector
                        || ((task.client_surface == Some(ClientSurface::Terminal) || migrated)
                            && task
                                .completion_id
                                .as_deref()
                                .is_some_and(|cid| is_hex_lower(cid, 64))
                            && task.project_id == project.project_id);
                    let claude_ok = canonical != "claude-code"
                        || (task.source == EventVia::Hook
                            && live_claude_ttys
                                .contains(&(project.project_id.clone(), tty.clone())));
                    if (direct_terminal || migrated) && connector_ok && claude_ok {
                        terminal_raw.push((
                            tty.clone(),
                            ForegroundCandidate {
                                project_id: task.project_id.clone(),
                                task_id: task.task_id.clone(),
                                agent: task.agent.clone(),
                                generation: task.generation.clone(),
                                completion_id: task.completion_id.clone(),
                                kind: ForegroundCandidateKind::Terminal { tty },
                            },
                        ));
                    }
                    continue;
                }

                // 2. Grok Build desktop chat tab completion candidate.
                if canonical == "grok-build"
                    && task.source == EventVia::Hook
                    && task.terminal_tty.is_none()
                    && task.client_surface != Some(ClientSurface::Terminal)
                    && let Some(conv) = task
                        .task_id
                        .strip_prefix("grok-build-hook-")
                        .filter(|id| is_uuid_lower(id))
                {
                    let conv_lower = conv.to_ascii_lowercase();
                    chat_tabs.entry(conv_lower.clone()).or_insert_with(|| ForegroundCandidate {
                        project_id: task.project_id.clone(),
                        task_id: task.task_id.clone(),
                        agent: task.agent.clone(),
                        generation: task.generation.clone(),
                        completion_id: task.completion_id.clone(),
                        kind: ForegroundCandidateKind::ChatTab {
                            conversation_id: conv_lower,
                        },
                    });
                }
            }
        }

        // Only keep terminal candidates with a unique proof TTY and no competing terminal task.
        let mut tty_counts: BTreeMap<&str, usize> = BTreeMap::new();
        for (tty, _) in &terminal_raw {
            *tty_counts.entry(tty.as_str()).or_insert(0) += 1;
        }
        let mut out: Vec<ForegroundCandidate> = terminal_raw
            .iter()
            .filter(|(tty, cand)| {
                tty_counts.get(tty.as_str()).copied().unwrap_or(0) == 1
                    && !has_competing_terminal_in_projects(
                        &self.cached_snapshot.projects,
                        &cand.project_id,
                        &cand.agent,
                        &cand.task_id,
                        tty,
                        EventPlatform::Macos,
                    )
            })
            .map(|(_, cand)| cand.clone())
            .collect();
        out.extend(chat_tabs.into_values());
        out
    }

    /// Commits a desktop-verified read receipt ONLY if the pre-observed candidate STILL matches
    /// the exact `(project_id, task_id, agent, generation, completion_id)` and live corroboration
    /// inside the engine lock (eliminates TOCTOU and dead-Claude-TTY false acks!).
    pub fn acknowledge_foreground_view(
        &mut self,
        candidates: &[ForegroundCandidate],
        evidence_kind: &str,
        value: &str,
        now_ms: i64,
    ) -> bool {
        let normalized = value.strip_prefix("/dev/").unwrap_or(value).trim();
        if normalized.is_empty() {
            return false;
        }
        let matching: Vec<&ForegroundCandidate> = candidates
            .iter()
            .filter(|c| match (&c.kind, evidence_kind) {
                (ForegroundCandidateKind::Terminal { tty }, "terminal") => tty == normalized,
                (ForegroundCandidateKind::ChatTab { conversation_id }, "chat_tab") => {
                    conversation_id.eq_ignore_ascii_case(normalized)
                }
                _ => false,
            })
            .collect();
        if matching.len() != 1 {
            return false;
        }
        let cand = matching[0];

        // Re-verify inside the engine lock that the exact same completion identity is STILL live!
        let current_live = self
            .cached_snapshot
            .projects
            .iter()
            .flat_map(|p| p.tasks.iter())
            .find(|t| {
                t.project_id == cand.project_id
                    && t.task_id == cand.task_id
                    && t.agent == cand.agent
            });
        let Some(live_task) = current_live else {
            return false;
        };
        if live_task.row_kind != RowKind::Session
            || !is_completion_status(&live_task.current_status)
            || live_task.generation != cand.generation
            || live_task.completion_id != cand.completion_id
        {
            return false;
        }

        if evidence_kind == "terminal" {
            let live_proof_tty = proof_terminal_tty(
                live_task.reply_origin_surface,
                live_task.reply_origin_tty.as_deref(),
                live_task.client_surface,
                live_task.terminal_tty.as_deref(),
            );
            if live_proof_tty.as_deref() != Some(normalized) {
                return false;
            }
            let canonical = self
                .registry
                .resolve(&live_task.agent)
                .map(|d| d.id)
                .unwrap_or_else(|| live_task.agent.trim().to_ascii_lowercase());
            if canonical == "claude-code" {
                let live_claude = live_claude_watcher_ttys(&self.cached_snapshot.projects);
                if live_task.source != EventVia::Hook
                    || !live_claude.contains(&(live_task.project_id.clone(), normalized.to_owned()))
                {
                    return false;
                }
            }
            if has_competing_terminal_in_projects(
                &self.cached_snapshot.projects,
                &cand.project_id,
                &cand.agent,
                &cand.task_id,
                normalized,
                EventPlatform::Macos,
            ) {
                return false;
            }
        }

        let surface = if evidence_kind == "terminal" {
            ReadReceiptSurface::Terminal
        } else {
            ReadReceiptSurface::Desktop
        };
        let ev = InternalEvent::ReadReceiptViewed(InternalReadReceiptEvent {
            via: EventVia::Desktop,
            agent: cand.agent.clone(),
            platform: EventPlatform::Macos,
            project_id: cand.project_id.clone(),
            task_id: cand.task_id.clone(),
            expected_generation: cand.generation.clone(),
            completion_id: cand.completion_id.clone(),
            surface,
            tty: (evidence_kind == "terminal").then(|| normalized.to_owned()),
        });
        self.process_internal_event(ev, now_ms).decision.ok
    }

}

fn normalize_proof_tty(value: Option<&str>) -> Option<String> {
    let raw = value?.trim();
    let stripped = raw.strip_prefix("/dev/").unwrap_or(raw);
    if stripped.is_empty() || stripped.len() > 64 {
        return None;
    }
    let mut chars = stripped.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphanumeric() {
        return None;
    }
    if chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '/' | '-')) {
        Some(stripped.to_owned())
    } else {
        None
    }
}

fn proof_terminal_tty(
    reply_origin_surface: Option<ClientSurface>,
    reply_origin_tty: Option<&str>,
    client_surface: Option<ClientSurface>,
    terminal_tty: Option<&str>,
) -> Option<String> {
    if let Some(origin_surface) = reply_origin_surface {
        return if origin_surface == ClientSurface::Terminal {
            normalize_proof_tty(reply_origin_tty)
        } else {
            None
        };
    }
    if client_surface != Some(ClientSurface::Desktop) {
        normalize_proof_tty(terminal_tty)
    } else {
        None
    }
}

fn live_claude_watcher_ttys(
    projects: &[coding_lights_core::types::ProjectSnapshot],
) -> BTreeSet<(String, String)> {
    let mut live = BTreeSet::new();
    for project in projects {
        for task in &project.tasks {
            let is_claude = task.agent.eq_ignore_ascii_case("claude-code")
                || task.agent.eq_ignore_ascii_case("claude")
                || task.agent.eq_ignore_ascii_case("claude-desktop");
            if is_claude
                && task.row_kind != RowKind::Session
                && task.source == EventVia::Watcher
                && task.platform == EventPlatform::Macos
                && task.client_surface != Some(ClientSurface::Desktop)
                && !task.current_status.eq_ignore_ascii_case("inactive")
                && let Some(tty) = normalize_proof_tty(task.terminal_tty.as_deref())
            {
                live.insert((project.project_id.clone(), tty));
            }
        }
    }
    live
}

fn has_competing_terminal_in_projects(
    projects: &[coding_lights_core::types::ProjectSnapshot],
    selected_project_id: &str,
    selected_agent: &str,
    selected_task_id: &str,
    target_tty: &str,
    selected_platform: EventPlatform,
) -> bool {
    for project in projects {
        for task in &project.tasks {
            if task.platform != selected_platform {
                continue;
            }
            if task.task_id == selected_task_id
                && task.project_id == selected_project_id
                && task.agent == selected_agent
            {
                continue;
            }
            let direct_macos_terminal =
                task.platform == EventPlatform::Macos && task.client_surface != Some(ClientSurface::Desktop);
            if direct_macos_terminal
                && is_competing_terminal_task(
                    selected_project_id,
                    selected_agent,
                    selected_task_id,
                    Some(target_tty),
                    selected_platform,
                    &task.project_id,
                    &task.agent,
                    &task.task_id,
                    task.terminal_tty.as_deref(),
                    task.platform,
                    &task.current_status,
                )
            {
                return true;
            }
            let other_origin_tty = if task.reply_origin_surface == Some(ClientSurface::Terminal) {
                normalize_proof_tty(task.reply_origin_tty.as_deref())
            } else {
                None
            };
            if other_origin_tty.as_deref() == Some(target_tty)
                && is_completion_status(&task.current_status)
            {
                return true;
            }
        }
    }
    false
}
