import { t } from "./language.ts";
import type {
  DesktopTask,
  PlatformQuota,
  ProjectSnapshot,
  QuotaPhase,
  SignalColor,
  ToolGroupState,
} from "./generated/protocol.ts";
import { isUnlinkedProjectId } from "./constants.ts";
import {
  agentGroupQuotaState,
  canonicalToolId,
  compareSignals,
  isMutedTask,
  mutedQuotaAgents,
} from "./signals.ts";
import {
  aggregateColors,
  isActionableAttentionStatus as isApprovalStatus,
  isCompletionStatus as isCompletedStatus,
  isRunningStatus,
} from "./status.ts";
import { findToolDescriptor, listToolDescriptors } from "./tool-descriptor.ts";
import { arrangeConversations, conversationTitle } from "./conversation-tree.ts";
import type { ConversationNode } from "./conversation-tree.ts";
import {
  formatDelegatedAgentsSuffix,
  isProjectPresenceOnly,
  projectAgentDisplayTasks,
  projectConversationTasks,
  providerDisplayLabel,
  sortTasksForDisplayNumber,
  taskUpdatedAtMs,
  visibleAgentIds,
} from "./agent-group-visibility.ts";
import {
  isCodingProjectActive,
  isPassiveGreenStatus,
  quotaBadge,
  statusDisplayText,
  statusSummaryText,
} from "./running-status.ts";

export interface AgentProject extends ProjectSnapshot {
  diagnostic_code?: DesktopTask["diagnostic_code"];
  display_id: string;
  display_name: string;
  is_standalone?: boolean;
  tasks: DesktopTask[];
  conversation_roots?: ConversationNode[];
}

export interface AgentGroup {
  agent: string;
  label: string;
  current_color: SignalColor;
  current_status: string;
  last_message?: string;
  diagnostic_code?: DesktopTask["diagnostic_code"];
  quota_message?: string;
  quota?: PlatformQuota;
  quota_phase?: QuotaPhase;
  quota_muted?: boolean;
  projects: AgentProject[];
}

export type ColorSummary = Record<SignalColor, number>;

export interface CollapsedSignalSummary {
  color: SignalColor;
  label: string;
  count?: number;
  title: string;
}

export function isAttentionColor(color: SignalColor): boolean {
  return color === "red" || color === "yellow";
}

export function statusToneClass(color: SignalColor, status: string, presenceOnly = false): string {
  return isPassiveGreenStatus(color, status, presenceOnly)
    ? `status-${color} status-passive`
    : `status-${color}`;
}

export function projectStatusText(project: ProjectSnapshot, conversation?: DesktopTask, tools = listToolDescriptors()): string {
  if (isProjectPresenceOnly(project)) return t("已打开", "Open");
  const base = statusSummaryText(project.current_color, project.current_status);
  return conversation && project.current_color === "green" && isRunningStatus(project.current_status)
    ? base + formatDelegatedAgentsSuffix(conversation.delegated_agents, tools, conversation.delegated_models) : base;
}

export function taskStatusText(task: Pick<DesktopTask, "current_color" | "current_status" | "delegated_agents" | "delegated_models">, tools = listToolDescriptors()): string {
  const base = statusSummaryText(task.current_color, task.current_status);
  if (task.current_color === "green" && isRunningStatus(task.current_status)) {
    return base + formatDelegatedAgentsSuffix(task.delegated_agents, tools, task.delegated_models);
  }
  return base;
}

export function sortProjects<T extends ProjectSnapshot & { display_name?: string; display_id?: string }>(projects: T[]): T[] {
  return [...projects].sort((a, b) => {
    return compareSignals(a, b)
      || (a.display_name || a.project_name).localeCompare(b.display_name || b.project_name)
      || (a.display_id || a.project_id).localeCompare(b.display_id || b.project_id);
  });
}

export function sortTasksByPriority(tasks: DesktopTask[]): DesktopTask[] {
  return [...tasks].sort((a, b) => {
    return compareSignals(a, b) || taskUpdatedAtMs(b) - taskUpdatedAtMs(a);
  });
}

