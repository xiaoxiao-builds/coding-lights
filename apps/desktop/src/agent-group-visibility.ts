import { t } from "./language.ts";
import type { DesktopTask, PlatformQuota, ToolGroupState } from "./generated/protocol.ts";
import { primaryQuotaWindows } from "./platform-quota.ts";
import { mutedQuotaAgents } from "./signals.ts";
import { isCompletionStatus, isRunningStatus } from "./status.ts";
import { findToolDescriptor, listToolDescriptors } from "./tool-descriptor.ts";

export interface AgentPresenceTask {
  row_kind?: DesktopTask["row_kind"];
  group_label?: string;
  agent?: string;
  project_id?: string;
  source?: string;
  task_id?: string;
  platform?: string;
  current_status?: string;
  current_color?: string;
  cwd?: string;
  terminal_tty?: string;
  client_surface?: "terminal" | "desktop" | "unknown";
  delegated_agents?: readonly string[];
}

export function formatDelegatedAgentsSuffix(
  delegatedAgents?: readonly string[], tools = listToolDescriptors(), models?: DesktopTask["delegated_models"],
): string {
  const labels = new Set<string>();
  for (const agent of delegatedAgents ?? []) {
    const tool = findToolDescriptor(agent, tools);
    if (!tool) continue;
    const active = models?.filter(item => item.agent === agent);
    if (active?.length) for (const item of active) labels.add(item.model);
    else labels.add(tool.delegation_label);
  }
  return labels.size ? t(" · 调 ", " · via ") + [...labels].join(" / ") : "";
}

export function isProjectPresenceOnly(project: {
  current_status?: string;
  current_color?: string;
  tasks: readonly AgentPresenceTask[];
}): boolean {
  return (project.current_status === undefined || project.current_status === "idle" || project.current_status === "presence")
    && (project.current_color === undefined || project.current_color === "green")
    && project.tasks.length > 0
    && project.tasks.every(task => task.row_kind === "project_presence");
}

export function providerDisplayLabel(tasks: readonly AgentPresenceTask[], defaultLabel: string): string {
  const label = tasks[0]?.group_label;
  return label && tasks.every(task => task.group_label === label) ? label : defaultLabel;
}

export interface AgentTaskProjection<T> {
  tasksByAgent: Map<string, T[]>;
  presentAgents: Set<string>;
}

export function partitionAgentPresenceTasks<T extends AgentPresenceTask>(
  tasks: readonly T[],
  canonicalizeAgent: (agent: string) => string,
): AgentTaskProjection<T> {
  const tasksByAgent = new Map<string, T[]>();
  const presentAgents = new Set<string>();
  for (const task of tasks) {
    const agent = canonicalizeAgent(task.agent || "unknown");
    if (task.row_kind === "host_presence") {
      presentAgents.add(agent);
      continue;
    }
    tasksByAgent.set(agent, [...(tasksByAgent.get(agent) ?? []), task]);
  }
  return { tasksByAgent, presentAgents };
}

export interface AgentDisplayTask extends AgentPresenceTask {
  updated_at?: string;
}

export interface AgentDisplayTaskGroup<T> {
  groupedTasks: T[];
  terminalTasks: Array<{ task: T; displayNumber: number | null }>;
}

export interface AgentDisplayProjection<T> {
  groups: Map<string, AgentDisplayTaskGroup<T>>;
  presentAgents: Set<string>;
}

export function projectAgentDisplayTasks<T extends AgentDisplayTask>(
  tasks: readonly T[],
  canonicalizeAgent: (agent: string) => string,
): AgentDisplayProjection<T> {
  const partitioned = partitionAgentPresenceTasks(tasks, canonicalizeAgent);
  const groups = new Map<string, AgentDisplayTaskGroup<T>>();
  for (const [agent, agentTasks] of partitioned.tasksByAgent) {
    const terminalTasks = agentTasks.filter(isTerminalSessionTask);
    const displayNumberByTaskId = new Map(
      sortTasksForDisplayNumber(terminalTasks).map((task, index) => [
        task.task_id,
        index + 1,
      ]),
    );
    groups.set(agent, {
      groupedTasks: agentTasks.filter((task) => !isTerminalSessionTask(task)),
      terminalTasks: terminalTasks.map((task) => ({
        task,
        displayNumber: terminalTasks.length > 1
          ? displayNumberByTaskId.get(task.task_id) ?? 1
          : null,
      })),
    });
  }
  return { groups, presentAgents: partitioned.presentAgents };
}

