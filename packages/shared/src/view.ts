import type { NativeJumpResult, Project, ResolvedJumpTarget, Task } from "./types.js";
import { isCompletionStatus } from "./status.js";
import { matchForeground, type ForegroundEvidence } from "./adapters/foreground.js";

export { exactVisibleTerminalCompletion, hasCompetingTerminalTask, hasCompletionWithTerminal, foregroundTargets,
  hasForegroundCandidate, type ForegroundEvidence, type VisibleCompletion } from "./adapters/foreground.js";

export function currentVisibleReply(before: readonly Project[], after: readonly Project[], evidence: ForegroundEvidence) {
  const observed = matchForeground(before, evidence);
  const latest = matchForeground(after, evidence);
  if (!observed || !latest || observed.project.project_id !== latest.project.project_id
    || !sameReply(observed.task, latest.task) || observed.task.generation !== latest.task.generation) return null;
  return latest;
}

function sameReply(a: Task, b: Task) {
  return a.agent === b.agent && a.project_id === b.project_id && a.task_id === b.task_id
    && a.completion_id === b.completion_id && isCompletionStatus(a.current_status) && isCompletionStatus(b.current_status)
    && /^[0-9a-f]{32}$/u.test(a.generation ?? "") && /^[0-9a-f]{32}$/u.test(b.generation ?? "");
}

export function completionJumpCanAcknowledgeTask(
  clicked: Task, current: Task, plan: ResolvedJumpTarget, result: NativeJumpResult,
): boolean {
  if (plan.planned_precision !== "exact_session" || result.actual_precision !== "exact_session"
    || (plan.kind !== "terminal_tty" && plan.kind !== "ax_focus")
    || result.action === "requested_deep_link"
    || !sameReply(clicked, current) || clicked.current_status !== current.current_status
    || !current.opaque_jump_handle
    || plan.handle !== current.opaque_jump_handle || result.handle !== plan.handle) return false;
  if (clicked.opaque_jump_handle === current.opaque_jump_handle) {
    if (clicked.generation !== current.generation) return false;
  } else if (!clicked.completion_id) return false;
  if (plan.kind === "ax_focus") {
    return Boolean(plan.detail) && result.detail === plan.detail
      && (plan.detail === current.task_id
        || plan.detail === current.conversation?.id
        || current.task_id === `grok-build-hook-${plan.detail}`);
  }
  return !plan.workspace_fallback && (
    result.detail === plan.detail && plan.detail === current.terminal_tty?.replace(/^\/dev\//u, "")
  );
}

export function selectRefreshedJumpTask(original: Task, projects: readonly Project[]) {
  if (!original.task_id || original.task_id === "unknown" || original.row_kind !== "session") return null;
  const matches = projects.flatMap(project => project.tasks
    .filter(task => task.project_id === original.project_id && task.agent === original.agent && task.task_id === original.task_id && task.row_kind === "session"
      && task.client_surface === original.client_surface && task.terminal_tty === original.terminal_tty
      && task.opaque_jump_handle !== original.opaque_jump_handle)
    .map(task => ({project, task})));
  return matches.length === 1 ? matches[0] : null;
}