export function summarizeProjectColors(projects: ProjectSnapshot[]): ColorSummary {
  return projects.reduce<ColorSummary>(
    (summary, project) => {
      summary[project.current_color] += 1;
      return summary;
    },
    { red: 0, yellow: 0, green: 0 },
  );
}

export { isCompletedStatus, isApprovalStatus };

export function isConfirmedStatus(status: string): boolean {
  return status.toLowerCase() === "confirmed";
}

export function projectHasCompletedTask(project: ProjectSnapshot): boolean {
  return isCompletedStatus(project.current_status) || project.tasks.some((task) => isCompletedStatus(task.current_status));
}

export function projectHasConfirmedTask(project: ProjectSnapshot): boolean {
  return isConfirmedStatus(project.current_status) || project.tasks.some((task) => isConfirmedStatus(task.current_status));
}

export function projectHasApprovalTask(project: ProjectSnapshot): boolean {
  return isApprovalStatus(project.current_status) || project.tasks.some((task) => isApprovalStatus(task.current_status));
}

export function yellowDetailText(yellowCount: number, approvalCount: number, completedCount: number): string {
  const otherCount = Math.max(0, yellowCount - approvalCount - completedCount);
  const parts = [
    approvalCount > 0 ? t(`${approvalCount} 个等待你回答或授权`, `Input or approval needed · ${approvalCount}`) : "",
    completedCount > 0 ? t(`${completedCount} 个有回复，待查看`, `New replies · ${completedCount}`) : "",
    otherCount > 0 ? t(`${otherCount} 个其他待处理`, `Other · ${otherCount}`) : "",
  ].filter(Boolean);
  return parts.join(t("，", ", "));
}