export function isTerminalSessionTask(task: AgentPresenceTask): boolean {
  return Boolean(task.terminal_tty?.trim());
}

export function projectConversationTasks<T extends AgentPresenceTask>(tasks: readonly T[]): T[] {
  return tasks.filter(task => task.row_kind === "session" && !!task.task_id && task.task_id !== "unknown"
    && !isTerminalSessionTask(task) && task.client_surface !== "unknown" && task.client_surface !== "terminal");
}

export function isActiveProjectTask(task: AgentPresenceTask): boolean {
  return task.row_kind === "session"
    && (isRunningStatus(task.current_status) || task.current_color === "yellow" || task.current_color === "red");
}

export function desktopThreadKind(tasks: readonly AgentPresenceTask[], tools = listToolDescriptors()) {
  const agent = tasks[0]?.agent;
  if (!agent || !tasks.every(task => task.agent === agent)) return null;
  return findToolDescriptor(agent, tools)?.thread_kind ?? null;
}

/** A collapsed project click names one completion only when it is unambiguous. */
export function projectClickCompletionTask<T extends AgentPresenceTask>(
  project: { current_status?: string; tasks: readonly T[] },
): T | undefined {
  if (!isCompletionStatus(project.current_status || "")) return undefined;
  const activeTasks = project.tasks.filter(isActiveProjectTask);
  const [task] = activeTasks;
  return activeTasks.length === 1 && isCompletionStatus(task.current_status || "") ? task : undefined;
}

export function sortTasksForDisplayNumber<T extends AgentDisplayTask>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => {
    const keyDiff = taskDisplaySortKey(a).localeCompare(taskDisplaySortKey(b), undefined, {
      numeric: true,
      sensitivity: "base",
    });
    if (keyDiff !== 0) return keyDiff;
    return taskUpdatedAtMs(a) - taskUpdatedAtMs(b);
  });
}

function taskDisplaySortKey(task: AgentDisplayTask): string {
  return task.terminal_tty?.trim() || task.task_id?.trim() || task.updated_at || "";
}

export function taskUpdatedAtMs(task: AgentDisplayTask): number {
  if (!task.updated_at) return 0;
  const normalized = task.updated_at.includes("T")
    ? task.updated_at
    : `${task.updated_at.replace(" ", "T")}Z`;
  const value = Date.parse(normalized);
  return Number.isNaN(value) ? 0 : value;
}

export function isProviderPresenceOnlyProject<T>(
  project: { tasks: readonly T[] },
  isPresenceTask: (task: T) => boolean,
): boolean {
  return project.tasks.length > 0 && project.tasks.every(isPresenceTask);
}

export function visibleAgentIds<T>(
  groups: ReadonlyMap<string, readonly T[]>,
  presentAgents: ReadonlySet<string> = new Set(),
): string[] {
  return [...new Set([...groups.keys(), ...presentAgents])]
    .filter((agent) => (
      agent.trim().length > 0
      && ((groups.get(agent)?.length || 0) > 0 || presentAgents.has(agent))
    ));
}

export interface CompactAgentGroup {
  agent: string;
  label: string;
  projects: readonly CompactAgentProject[];
}

export interface CompactAgentProject {
  project_id?: string;
  display_id?: string;
  is_standalone?: boolean;
  current_color?: string;
}

interface CompactProviderSummary {
  label: string;
  projectIds: Set<string>;
  anonymousProjectCount: number;
}

function isAttentionProject(project: CompactAgentProject): boolean {
  return project.current_color === "yellow" || project.current_color === "red";
}

export function compactAgentSummary(groups: readonly CompactAgentGroup[], tools = listToolDescriptors()): string {
  return compactProviderSummaries(groups, tools).map(group => `${group.label} ${compactProviderProjectCount(group)}`).join(" · ");
}

export function compactAttentionProjectCount(groups: readonly CompactAgentGroup[], tools = listToolDescriptors()): number {
  return compactProviderSummaries(groups, tools).reduce((total, group) => total + compactProviderProjectCount(group), 0);
}

