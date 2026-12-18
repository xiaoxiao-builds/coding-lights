import type { HealthResult } from "./event-contract.js";
import type { createHookTransport } from "./adapters/grok-build.js";
import type { createHostAdapters } from "./adapters/observation.js";
import {
  type CurrentAcknowledgementSnapshot,
  type ProjectsSnapshotOptions,
  type ProjectsSnapshotResponse,
  isCompletionStatus,
  isQuotaStatus,
  isSupportedCurrentStateWatcherLease,
  newGeneration,
  taskUpdatedAtMs,
} from "./event-contract.js";
import { isProviderPresenceTask, rowKind, taskGroupLabel } from "./adapters/visibility.js";
import { acknowledgementKey } from "./event-policy.js";
import type { RuntimeState } from "./runtime-state.js";
import { type TaskView, globalColorForProjects, taskKey } from "./state/store.js";
import { canonicalToolGroupAgent } from "./tool-group-lifecycle.js";
import type { createTransitions } from "./transitions.js";
import {
  type ApiResponse,
  type DesktopTask,
  type MonitoringReason,
  type PlatformQuota,
  type Project,
  type ReconcileTask,
  type SignalColor,
  type SnapshotVersion,
  type ToolDescriptor, listToolDescriptors,
  type ToolGroupAgent,
  type ToolGroupState,
  aggregateColors,
  compareSignals,
  isRunningStatus,
} from "@coding-lights/shared";
import { createHmac, randomBytes } from "node:crypto";

export interface UiSnapshot extends Partial<SnapshotVersion> {
  tools: ToolDescriptor[];
  projects: Project[];
  quotas?: PlatformQuota[];
  toolStates?: ToolGroupState[];
  globalColor: SignalColor;
  monitoring_incomplete?: true;
  monitoring_reasons?: MonitoringReason[];
}