export function buildCollapsedSignalSummary(
  projects: ProjectSnapshot[],
  colorSummary: ColorSummary,
  daemonConnected: boolean,
  completionNotice: string | null,
  quotas: PlatformQuota[] = [],
  toolStates: readonly ToolGroupState[] = [],
  tools = listToolDescriptors(),
): CollapsedSignalSummary {
  if (!daemonConnected) return { color: "red", label: t("未连接", "Offline"), title: t("监测服务未连接，任务状态暂不可用", "Monitoring is offline. Task status unavailable.") };
  const mutedAgents = mutedQuotaAgents(toolStates);
  const recoveredAgents = toolStates
    .filter((entry) => entry.quota_phase === "quota_recovered" && !entry.dismissed)
    .map((entry) => findToolDescriptor(entry.agent, tools)?.display_name ?? entry.agent);
  const quotaBlocked = quotas.filter(q => q.status === "quota_blocked" && !mutedAgents.has(q.platform)).length;
  const quotaWarning = quotas.filter(q => q.status === "quota_limited" && !mutedAgents.has(q.platform)).length;
  const redCount = colorSummary.red;
  const yellowCount = colorSummary.yellow;
  const approvalCount = projects.filter(projectHasApprovalTask).length;
  const completedCount = projects.filter(projectHasCompletedTask).length;
  if (quotaBlocked > 0) {
    return {
      color: "red",
      label: t("额度受限", "No quota"),
      title: t(`${quotaBlocked} 个工具额度已用尽${redCount > 0 ? `，另有 ${redCount} 个项目异常` : ""}${yellowCount > 0 ? `，${yellowCount} 个项目待处理` : ""}`, `Out of quota · ${quotaBlocked}${redCount > 0 ? `, errors · ${redCount}` : ""}${yellowCount > 0 ? `, pending · ${yellowCount}` : ""}`),
    };
  }
  if (redCount > 0) {
    if (yellowCount > 0) {
      const attentionCount = redCount + yellowCount;
      const yellowDetail = yellowDetailText(yellowCount, approvalCount, completedCount);
      return {
        color: "red",
        label: t("告警", "Alert"),
        count: attentionCount,
        title: t(`${attentionCount} 个项目需要处理，其中 ${redCount} 个异常${yellowDetail ? `，${yellowDetail}` : ""}`, `Needs attention · ${attentionCount} (${redCount} failed)${yellowDetail ? `, ${yellowDetail}` : ""}`),
      };
    }
    return { color: "red", label: t("异常", "Error"), count: redCount, title: t(`${redCount} 个项目有异常，请展开查看原因`, `Projects with errors · ${redCount}. Open for details.`) };
  }
  if (yellowCount > 0) {
    if (approvalCount > 0 && completedCount > 0) {
      return {
        color: "yellow",
        label: t("待办", "To do"),
        count: yellowCount,
        title: t(`${yellowCount} 个项目等待处理，其中 ${approvalCount} 个等待你回答或授权，${completedCount} 个有回复，待查看`, `Pending · ${yellowCount}. Input or approval · ${approvalCount}. New replies · ${completedCount}`),
      };
    }
    if (approvalCount > 0) {
      return { color: "yellow", label: t("待处理", "Action"), count: yellowCount, title: t(`${yellowCount} 个项目等待你回答或授权`, `Awaiting input or approval · ${yellowCount}`) };
    }
    if (completedCount > 0) {
      return {
        color: "yellow",
        label: t("待查看", "Reply"),
        count: yellowCount,
        title: completionNotice ?? t(`${yellowCount} 个项目有回复，等待你查看`, `Projects with new replies · ${yellowCount}`),
      };
    }
    return { color: "yellow", label: t("待办", "To do"), count: yellowCount, title: t(`${yellowCount} 个项目需要处理`, `Projects needing attention · ${yellowCount}`) };
  }
  if (quotaWarning > 0) {
    return { color: "yellow", label: t("额度提醒", "Low quota"), title: t(`${quotaWarning} 个工具接近额度上限`, `Tools running low on quota · ${quotaWarning}`) };
  }
  if (recoveredAgents.length > 0) {
    return {
      color: "green",
      label: t("额度已恢复", "Restored"),
      title: t(`${recoveredAgents.join("、")} 额度已恢复可用`, `Quota restored · ${recoveredAgents.join(", ")}`),
    };
  }
  const runningCount = projects.filter(isCodingProjectActive).length;
  if (runningCount > 0) return { color: "green", label: t("运行中", "Running"), count: runningCount, title: t(`${runningCount} 个项目正在运行`, `Projects running · ${runningCount}`) };
  const confirmedCount = projects.filter(projectHasConfirmedTask).length;
  if (confirmedCount > 0) return { color: "green", label: t("已查看", "Seen"), count: confirmedCount, title: t(`${confirmedCount} 个项目的完成结果已查看`, `Projects reviewed · ${confirmedCount}`) };
  const openedCount = projects.filter(isProjectPresenceOnly).length;
  const idleCount = projects.filter((project) => project.current_color === "green"
    && project.current_status === "idle" && !isProjectPresenceOnly(project)).length;
  const unknownCount = projects.filter((project) => project.current_color === "green"
    && project.current_status !== "idle" && !isProjectPresenceOnly(project)).length;
  if (unknownCount > 0) return {
    color: "green", label: t("状态未确认", "Unknown"), count: unknownCount,
    title: t(`${unknownCount} 个项目状态未确认${idleCount > 0 ? `，${idleCount} 个项目空闲` : ""}${openedCount > 0 ? `，${openedCount} 个项目已打开` : ""}`, `Unknown · ${unknownCount}${idleCount > 0 ? `, idle · ${idleCount}` : ""}${openedCount > 0 ? `, open · ${openedCount}` : ""}`),
  };
  if (idleCount > 0) return {
    color: "green", label: t("空闲", "Idle"), count: idleCount,
    title: t(`${idleCount} 个项目空闲${openedCount > 0 ? `，另有 ${openedCount} 个项目已打开` : ""}`, `Idle · ${idleCount}${openedCount > 0 ? `, open · ${openedCount}` : ""}`),
  };
  if (openedCount > 0) return {
    color: "green", label: t("已打开", "Open"), count: openedCount,
    title: t(`${openedCount} 个项目已打开，尚未收到任务状态`, `Open projects · ${openedCount}. Waiting for task status.`),
  };
  return { color: "green", label: t("暂无项目", "No tasks"), title: t("暂无监控项目", "No projects yet") };
}