// The 138px rail uses 9px monospace text. Reserve the dot, padding, gaps and optional total.
export function fitRailItems(items: string[], total: number): string {
  const columns = total ? 18 - String(total).length : 21;
  const width = (label: string) => [...label].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 2 : 1), 0);
  for (let count = items.length; count > 0; count--) {
    const visible = items.slice(0, count);
    if (count < items.length) visible.push(`+${items.length - count}`);
    for (const separator of [" · ", "·"]) {
      const text = visible.join(separator);
      if (width(text) <= columns) return text;
    }
  }
  return `+${items.length}`;
}

export function compactRailLabel(
  groups: readonly CompactAgentGroup[],
  quotas: readonly PlatformQuota[],
  fallback: string,
  serviceHealthy: boolean,
  toolStates: readonly ToolGroupState[] = [],
  tools = listToolDescriptors(),
): string {
  if (!serviceHealthy) return fallback;
  const attention = compactProviderSummaries(groups, tools);
  if (attention.length) {
    const counts = attention.map(compactProviderProjectCount);
    return fitRailItems(attention.map((group, i) => `${group.label} ${counts[i]}`), counts.reduce((a, b) => a + b, 0));
  }
  const mutedAgents = mutedQuotaAgents(toolStates);
  const recovered = toolStates.filter((entry) => entry.quota_phase === "quota_recovered" && !entry.dismissed);
  const alerts = quotas.filter((q) => (
    (q.status === "quota_blocked" && !mutedAgents.has(q.platform))
    || (q.status === "quota_limited" && !mutedAgents.has(q.platform))
  ));
  if (!alerts.length && recovered.length) {
    return fitRailItems(
      recovered.map((entry) => t(`${findToolDescriptor(entry.agent, tools)?.rail_label ?? entry.agent} 可用`, `${findToolDescriptor(entry.agent, tools)?.rail_label ?? entry.agent} OK`)),
      0,
    );
  }
  const activeProviders = new Set(
    groups
      .filter((group) => group.projects.length > 0)
      .map((group) => findToolDescriptor(group.agent, tools)?.id ?? group.agent),
  );
  const items = (alerts.length
    ? alerts
    : quotas.filter((q) => (
      q.status === "normal"
      && !mutedAgents.has(q.platform)
      && activeProviders.has(q.platform)
    ))).flatMap(q => {
    const values = primaryQuotaWindows(q.windows).map(w => w.remaining_percent).filter(n => Number.isFinite(n) && n >= 0 && n <= 100);
    const minimum = Math.min(...values);
    let remaining = "";
    if (q.status === "quota_blocked" && minimum > 0) remaining = t("用尽", "Out");
    else if (q.status === "quota_limited" && minimum > 10) remaining = t("受限", "Low");
    else if (values.length) {
      remaining = minimum > 0 && minimum < 1 ? "<1%"
        : minimum > 10 && minimum < 10.5 ? ">10%" : `${Math.round(minimum)}%`;
    }
    return remaining ? [`${findToolDescriptor(q.platform, tools)?.rail_label ?? q.platform} ${remaining}`] : [];
  });
  return items.length ? fitRailItems(items, 0) : fallback;
}

function compactProviderSummaries(groups: readonly CompactAgentGroup[], tools = listToolDescriptors()): CompactProviderSummary[] {
  const summaryByProvider = new Map<string, CompactProviderSummary>();
  groups.forEach((group) => {
    const projects = group.projects.filter(isAttentionProject);
    if (projects.length === 0) return;
    const descriptor = findToolDescriptor(group.agent, tools);
    const key = descriptor?.id ?? group.agent;
    const existing = summaryByProvider.get(key);
    const projectIds = existing?.projectIds ?? new Set<string>();
    let anonymousProjectCount = existing?.anonymousProjectCount ?? 0;
    for (const project of projects) {
      const projectId = project.is_standalone
        ? project.display_id?.trim()
        : project.project_id?.trim();
      if (projectId) projectIds.add(projectId);
      else anonymousProjectCount += 1;
    }
    summaryByProvider.set(key, {
      label: descriptor?.rail_label ?? group.label,
      projectIds,
      anonymousProjectCount,
    });
  });
  return [...summaryByProvider.values()];
}

function compactProviderProjectCount(group: CompactProviderSummary): number {
  return group.projectIds.size + group.anonymousProjectCount;
}

export function compactBadgeCount(
  statusCount: number | undefined,
  statusColor: string,
): number | undefined {
  if (statusColor === "green" || statusCount === undefined || statusCount <= 0) return undefined;
  return statusCount;
}