export function createProjections(
  { state, missedTasks, monitorHealth, toolGroupLifecycle, platformQuotas }: RuntimeState,
  transitions: ReturnType<typeof createTransitions>,
  { visibleTask }: ReturnType<typeof createHostAdapters>,
  transport: ReturnType<typeof createHookTransport>,
) {
  const { observeCurrentWatcherLease, pruneStaleCurrentState, retireCurrentTask } = transitions;

  function dismissAgentGroup(agent: ToolGroupAgent): { stateChanged: boolean } {
    const now = Date.now();
    pruneStaleCurrentState(now);
    const presenceTaskIds: string[] = [];
    let removedAny = false;
    for (const task of [...state.values()]) {
      if (canonicalToolGroupAgent(task.agent) !== agent) continue;
      if (isProviderPresenceTask(task)) {
        presenceTaskIds.push(task.task_id);
        continue;
      }
      if (task.completionId && isCompletionStatus(task.current_status)) {
        const ackKey = acknowledgementKey(task.project_id, task.task_id, task.agent);
        if (!state.turns.acknowledgements.has(ackKey)) {
          state.commit({kind: "acknowledgement", key: ackKey, value: {
            projectId: task.project_id,
            taskId: task.task_id,
            agent: task.agent,
            ownerSource: "ui_user_ack",
            changedAtMs: now,
            acknowledgedCompletionId: task.completionId,
            completionObservedAtMs: task.changedAtMs,
            platform: task.platform,
            generation: newGeneration(),
          }});
        }
      }
      removedAny = retireCurrentTask(task.project_id, task.task_id, task.agent) || removedAny;
    }
    const quotas = platformQuotas.snapshot();
    const dismissedChanged = toolGroupLifecycle.dismiss(agent, presenceTaskIds, quotas);
    return { stateChanged: removedAny || dismissedChanged };
  }

  function ackAgentGroupRecovery(agent: ToolGroupAgent): { stateChanged: boolean } {
    return { stateChanged: toolGroupLifecycle.ackRecovery(agent) };
  }

  function getProjects(
    options: ProjectsSnapshotOptions = {},
  ): ProjectsSnapshotResponse {
    const now = Date.now();
    const watcherLease = options.watcherLease;
    const reconcile = isSupportedCurrentStateWatcherLease(watcherLease);
    if (reconcile && options.renewWatcherLease !== false) observeCurrentWatcherLease(watcherLease, now);
    const view = projectsView(now, reconcile, true);
    const grokBuildHookTransport = transport.currentPhase(now);
    return {
      ok: true,
      ...view,
      watcher_leases: [...state.watcherLeases.keys()].sort(),
      ...(grokBuildHookTransport ? {grok_build_hook_transport: grokBuildHookTransport} : {}),
      acknowledged_completions: [...state.turns.acknowledgements.values()]
        .map((acknowledgement): CurrentAcknowledgementSnapshot => ({
          project_id: acknowledgement.projectId,
          task_id: acknowledgement.taskId,
          agent: acknowledgement.agent,
          source: acknowledgement.ownerSource,
          updated_at: new Date(acknowledgement.changedAtMs).toISOString(),
          completion_id: acknowledgement.acknowledgedCompletionId,
          ...(acknowledgement.completionObservedAtMs === undefined ? {}
            : { completion_observed_at_ms: acknowledgement.completionObservedAtMs }),
          ...(acknowledgement.hookCompletion ? {codex_hook_completion: true} : {}),
          platform: acknowledgement.platform,
          generation: acknowledgement.generation,
        })),
    };
  }

  function projectsView(now: number, includeDelegated = false, includeHostIdentity = false) {
    pruneStaleCurrentState(now);
    const allQuotas = platformQuotas.snapshot();
    const visible = [...state.projectRows()];
    const toolStates = toolGroupLifecycle.reconcile(visible.map(task => ({
      agent: task.agent, task_id: task.task_id, current_status: task.current_status,
      isPresence: isProviderPresenceTask(task),
    })), allQuotas);
    const dismissedAgents = includeDelegated
      ? new Set<ToolGroupAgent>()
      : new Set(toolStates.filter((entry) => entry.dismissed).map((entry) => entry.agent));
    const quotas = includeDelegated
      ? allQuotas
      : allQuotas.filter((entry) => !dismissedAgents.has(entry.platform));
    const groups = new Map<string, TaskView[]>();
    for (const row of includeDelegated ? state.projectRows(true) : visible) {
      const group = groups.get(row.project_id);
      if (group) group.push(row);
      else groups.set(row.project_id, [row]);
    }
    const projects = [...groups]
      .map(([projectId, rows]) => projectById(projectId, { includeDelegated, dismissedAgents, includeHostIdentity }, rows))
      .filter((project): project is Project => project !== undefined)
      .sort((left, right) => {
        const leftTime = Math.max(...left.tasks.map(taskUpdatedAtMs), 0);
        const rightTime = Math.max(...right.tasks.map(taskUpdatedAtMs), 0);
        return rightTime - leftTime;
      });
    return {
      data: projects,
      quotas,
      ...(toolStates.length ? { tool_states: toolStates } : {}),
    };
  }

  const daemonEpoch = randomBytes(16).toString("hex");
  let cachedDesktop: (UiSnapshot & SnapshotVersion & { quotas: PlatformQuota[] }) | undefined;
  let desktopSignature: string;

  function freezeTree(value: object): void {
    for (const child of Object.values(value)) {
      if (child && typeof child === "object" && !Object.isFrozen(child)) freezeTree(child);
    }
    Object.freeze(value);
  }

  function monitoringReasons(): MonitoringReason[] {
    const reasons = new Set<MonitoringReason>();
    if (missedTasks.incomplete) reasons.add("capacity");
    for (const lane of monitorHealth.degradedNames()) {
      reasons.add(lane as MonitoringReason);
    }
    return [...reasons].sort();
  }

  function isMonitoringIncomplete(): boolean {
    return missedTasks.incomplete || monitorHealth.degraded;
  }

  function getDesktopSnapshot() {
    const { data: projects, quotas, tool_states: toolStates } = projectsView(Date.now());
    const reasons = monitoringReasons();
    const content = {
      ...(reasons.length > 0 ? { monitoring_incomplete: true as const, monitoring_reasons: reasons } : {}),
      tools: [...listToolDescriptors()], projects, quotas, ...(toolStates ? { toolStates } : {}),
    };
    const signature = JSON.stringify(content);
    if (!cachedDesktop || signature !== desktopSignature) {
      const snapshot = { ...structuredClone(content), globalColor: content.monitoring_incomplete ? "red" as const : globalColorForProjects(projects, quotas, toolStates),
        daemon_epoch: daemonEpoch, revision: (cachedDesktop?.revision ?? 0) + 1 };
      freezeTree(snapshot);
      cachedDesktop = snapshot;
      desktopSignature = signature;
    }
    return cachedDesktop;
  }

  function getProject(projectId: string): ApiResponse<Project> {
    pruneStaleCurrentState();
    const project = projectById(projectId);
    return project
      ? { ok: true, data: project }
      : { ok: false, error: "Project not found" };
  }

  function projectById(
    projectId: string,
    options: { includeHostIdentity?: boolean; includeDelegated?: boolean; dismissedAgents?: ReadonlySet<ToolGroupAgent> } = {},
    rows = [...state.projectRows(options.includeDelegated, projectId)],
  ): Project | undefined {
    const project = state.projects.get(projectId);
    if (!project) return undefined;
    const visibleTasks = options.dismissedAgents?.size
      ? rows.filter((task) => {
        const canonical = canonicalToolGroupAgent(task.agent);
        return !(canonical && options.dismissedAgents?.has(canonical));
      }) : rows;
    const effectiveTasks = options.includeDelegated ? visibleTasks : visibleTasks.map(visibleTask);
    const mainTask = representativeTask(effectiveTasks);
    if (!mainTask) return undefined;
    return {
      project_id: project.project_id,
      project_name: project.project_name,
      repo_path: project.repo_path,
      current_status: mainTask.current_status,
      current_color: aggregateColors(effectiveTasks.map((task) => task.current_color)),
      last_message: mainTask.last_message,
      updated_at: new Date(mainTask.changedAtMs).toISOString(),
      tasks: effectiveTasks.map(task => options.includeDelegated ? reconcileTask(task) : publicTask(task, options.includeHostIdentity)),
    };
  }

  const jumpSecret = randomBytes(32);

  function jumpHandle(task: TaskView) {
    return createHmac("sha256", jumpSecret).update(JSON.stringify([
      task.project_id, task.task_id, task.agent, task.generation, task.completionId,
    ])).digest("hex");
  }

  // Most task keys persist across project moves. Recheck ownership as well as
  // visibility and the exact displayed turn after asynchronous host discovery.
  function isJumpTargetCurrent(projectId: string, taskId: string, agent: string, handle: string) {
    pruneStaleCurrentState();
    const row = state.visibleRow(projectId, taskId, agent);
    return !!row && state.projects.has(projectId) && !toolGroupLifecycle.isDismissed(row.agent)
      && jumpHandle(visibleTask(row)) === handle;
  }

  function publicTask(task: TaskView, includeHostIdentity = false): DesktopTask & ReconcileTask {
    const presentation = state.presentations.get(taskKey(task.project_id, task.task_id, task.agent));
    return {
      row_kind: rowKind(task),
      opaque_jump_handle: jumpHandle(task),
      ...taskGroupLabel(task),
      ...(presentation ? {conversation: {...presentation.value}} : {}),
      task_id: task.task_id,
      project_id: task.project_id,
      agent: task.agent,
      source: task.ownerSource,
      platform: task.platform,
      current_status: task.current_status,
      current_color: task.current_color,
      last_message: task.last_message,
      cwd: task.cwd,
      terminal_tty: task.terminal_tty,
      client_surface: task.clientSurface,
      ...(includeHostIdentity && task.desktopHostId ? { claude_desktop_session_id: task.desktopHostId } : {}),
      ...(includeHostIdentity && task.sidebarProjectId ? { antigravity_project_id: task.sidebarProjectId } : {}),
      ...(task.linkedProcessTaskId
        ? { linked_process_task_id: task.linkedProcessTaskId }
        : {}),
      completion_id: task.completionId,
      generation: task.generation,
      ...state.delegations.badges(task),
      updated_at: new Date(task.changedAtMs).toISOString(),
    };
  }

  function reconcileTask(task: TaskView): DesktopTask & ReconcileTask {
    return {
      ...publicTask(task, true),
      ...(task.turnOrder ? {codex_hook_session: true as const} : {}),
      ...(task.turnOrder?.processInstance ? { codex_process_instance: task.turnOrder.processInstance } : {}),
      ...(task.orchestratorAgent && task.delegationOrigin ? {
        orchestrator_agent: task.orchestratorAgent,
        delegation_origin: task.delegationOrigin,
      } : {}),
    };
  }

  function getActivitySummary() {
    pruneStaleCurrentState();
    let hasPendingAttention = isMonitoringIncomplete();
    let running = false;
    for (const row of state.projectRows()) {
      const task = visibleTask(row);
      if (isQuotaStatus(task.current_status)
        || task.current_status === "rate_limit_blocked") continue;
      hasPendingAttention ||= task.current_color !== "green";
      running ||= isRunningStatus(task.current_status);
    }
    return {
      hasPendingAttention,
      allGreenRunning: running && !hasPendingAttention,
      hasActiveTool: running || hasPendingAttention,
    };
  }

  function representativeTask(tasks: TaskView[]): TaskView | undefined {
    return [...tasks].sort((left, right) => {
      return compareSignals(left, right) || right.observedAtMs - left.observedAtMs;
    })[0];
  }

  function getGlobalColor(): SignalColor {
    return getDesktopSnapshot().globalColor;
  }

  function getHealth(): ApiResponse<HealthResult> {
    return { ok: true, data: { status: isMonitoringIncomplete() ? "degraded" : "running", state_store: "memory" } };
  }

  return {
    dismissAgentGroup, ackAgentGroupRecovery, getProjects, getProject, projectById,
    getDesktopSnapshot, getActivitySummary, getGlobalColor, getHealth, isJumpTargetCurrent,
  };
}