export function agentGroupSortRank(group: AgentGroup): number {
  if (group.quota_muted) return 0;
  if (group.current_color === "red") return 4;
  if (group.current_color === "yellow") return 3;
  if (group.quota_phase === "quota_recovered") return 2.5;
  return 1;
}

export function projectDisplayName(project: Pick<ProjectSnapshot, "project_id" | "project_name">): string {
  return isUnlinkedProjectId(project.project_id) ? t("未关联项目", "Unlinked project") : project.project_name;
}

function collectConversationNodeTasks(node: ConversationNode): DesktopTask[] {
  return [...(node.task ? [node.task] : []), ...node.children.flatMap(collectConversationNodeTasks)];
}

function expandStandaloneProjects(projects: AgentProject[]): AgentProject[] {
  const expanded: AgentProject[] = [];
  for (const project of projects) {
    if (!isUnlinkedProjectId(project.project_id) || !project.display_id.endsWith(":desktop")) {
      expanded.push(project);
      continue;
    }
    const conversationTasks = projectConversationTasks(project.tasks);
    if (conversationTasks.length === 0) {
      expanded.push(project);
      continue;
    }
    const conversationTaskSet = new Set(conversationTasks);
    const roots = project.conversation_roots?.filter(node => (
      node.task
        ? conversationTaskSet.has(node.task)
        : collectConversationNodeTasks(node).some(task => conversationTaskSet.has(task))
    ));
    const standaloneIds = new Set<string>();
    if (roots?.length) {
      for (const root of roots) {
        const subtreeTasks = collectConversationNodeTasks(root).filter(task => conversationTaskSet.has(task));
        if (!subtreeTasks.length) continue;
        for (const task of subtreeTasks) standaloneIds.add(task.task_id);
        const primaryTask = sortTasksByPriority(subtreeTasks)[0];
        const title = root.title
          || (root.task ? conversationTitle(root.task) || t("新对话", "New chat") : t("父对话（名称不可用）", "Unnamed parent"));
        expanded.push({
          ...project,
          display_id: `${project.display_id}:standalone:${root.key}`,
          display_name: title,
          is_standalone: true,
          last_message: primaryTask?.last_message ?? project.last_message,
          tasks: subtreeTasks,
          conversation_roots: [root],
        });
      }
    } else {
      for (const task of conversationTasks) {
        standaloneIds.add(task.task_id);
        expanded.push({
          ...project,
          display_id: `${project.display_id}:standalone:${task.task_id}`,
          display_name: conversationTitle(task) || t("新对话", "New chat"),
          is_standalone: true,
          last_message: task.last_message,
          tasks: [task],
          conversation_roots: undefined,
        });
      }
    }
    const remainingTasks = project.tasks.filter(task => !standaloneIds.has(task.task_id));
    if (remainingTasks.length > 0) {
      expanded.push({
        ...project,
        last_message: sortTasksByPriority(remainingTasks)[0]?.last_message ?? project.last_message,
        tasks: remainingTasks,
        conversation_roots: undefined,
      });
    }
  }
  return expanded;
}

