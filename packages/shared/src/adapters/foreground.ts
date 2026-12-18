import type { Project, Task } from "../types.js";
import { isCompetingTerminalTask, isCompletionStatus } from "../status.js";
import { resolveToolDescriptor } from "../tool-descriptor.js";

const GENERATION_PATTERN = /^[0-9a-f]{32}$/u;

export interface VisibleCompletion {
  project: Project;
  task: Task;
}

export function exactVisibleTerminalCompletion(
  projects: readonly Project[],
  visibleTerminalTty: unknown,
): VisibleCompletion | null {
  const tty = normalizeTty(visibleTerminalTty);
  if (tty === null) return null;

  const candidates = terminalCompletions(projects).filter(candidate => candidate.tty === tty);
  if (candidates.length !== 1) return null;
  const { project, task } = candidates[0];
  if (hasCompetingTerminalTask(projects, task)) return null;
  return { project, task };
}

export function hasCompetingTerminalTask(projects: readonly Project[], selected: Task): boolean {
  return projects.some(project => project.tasks.some(task =>
    isDirectMacosTerminal(task) && isCompetingTerminalTask(selected, task)
  ));
}

export function hasCompletionWithTerminal(projects: readonly Project[]): boolean {
  return uniqueBy(terminalCompletions(projects), row => row.tty)
    .some(({task}) => !hasCompetingTerminalTask(projects, task));
}

function uniqueBy<T>(rows: T[], key: (row: T) => string): T[] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return rows.filter(row => counts.get(key(row)) === 1);
}

function isDirectMacosTerminal(task: Task): boolean {
  return task.platform === "macos" && task.client_surface !== "desktop";
}

function terminalCompletions(projects: readonly Project[]): (VisibleCompletion & { tty: string })[] {
  const tasks = projects.flatMap((project) => project.tasks.map((task) => ({ project, task })));
  const liveProjectTtys = new Set(tasks.flatMap(({ project, task }) => {
    const tty = normalizeTty(task.terminal_tty);
    return resolveToolDescriptor(task.agent)?.id === "claude-code"
      && task.source === "claude_code_watcher"
      && isDirectMacosTerminal(task)
      && task.current_status.toLowerCase() !== "inactive"
      && tty !== null
      ? [`${project.project_id}\0${tty}`]
      : [];
  }));
  return tasks.flatMap(({ project, task }) => {
    const tty = normalizeTty(task.terminal_tty);
    const agent = resolveToolDescriptor(task.agent)?.id;
    // A connector must explicitly bind the result to a terminal. A project or name alone proves nothing.
    const connector = task.source === "tool_lifecycle";
    if (connector && (task.row_kind !== "session" || task.client_surface !== "terminal"
      || !/^[0-9a-f]{64}$/u.test(task.completion_id ?? "") || task.project_id !== project.project_id)) return [];
    if (tty === null || !isDirectMacosTerminal(task) || (!agent && !connector)
      || !isCompletionStatus(task.current_status)
      || !GENERATION_PATTERN.test(task.generation ?? "")) return [];
    if (agent === "claude-code" && (task.source === "claude_code_watcher"
      || !task.source?.startsWith("claude_code_") || !liveProjectTtys.has(`${project.project_id}\0${tty}`))) return [];
    return [{ project, task, tty }];
  });
}

function normalizeTty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/^\/dev\//u, "");
  return /^[A-Za-z0-9][A-Za-z0-9_/-]{0,63}$/u.test(normalized) ? normalized : null;
}

const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

// Desktop adapters supply only an exact local ID and any additional proof
// needed for a read. Never pass a title or a project path to the observer.
const desktop = {
  chat_tab: {
    agent: "grok-build",
    identify(task: Task) {
      const id = task.conversation?.id;
      return task.source?.startsWith("grok_build_hook_") && (!task.client_surface || task.client_surface === "desktop")
        && task.task_id === `grok-build-hook-${id}` ? id : undefined;
    },
    accepts: () => true,
  },
  thread_route: {
    agent: "codex-desktop",
    identify(task: Task) {
      return (task.client_surface === "desktop" || (task.source === "codex_desktop_unread" && !task.client_surface))
        && /^[0-9a-f]{64}$/u.test(task.completion_id ?? "") && Number.isFinite(Date.parse(task.updated_at ?? ""))
        ? task.task_id : undefined;
    },
    accepts(task: Task, timestamp?: string) {
      // Bridge one missed five-second poll, never a reply received after the selection.
      const seen = Date.parse(timestamp ?? "");
      const age = Date.now() - seen;
      return Number.isFinite(seen) && new Date(seen).toISOString() === timestamp
        && age >= 0 && age <= 12_000 && seen >= Date.parse(task.updated_at!);
    },
  },
};

type DesktopKind = keyof typeof desktop;
export type ForegroundEvidence = { kind: "terminal"; tty: unknown }
  | { kind: DesktopKind; id: string; observed_at?: string };

function desktopCandidates(projects: readonly Project[], kind: DesktopKind) {
  const adapter = desktop[kind];
  const rows = projects.flatMap(project => project.tasks.flatMap(task => {
    if (task.agent !== adapter.agent || task.platform !== "macos" || task.terminal_tty
      || task.row_kind !== "session" || task.project_id !== project.project_id
      || !isCompletionStatus(task.current_status) || !GENERATION_PATTERN.test(task.generation ?? "")) return [];
    const id = adapter.identify(task);
    return id && sessionId.test(id) ? [{ project, task, id }] : [];
  }));
  return uniqueBy(rows, row => row.id);
}

export function foregroundTargets(projects: readonly Project[]) {
  const targets: Partial<Record<DesktopKind, string[]>> = {};
  for (const kind of Object.keys(desktop) as DesktopKind[]) {
    const candidates = desktopCandidates(projects, kind);
    if (candidates.length) targets[kind] = candidates.map(row => row.id);
  }
  return { terminal: hasCompletionWithTerminal(projects), targets };
}

export function hasForegroundCandidate(projects: readonly Project[]) {
  const { terminal, targets } = foregroundTargets(projects);
  return terminal || Object.keys(targets).length > 0;
}

export function matchForeground(projects: readonly Project[], evidence: ForegroundEvidence): VisibleCompletion | null {
  if (evidence.kind === "terminal") return exactVisibleTerminalCompletion(projects, evidence.tty);
  if (typeof evidence.kind !== "string" || !Object.hasOwn(desktop, evidence.kind)) return null;
  const row = desktopCandidates(projects, evidence.kind).find(row => row.id === evidence.id);
  return row && desktop[evidence.kind].accepts(row.task, evidence.observed_at) ? row : null;
}