export function buildAgentGroups(
  projects: ProjectSnapshot[],
  quotas: PlatformQuota[] = [],
  toolStates: readonly ToolGroupState[] = [],
  tools = listToolDescriptors(),
): AgentGroup[] {
  const groupMap = new Map<string, AgentProject[]>();
  const presentAgents = new Set<string>();
  const stateByAgent = new Map(toolStates.map((entry) => [canonicalToolId(entry.agent), entry]));

  for (const state of toolStates) {
    if (state.quota_phase === "quota_recovered" && !state.dismissed) {
      presentAgents.add(state.agent);
    }
  }

  for (const project of projects) {
    const projectedTasks = projectAgentDisplayTasks(project.tasks, agent => findToolDescriptor(agent, tools)?.id ?? agent);
    projectedTasks.presentAgents.forEach((agent) => presentAgents.add(agent));

    if (projectedTasks.groups.size === 0 && project.tasks.length === 0) {
      projectedTasks.groups.set("unknown", { groupedTasks: [], terminalTasks: [] });
    }

    for (const [agent, projectedAgentTasks] of projectedTasks.groups) {
      if (
        projectedAgentTasks.groupedTasks.length === 0
        && projectedAgentTasks.terminalTasks.length === 0
      ) {
        const agentProject: AgentProject = {
          ...project,
          display_id: `${project.project_id}:${agent}:project`,
          display_name: projectDisplayName(project),
          tasks: [],
        };
        groupMap.set(agent, [...(groupMap.get(agent) ?? []), agentProject]);
        continue;
      }

      const groupedTasks = projectedAgentTasks.groupedTasks;

      if (groupedTasks.length > 0) {
        const prioritizedGroupedTasks = sortTasksByPriority(groupedTasks);
        const task = prioritizedGroupedTasks[0];
        const agentProject: AgentProject = {
          ...project,
          display_id: `${project.project_id}:${agent}:desktop`,
          display_name: projectDisplayName(project),
          current_color: aggregateColors(prioritizedGroupedTasks.map((groupedTask) => groupedTask.current_color)),
          current_status: task?.current_status ?? project.current_status,
          last_message: task?.last_message ?? project.last_message,
          tasks: prioritizedGroupedTasks,
        };
        groupMap.set(agent, [...(groupMap.get(agent) ?? []), agentProject]);
      }

      for (const { task, displayNumber } of projectedAgentTasks.terminalTasks) {
        const agentProject: AgentProject = {
          ...project,
          display_id: `${project.project_id}:${agent}:${task.task_id}`,
          display_name: taskDisplayName(
            projectDisplayName(project),
            displayNumber,
          ),
          current_color: task.current_color,
          current_status: task.current_status,
          last_message: task.last_message ?? project.last_message,
          tasks: [task],
        };
        groupMap.set(agent, [...(groupMap.get(agent) ?? []), agentProject]);
      }
    }
  }

  return visibleAgentIds(groupMap, presentAgents)
    .filter((agent) => !stateByAgent.get(agent)?.dismissed)
    .map((agent) => {
      const toolState = stateByAgent.get(agent);
      const quotaPhase = toolState?.quota_phase;
      const agentProjects = expandStandaloneProjects(arrangeConversations(groupMap.get(agent) ?? [])).map(project => {
        if (project.tasks.length === 0) return project;
        const ordered = sortTasksByPriority(project.tasks);
        const effective = ordered.filter(task => !isMutedTask(task.current_status, quotaPhase === "quota_muted"));
        const nonMutedTask = effective[0] ?? ordered[0];
        return {
          ...project,
          current_color: effective[0]?.current_color ?? "green",
          current_status: nonMutedTask?.current_status ?? project.current_status,
          last_message: nonMutedTask?.last_message ?? project.last_message,
          diagnostic_code: nonMutedTask?.diagnostic_code,
        };
      });
      const sortedProjects = sortProjects(agentProjects);
      const groupColor = sortedProjects.length > 0
        ? aggregateColors(sortedProjects.map((project) => project.current_color))
        : "green";
      const latestProject = sortedProjects[0];
      const snapshot = quotas.find(q => q.platform === agent);
      const quotaStatus = snapshot?.status === "quota_limited" || snapshot?.status === "quota_blocked" ? snapshot.status : undefined;
      const badge = snapshot && quotaBadge(snapshot);
      const quotaMuted = quotaPhase === "quota_muted";
      const groupState = agentGroupQuotaState(
        groupColor,
        latestProject?.current_status ?? "idle",
        quotaStatus,
        quotaMuted,
      );
      const hasRateLimitTask = sortedProjects.some((project) => (
        project.tasks.some((task) => task.current_status.toLowerCase() === "rate_limit_blocked")
      ));
      const groupQuotaMuted = quotaMuted && groupState.color === "green";
      const displayStatus = groupQuotaMuted
        ? (quotaStatus === "quota_blocked" ? "quota_blocked" : hasRateLimitTask ? "rate_limit_blocked" : groupState.status)
        : groupState.status;
      const quotaTakesPriority = groupState.status === quotaStatus || (groupQuotaMuted && quotaStatus === "quota_blocked");
      return {
        agent,
        label: providerDisplayLabel(
          projects.flatMap(project => project.tasks)
            .filter(task => (findToolDescriptor(task.agent, tools)?.id ?? task.agent) === agent),
          findToolDescriptor(agent, tools)?.display_name ?? agent,
        ),
        current_color: groupState.color,
        current_status: displayStatus,
        last_message: quotaTakesPriority ? badge?.title : latestProject?.last_message,
        diagnostic_code: quotaTakesPriority ? undefined : latestProject?.diagnostic_code,
        quota_message: badge?.label,
        quota: badge?.label ? snapshot : undefined,
        ...(quotaPhase ? { quota_phase: quotaPhase } : {}),
        ...(groupQuotaMuted ? { quota_muted: true } : {}),
        projects: sortedProjects,
      };
    })
    .sort((a, b) => {
      const rankDiff = agentGroupSortRank(b) - agentGroupSortRank(a);
      if (rankDiff !== 0) return rankDiff;
      return a.label.localeCompare(b.label);
    });
}

export function selectBackgroundQuotas(quotas: PlatformQuota[], visibleAgentGroups: AgentGroup[]) {
  return quotas.filter(q => !visibleAgentGroups.some(group => group.agent === q.platform)
    && (q.windows.length > 0 || q.status === "quota_limited" || q.status === "quota_blocked"));
}

export function threadDisplayNumbers(tasks: DesktopTask[]): Map<string, number> {
  return new Map(sortTasksForDisplayNumber(tasks).map((task, index) => [task.task_id, index + 1]));
}

export function threadDisplayName(task: DesktopTask, displayNumbers: Map<string, number>, kind: string): string {
  const number = displayNumbers.get(task.task_id) ?? 1;
  return `${kind} ${String(number).padStart(2, "0")}`;
}

export function taskDisplayName(projectName: string, sessionNumber: number | null): string {
  if (sessionNumber === null) return projectName;
  return `${projectName} / ${String(sessionNumber).padStart(2, "0")}`;
}

export function groupShowsOpened(group: AgentGroup): boolean {
  return group.current_color === "green" && !group.quota_muted && group.projects.every(isProjectPresenceOnly);
}

export function compactGroupStatusSummary(
  visibleAgentGroups: AgentGroup[],
  quotas: PlatformQuota[],
  compactProjects: string,
  tools = listToolDescriptors(),
): string {
  return [
    compactProjects,
    ...visibleAgentGroups.map(g => `${g.label} · ${
      g.quota_phase === "quota_recovered" && g.current_color === "green"
        ? t("额度已恢复", "Restored")
        : g.quota_muted
          ? t(`${statusDisplayText(g.current_status)}（已降噪）`, `${statusDisplayText(g.current_status)} (muted)`)
          : groupShowsOpened(g) ? t("已打开", "Open") : statusDisplayText(g.current_status)
    }`),
    ...quotas.filter(q => q.status !== "unknown").map(q =>
      [findToolDescriptor(q.platform, tools)?.display_name ?? q.platform, q.status === "normal" ? "" : statusDisplayText(q.status), quotaBadge(q).title]
        .filter(Boolean).join("\n")),
  ].filter(Boolean).join("\n");
}
