import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEX_DESKTOP_UNLINKED_PROJECT_ID, CODEX_HOOK_SOURCES,
  mapCodexStatus, isCompletionStatus, isStaleGenerationConflict,
} from "@coding-lights/shared";
import { resolveProjectIdentity } from "@coding-lights/platform/project-identity";
import { requestDaemonJson } from "./daemon-access.js";
import type { DaemonJsonRequestOptions, DaemonJsonResponse } from "./daemon-access.js";
import type { ReconcileProject, ReconcileTask } from "@coding-lights/shared";
import { DAEMON_BASE_URL, DAEMON_EVENT_URL, loadCodexWatcherRuntimeConfig, normalizedProjectPath } from "./watcher-runtime.js";
import { runEnhancer, observeEnhancer, sourceHealth, type HealthObserver } from "@coding-lights/platform/enhancer-contract";
import { createCodexConversationPublisher } from "./title-enhancer.js";
import { pollCodexQuota } from "./quota-enhancer.js";
import { readCodexDesktopLogObservations, clearCodexViewLogCache, codexViewedUnreadThreads, exactViewReceipt } from "./read-receipt-enhancer.js";
import { createColdBootUnreadEnhancer, desktopReadScope,
  emptyCodexDesktopState, readCodexCurrentDesktopState, inspectCodexDesktopStateHealth, resetDesktopState } from "./cold-boot-unread-enhancer.js";
import {
  CodexReportTracker,
  codexLogDayDirectory,
  codexPollDelayMs,
  codexReportIsDue,
  codexReportSignature,
  createCodexAdaptivePoller,
  type CodexAdaptivePollerOptions,
  type CodexDeliveryResult,
  type CodexPollActivity,
  type CodexPollOutcome,
} from "./poll-scheduler.js";
import {
  CODEX_DESKTOP_PRESENCE_PROJECT_ID,
  codexCliProcesses,
  codexCliTaskIdFromProcess,
  codexDesktopLogProcessIds,
  codexDesktopPresenceReports,
  codexDesktopProcessIds,
  codexProcessRows,
  findCodexCliProjectSessions,
  projectIdFromPath,
  projectPathFromProcessCwd,
  resolveCodexProcessCwdWithCache,
  sanitizeTty,
  slugify,
  type BrokerRow,
  type CodexCliProcessSnapshot,
  type CodexCurrentReport,
  type CodexProcessCwdCacheEntry,
  type CodexProcessCwdResolutionOptions,
  type CodexProjectSession,
} from "./process-discovery.js";

export {
  CodexReportTracker,
  codexCliTaskIdFromProcess,
  codexDesktopLogProcessIds,
  codexDesktopPresenceReports,
  codexDesktopProcessIds,
  codexLogDayDirectory,
  codexPollDelayMs,
  codexReportIsDue,
  codexReportSignature,
  createCodexAdaptivePoller,
  findCodexCliProjectSessions,
  projectIdFromPath,
  resolveCodexProcessCwdWithCache,
  type CodexAdaptivePollerOptions,
  type CodexCliProcessSnapshot,
  type CodexCurrentReport,
  type CodexDeliveryResult,
  type CodexPollActivity,
  type CodexPollOutcome,
  type CodexProcessCwdCacheEntry,
  type CodexProcessCwdResolutionOptions,
};

const CODEX_DESKTOP_PRESENCE_TASK_ID = /^codex-desktop-process-[1-9][0-9]*-[0-9a-f]{16}$/u;
const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CODEX_SIGNAL_PROJECT_NAME = "Codex status source";
const CODEX_SIGNAL_TASK_ID = "codex-signal-source";
export const CODEX_DAEMON_OWNED_ROW_LIMIT = 256;
export const CODEX_RECONCILIATION_REPORT_LIMIT = 256;
const CODEX_OWNED_TASK_SOURCES = new Set([
  ...CODEX_HOOK_SOURCES, "ui_user_ack", "codex_desktop_view_ack",
  "codex-desktop-adapter",
  "codex-cli-adapter",
  "codex_desktop_unread",
]);
const CODEX_OWNED_ACKNOWLEDGEMENT_SOURCES = new Set([
  "ui_user_ack",
  "codex_desktop_view_ack",
]);
const CODEX_AGENT_ALIASES = new Set([
  "codex",
  "codex-cli",
  "codex-desktop",
]);
const CODEX_CLI_TASK_ID_PATTERN =
  /^codex-cli-(?:tty-[a-z0-9_-]+|process-[1-9][0-9]*)-[0-9a-f]{16}$/u;
const CODEX_WINDOWS_PROCESS_TASK_ID_PATTERN =
  /^codex-windows-process-[1-9][0-9]*-[0-9]{14,21}$/u;

function codexTaskSourceMatchesIdentity(
  source: string,
  taskId: string,
  projectId: string,
): boolean {
  if (CODEX_HOOK_SOURCES.includes(source) || CODEX_OWNED_ACKNOWLEDGEMENT_SOURCES.has(source) || source === "codex_desktop_unread") return CODEX_THREAD_ID.test(taskId);
  if (source === "codex-cli-adapter") return CODEX_CLI_TASK_ID_PATTERN.test(taskId);
  if (source !== "codex-desktop-adapter") return false;
  if (projectId === CODEX_DESKTOP_PRESENCE_PROJECT_ID) {
    return CODEX_DESKTOP_PRESENCE_TASK_ID.test(taskId);
  }
  return taskId === CODEX_SIGNAL_TASK_ID
    || CODEX_THREAD_ID.test(taskId)
    || taskId === `codex-desktop-${projectId}`;
}

function looksCodexOwnedTask(task: ReconcileTask): boolean {
  const agent = typeof task.agent === "string" ? task.agent.toLowerCase() : "";
  const source = typeof task.source === "string" ? task.source : "";
  const taskId = typeof task.task_id === "string" ? task.task_id : "";
  return CODEX_AGENT_ALIASES.has(agent)
    || (CODEX_OWNED_TASK_SOURCES.has(source) && source !== "ui_user_ack")
    || taskId.startsWith("codex-");
}

const CURRENT_STATE_WATCHER_LEASE_HEADER =
  "X-Coding-Lights-Watcher-Lease";
const CODEX_CURRENT_STATE_WATCHER_LEASE = "codex-macos";


interface CodexSignalHealth {
  ok: boolean;
  message?: string;
}


let pollInFlight = false;
const codexReportTracker = new CodexReportTracker();

export async function retireCodexSignalIssue(
  loadProjects: CodexProjectLoader = loadCodexProjectsSnapshot,
  report: CodexEventReporter = reportEvent,
): Promise<CodexDeliveryResult> {
  let response: DaemonJsonResponse<CodexProjectsSnapshot>;
  try {
    response = await loadProjects();
  } catch {
    return "failed";
  }
  if (!response.ok || !response.data.ok || !response.data.data) return "failed";
  const signalProjectId = `codex-${slugify(CODEX_SIGNAL_PROJECT_NAME)}`;
  const task = response.data.data
    .find((project) => project.project_id === signalProjectId)
    ?.tasks.find((candidate) => (
      candidate.agent === "codex-desktop"
      && candidate.task_id === CODEX_SIGNAL_TASK_ID
    ));
  if (!task) return "unchanged";
  if (!/^[0-9a-f]{32}$/u.test(task.generation ?? "")) return "failed";
  return report(
    CODEX_SIGNAL_PROJECT_NAME,
    "inactive",
    "Codex status source recovered",
    "",
    CODEX_SIGNAL_TASK_ID,
    "codex-desktop-adapter",
    "",
    "",
    true,
    "",
    task.generation,
  );
}


export type CodexEventRequester = (
  url: string,
  options: DaemonJsonRequestOptions,
) => Promise<DaemonJsonResponse<{ ok?: boolean; code?: string; error?: string }>>;

export async function deliverCodexEvent(
  payload: Record<string, unknown>,
  requester: CodexEventRequester = (url, options) =>
    requestDaemonJson<{ ok?: boolean; code?: string; error?: string }>(url, options),
): Promise<Exclude<CodexDeliveryResult, "unchanged">> {
  try {
    const res = await requester(DAEMON_EVENT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (isStaleGenerationConflict(res.status, res.data)) {
      return "conflict";
    }
    if (!res.ok || !res.data.ok) {
      return "failed";
    }
    return "delivered";
  } catch {
    return "failed";
  }
}

async function reportEvent(
  projectName: string,
  status: string,
  message: string,
  projectPath = "",
  taskId = "codex-main",
  source = "codex-desktop-adapter",
  terminalTty = "",
  timestamp = "",
  force = false,
  completionId = "",
  expectedGeneration = "",
  projectIdOverride = "",
  orchestratorAgent: "claude-code" | "codex-desktop" | "grok-build" | "antigravity" | "" = "",
  delegationOrigin: "agent_executor" | "" = "",
): Promise<CodexDeliveryResult> {
  const mappedStatus = mapCodexStatus(status).status;
  const projectIdentity = projectPath ? resolveProjectIdentity(projectPath) : null;
  const normalizedPath = projectIdentity?.projectPath || projectPath;
  const projectId = projectIdOverride
    || projectIdentity?.projectId
    || `codex-${slugify(projectName)}`;
  const reportKey = `${projectId}:${taskId}`;
  const signature = codexReportSignature({
    taskId,
    status: mappedStatus,
    message,
    projectPath: normalizedPath,
    source,
    terminalTty,
    timestamp,
    completionId,
    orchestratorAgent,
    delegationOrigin,
  });
  const previousReport = codexReportTracker.previous(reportKey);
  if (!force && !codexReportIsDue(previousReport?.signature, signature)) return "unchanged";
  const payload = {
    project_id: projectId,
    project_name: projectName,
    agent: "codex-desktop",
    task_id: taskId,
    status: mappedStatus,
    message,
    cwd: normalizedPath,
    terminal_tty: terminalTty,
    source,
    platform: "macos" as const,
    ...(timestamp ? { timestamp } : {}),
    ...(completionId ? { completion_id: completionId } : {}),
    ...(expectedGeneration ? { expected_generation: expectedGeneration } : {}),
    ...(orchestratorAgent && delegationOrigin
      ? { orchestrator_agent: orchestratorAgent, delegation_origin: delegationOrigin }
      : {}),
  };

  const delivery = await deliverCodexEvent(payload);
  if (delivery === "delivered") {
    if (mappedStatus === "inactive") {
      codexReportTracker.forget(reportKey);
    } else {
      codexReportTracker.remember(reportKey, signature);
    }
  }
  return delivery;
}

function codexTaskKey(projectPath: string, taskId: string, projectIdOverride = ""): string {
  return `${projectIdOverride || projectIdFromPath(projectPath)}:${taskId}`;
}

interface CodexAcknowledgedCompletion {
  project_id: string;
  task_id: string;
  agent: string;
  source: string;
  completion_id: string;
  completion_observed_at_ms?: number;
  codex_hook_completion?: true;
  platform?: string;
  generation: string;
}

interface CodexProjectsSnapshot {
  ok?: boolean;
  data?: ReconcileProject[];
  acknowledged_completions?: CodexAcknowledgedCompletion[];
}

type CodexProjectLoader = () => Promise<DaemonJsonResponse<CodexProjectsSnapshot>>;
type CodexProjectRequester = (
  url: string,
  options: DaemonJsonRequestOptions,
) => Promise<DaemonJsonResponse<CodexProjectsSnapshot>>;
type CodexEventReporter = typeof reportEvent;

export function loadCodexProjectsSnapshot(
  requester: CodexProjectRequester = (url, options) =>
    requestDaemonJson<CodexProjectsSnapshot>(url, options),
): Promise<DaemonJsonResponse<CodexProjectsSnapshot>> {
  return requester(`${DAEMON_BASE_URL}/projects`, {
    headers: {
      [CURRENT_STATE_WATCHER_LEASE_HEADER]:
        CODEX_CURRENT_STATE_WATCHER_LEASE,
    },
  });
}

export type CodexSnapshotAuthority = "complete" | "positive_only" | "none";
const publishCodexConversations = createCodexConversationPublisher({ deliver: deliverCodexEvent });
interface CodexPollEvidence {
  processSnapshotAtMs?: number;
  desktopRunning: boolean;
  processes: ReadonlyMap<number, Omit<CodexCliProcessSnapshot, "source"> & { startedAtMs: number }>;
  views: ReadonlyMap<string, number>;
  readScope?: string;
  unread: ReadonlySet<string>;
  mapped: ReadonlySet<string>;
  observedUnread: Map<string, string>;
}

function hostExited(task: ReconcileTask, updatedAtMs: number, evidence?: CodexPollEvidence): boolean {
  if (!evidence?.processSnapshotAtMs || evidence.processSnapshotAtMs <= updatedAtMs) return false;
  if (task.client_surface === "unknown") return false;
  if (!task.terminal_tty) return !evidence.desktopRunning;
  if (!task.codex_process_instance) return false;
  const [pid, birthMs] = task.codex_process_instance.split(":").map(Number);
  const process = evidence.processes.get(pid);
  return !process || process.startedAtMs !== Math.floor(birthMs / 1000) * 1000;
}

export async function markInactiveCodexTasks(
  currentTaskKeys: Set<string>,
  taskIdPrefixes?: string[],
  loadProjects: CodexProjectLoader = loadCodexProjectsSnapshot,
  report: CodexEventReporter = reportEvent,
  currentReports: readonly CodexCurrentReport[] = [],
  reportTracker: CodexReportTracker = codexReportTracker,
  snapshotAuthority: CodexSnapshotAuthority = "complete",
  publishPresentations: ((tasks: readonly ReconcileTask[], revokeOnly?: boolean) => Promise<void>) | undefined = undefined,
  evidence?: CodexPollEvidence,
): Promise<boolean> {
  if (snapshotAuthority === "none") return false;
  if (snapshotAuthority === "positive_only" && currentReports.some(current => !(
    (current.source === "codex-desktop-adapter"
      && current.projectIdOverride === CODEX_DESKTOP_PRESENCE_PROJECT_ID
      && current.status === "idle")
    || (current.source === "codex-cli-adapter" && current.status === "idle")
  ))) return false;
  try {
    const res = await loadProjects();
    const data = res.data;
    if (
      !res.ok
      || !data.ok
      || !Array.isArray(data.data)
      || (
        data.acknowledged_completions !== undefined
        && !Array.isArray(data.acknowledged_completions)
      )
    ) {
      return false;
    }

    let deliveryHealthy = true;
    let receiptsDelivered = true;
    let reconciliationReportCount = 0;
    const reportReconciliation = async (
      ...args: Parameters<CodexEventReporter>
    ): Promise<CodexDeliveryResult | "deferred"> => {
      if (reconciliationReportCount >= CODEX_RECONCILIATION_REPORT_LIMIT) return "deferred";
      reconciliationReportCount += 1;
      return report(...args);
    };
    const daemonTasksByKey = new Map<string, {
      project: ReconcileProject;
      task: ReconcileTask;
      updatedAtMs: number;
    }>();
    const acknowledgedThreads = new Set<string>();
    const ownedAcknowledgements: CodexAcknowledgedCompletion[] = [];
    for (const acknowledgement of data.acknowledged_completions ?? []) {
      const rawAgent = acknowledgement?.agent;
      const normalizedAgent = typeof rawAgent === "string" ? rawAgent.toLowerCase() : "";
      const source = acknowledgement?.source;
      const taskId = acknowledgement?.task_id;
      const looksOwned = CODEX_AGENT_ALIASES.has(normalizedAgent)
        || source === "codex_desktop_view_ack"
        || (typeof taskId === "string" && taskId.startsWith("codex-"));
      if (!looksOwned) continue;
      if (rawAgent !== "codex-desktop") return false;
      if (acknowledgement.platform !== "macos" && acknowledgement.platform !== "windows") {
        return false;
      }
      if (acknowledgement.platform === "windows") {
        if (source !== "ui_user_ack") return false;
        continue;
      }
      if (typeof source !== "string" || !CODEX_OWNED_ACKNOWLEDGEMENT_SOURCES.has(source)) {
        return false;
      }
      ownedAcknowledgements.push(acknowledgement);
    }
    const scopedAcknowledgements = taskIdPrefixes
      ? ownedAcknowledgements.filter((acknowledgement) => (
        typeof acknowledgement.task_id === "string"
        && taskIdPrefixes.some((prefix) => acknowledgement.task_id.startsWith(prefix))
      ))
      : ownedAcknowledgements;
    if (scopedAcknowledgements.length > CODEX_DAEMON_OWNED_ROW_LIMIT) return false;
    if (scopedAcknowledgements.some((acknowledgement) => (
      typeof acknowledgement.project_id !== "string"
      || acknowledgement.project_id.length === 0
      || typeof acknowledgement.task_id !== "string"
      || acknowledgement.task_id.length === 0
      || typeof acknowledgement.source !== "string"
      || !CODEX_OWNED_ACKNOWLEDGEMENT_SOURCES.has(acknowledgement.source)
      || typeof acknowledgement.completion_id !== "string"
      || !/^[0-9a-f]{64}$/u.test(acknowledgement.completion_id)
      || (acknowledgement.completion_observed_at_ms !== undefined
        && !Number.isSafeInteger(acknowledgement.completion_observed_at_ms))
      || typeof acknowledgement.generation !== "string"
      || !/^[0-9a-f]{32}$/u.test(acknowledgement.generation)
    ))) {
      return false;
    }
    const scopedDaemonTasks: Array<{
      project: ReconcileProject;
      task: ReconcileTask;
      updatedAtMs: number;
    }> = [];
    for (const project of data.data) {
      if (!project || typeof project !== "object" || !Array.isArray(project.tasks)) return false;
      for (const task of project.tasks) {
        if (!task || typeof task !== "object") return false;
        if (!looksCodexOwnedTask(task)) continue;
        if (task.agent !== "codex-desktop") return false;
        if (task.platform !== "macos" && task.platform !== "windows") return false;
        if (task.platform === "windows") {
          if (
            task.source !== "windows_platform_watcher"
            || typeof task.task_id !== "string"
            || !CODEX_WINDOWS_PROCESS_TASK_ID_PATTERN.test(task.task_id)
          ) return false;
          continue;
        }
        if (!CODEX_OWNED_TASK_SOURCES.has(task.source ?? "")) return false;
        const updatedAtMs = exactDaemonTimestampMs(task.updated_at);
        if (
          taskIdPrefixes
          && (
            typeof task.task_id !== "string"
            || !taskIdPrefixes.some((prefix) => task.task_id.startsWith(prefix))
          )
        ) {
          continue;
        }
        if (
          typeof project.project_id !== "string"
          || project.project_id.length === 0
          || typeof project.project_name !== "string"
          || project.project_name.length === 0
          || (project.repo_path !== undefined && typeof project.repo_path !== "string")
          || typeof task.project_id !== "string"
          || task.project_id !== project.project_id
          || typeof task.task_id !== "string"
          || task.task_id.length === 0
          || !codexTaskSourceMatchesIdentity(task.source!, task.task_id, task.project_id)
          || (task.cwd !== undefined && typeof task.cwd !== "string")
          || typeof task.generation !== "string"
          || !/^[0-9a-f]{32}$/u.test(task.generation)
          || updatedAtMs === null
        ) {
          return false;
        }
        scopedDaemonTasks.push({ project, task, updatedAtMs });
        if (scopedDaemonTasks.length > CODEX_DAEMON_OWNED_ROW_LIMIT) return false;
      }
    }
    if (currentReports.some((current) => (
      current.source === "codex_desktop_view_ack"
      && !Number.isFinite(current.viewObservedAtMs)
    ))) {
      return false;
    }
    const ownedByThread = new Map(scopedDaemonTasks.map(row => [row.task.task_id, row]));
    // A CLI semantic session replaces exactly its own process placeholder.
    const boundCliPlaceholders = new Set<string>();
    for (const {task} of scopedDaemonTasks) {
      if (!evidence || !task.terminal_tty || !task.codex_process_instance) continue;
      const [pid, started] = task.codex_process_instance.split(":").map(Number);
      const proc = evidence.processes.get(pid);
      if (proc && proc.terminalTty === task.terminal_tty && proc.startedAtMs === Math.floor(started / 1000) * 1000) {
        boundCliPlaceholders.add(codexTaskKey(task.cwd ?? "", codexCliTaskIdFromProcess({...proc, source: "cli"})));
      }
    }
    const reports = currentReports.filter(report => !boundCliPlaceholders.has(codexTaskKey(report.projectPath, report.taskId)));
    const observedUnread = new Map<string, string>();
    if (evidence) {
      for (const {task, project, updatedAtMs} of scopedDaemonTasks) {
        const view = exactViewReceipt(task, updatedAtMs, evidence, observedUnread);
        if (view === undefined) continue;
        const index = reports.findIndex(report => report.taskId === task.task_id);
        const ack = {projectName: project.project_name, projectPath: task.cwd || project.repo_path || "",
          projectIdOverride: project.project_id, taskId: task.task_id, status: "confirmed", message: "Seen",
          source: "codex_desktop_view_ack", completionId: task.completion_id, viewObservedAtMs: view};
        if (index < 0) reports.push(ack);
        else reports[index] = ack;
      }
    }
    const currentCompletionKeys = new Set(reports.flatMap(current => current.completionId
      ? [JSON.stringify([current.projectIdOverride || projectIdFromPath(current.projectPath), current.taskId, current.completionId])]
      : []));
    for (const acknowledgement of scopedAcknowledgements) {
      if (snapshotAuthority !== "complete") continue;
      const acknowledgementKey = JSON.stringify([
        acknowledgement.project_id,
        acknowledgement.task_id,
        acknowledgement.completion_id,
      ]);
      acknowledgedThreads.add(acknowledgement.task_id);
      if (currentCompletionKeys.has(acknowledgementKey) || reports.some(report =>
        report.source === "codex_desktop_unread" && report.taskId === acknowledgement.task_id)) {
        continue;
      }
      const retained = ownedByThread.get(acknowledgement.task_id);
      if (retained && (retained.task.current_status === "confirmed" || CODEX_HOOK_SOURCES.includes(retained.task.source ?? ""))) continue;
      if (acknowledgement.completion_observed_at_ms !== undefined) {
        const readSettled = Boolean(evidence?.readScope && !evidence.unread.has(acknowledgement.task_id));
        const desktopExited = Boolean(evidence?.processSnapshotAtMs && !evidence.desktopRunning
          && evidence.processSnapshotAtMs > acknowledgement.completion_observed_at_ms);
        if (!readSettled && !desktopExited) continue;
      }
      const delivery = await reportReconciliation(
        acknowledgement.project_id,
        "inactive",
        "Codex is not loaded",
        "",
        acknowledgement.task_id,
        "codex-desktop-adapter",
        "",
        "",
        true,
        "",
        acknowledgement.generation,
        acknowledgement.project_id,
      );
      if (delivery === "failed") deliveryHealthy = false;
    }
    for (const { project, task, updatedAtMs } of scopedDaemonTasks) {
      const cwd = task.cwd || project.repo_path || "";
      const desktopPresence = project.project_id === CODEX_DESKTOP_PRESENCE_PROJECT_ID
        && task.source === "codex-desktop-adapter"
        && CODEX_DESKTOP_PRESENCE_TASK_ID.test(task.task_id)
        && !cwd;
      const unlinkedThread = project.project_id === CODEX_DESKTOP_UNLINKED_PROJECT_ID
        && CODEX_OWNED_TASK_SOURCES.has(task.source ?? "")
        && CODEX_THREAD_ID.test(task.task_id)
        && !task.terminal_tty
        && !cwd;
      const emptyPathProjectId = desktopPresence
        ? CODEX_DESKTOP_PRESENCE_PROJECT_ID
        : unlinkedThread
        ? CODEX_DESKTOP_UNLINKED_PROJECT_ID
        : "";
      if (!cwd && !emptyPathProjectId) continue;
      const key = codexTaskKey(cwd, task.task_id, emptyPathProjectId);
      daemonTasksByKey.set(key, { project, task, updatedAtMs });
      if (snapshotAuthority !== "complete") continue;
      if (currentTaskKeys.has(key) && !boundCliPlaceholders.has(key) || reports.some(report => report.taskId === task.task_id)) continue;
      if ((task.codex_hook_session || CODEX_HOOK_SOURCES.includes(task.source ?? "") || task.current_status === "confirmed"
        || (task.current_status === "waiting_confirm" && evidence && (task.source === "codex_desktop_unread" || evidence.mapped.has(task.task_id))))
        && !hostExited(task, updatedAtMs, evidence)) continue;
      const delivery = await reportReconciliation(
        project.project_name,
        "inactive",
        "Codex is not loaded",
        cwd,
        task.task_id,
        "codex-desktop-adapter",
        "",
        "",
        true,
        "",
        task.generation!,
        emptyPathProjectId,
      );
      if (delivery === "failed") deliveryHealthy = false;
    }
    for (const current of reports) {
      const key = codexTaskKey(current.projectPath, current.taskId,
        current.projectIdOverride);
      const daemonCurrent = daemonTasksByKey.get(key) ?? ownedByThread.get(current.taskId);
      if (daemonCurrent && CODEX_THREAD_ID.test(current.taskId) &&
        (daemonCurrent.task.terminal_tty || daemonCurrent.task.client_surface === "unknown")) continue;
      const matchesDaemonCompletion = daemonCurrent && current.completionId !== undefined
        && daemonCurrent.task.completion_id === current.completionId
        && isCompletionStatus(daemonCurrent.task.current_status);
      if (current.source === "codex_desktop_view_ack") {
        if (!matchesDaemonCompletion || current.viewObservedAtMs! < daemonCurrent.updatedAtMs) continue;
        const delivery = await reportReconciliation(
          current.projectName,
          "confirmed",
          "Seen",
          current.projectPath,
          current.taskId,
          "codex_desktop_view_ack",
          current.terminalTty ?? "",
          "",
          true,
          current.completionId ?? "",
          daemonCurrent.task.generation!,
          current.projectIdOverride ?? "",
        );
        if (delivery === "failed") {
          receiptsDelivered = false;
          deliveryHealthy = false;
        } else if (delivery === "deferred" || delivery === "conflict") {
          receiptsDelivered = false;
        }
        continue;
      }
      if (current.source === "codex_desktop_unread" && (daemonCurrent || acknowledgedThreads.has(current.taskId))) continue;
      if (daemonCurrent && (daemonCurrent.task.codex_hook_session || CODEX_HOOK_SOURCES.includes(daemonCurrent.task.source ?? ""))) continue;
      if (daemonCurrent && daemonTaskMatchesCurrent(daemonCurrent.project, daemonCurrent.task, current)) {
        continue;
      }
      const delivery = await reportReconciliation(
        current.projectName,
        current.status,
        current.message,
        current.projectPath,
        current.taskId,
        current.source,
        current.terminalTty ?? "",
        "",
        true,
        current.completionId ?? "",
        daemonCurrent && CODEX_THREAD_ID.test(current.taskId) ? daemonCurrent.task.generation : "",
        current.projectIdOverride ?? "",
        current.orchestratorAgent ?? "",
        current.delegationOrigin ?? "",
      );
      if (delivery === "failed") deliveryHealthy = false;
    }
    if (evidence && receiptsDelivered) {
      evidence.observedUnread.clear();
      for (const [id, observation] of observedUnread) evidence.observedUnread.set(id, observation);
    }
    if (snapshotAuthority !== "complete") {
      // Degraded account/current-state authority must revoke old labels without
      // reading private metadata or weakening lifecycle retirement safeguards.
      try { await publishPresentations?.(scopedDaemonTasks.map(({task}) => task), true); } catch { /* display only */ }
      return deliveryHealthy;
    }
    if (deliveryHealthy) {
      const retainedReportKeys = new Set([
        ...currentTaskKeys,
        ...daemonTasksByKey.keys(),
      ]);
      reportTracker.retain(retainedReportKeys);
    }
    if (publishPresentations && snapshotAuthority === "complete") {
      try {
        await publishPresentations(scopedDaemonTasks.filter(({project, task}) => {
          const cwd = task.cwd || project.repo_path || "";
          const override = !cwd && project.project_id === CODEX_DESKTOP_UNLINKED_PROJECT_ID
            ? CODEX_DESKTOP_UNLINKED_PROJECT_ID
            : "";
          return currentTaskKeys.has(codexTaskKey(cwd, task.task_id, override))
            || CODEX_HOOK_SOURCES.includes(task.source ?? "") || task.current_status === "confirmed"
            || (task.source === "codex_desktop_unread" && !hostExited(task, Date.parse(task.updated_at ?? ""), evidence));
        }).map(({task}) => task));
      } catch { /* Display metadata cannot change lifecycle delivery health. */ }
    }
    return deliveryHealthy;
  } catch {
    return false;
  }
}

function daemonTaskMatchesCurrent(
  project: ReconcileProject,
  task: ReconcileTask,
  current: CodexCurrentReport,
): boolean {
  const daemonCwd = task.cwd || project.repo_path || "";
  const daemonProjectPath = normalizedProjectPath(daemonCwd);
  const currentProjectPath = normalizedProjectPath(current.projectPath);
  const presenceMatch = current.projectIdOverride === CODEX_DESKTOP_PRESENCE_PROJECT_ID
    && project.project_id === CODEX_DESKTOP_PRESENCE_PROJECT_ID
    && CODEX_DESKTOP_PRESENCE_TASK_ID.test(current.taskId)
    && daemonCwd === "" && current.projectPath === "";
  const unlinkedMatch = current.projectIdOverride === CODEX_DESKTOP_UNLINKED_PROJECT_ID
    && project.project_id === CODEX_DESKTOP_UNLINKED_PROJECT_ID
    && CODEX_THREAD_ID.test(current.taskId)
    && daemonCwd === "" && current.projectPath === "";
  return project.project_name === current.projectName
    && project.project_id === (current.projectIdOverride || projectIdFromPath(current.projectPath))
    && mapCodexStatus(current.status).status === task.current_status
    && (daemonProjectPath !== "" || presenceMatch || unlinkedMatch)
    && daemonProjectPath === currentProjectPath
    && (sanitizeTty(task.terminal_tty) ?? "") === (sanitizeTty(current.terminalTty) ?? "")
    && (task.completion_id ?? "") === (current.completionId ?? "");
}

function exactDaemonTimestampMs(value: unknown): number | null {
  if (
    typeof value !== "string"
    || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u.test(value)
  ) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
    ? parsed
    : null;
}

export interface CodexPollOptions {
  snapshot: { collectedAtMs: number; rows: readonly BrokerRow[] };
  readReceipts?: boolean;
  coldBootUnread?: boolean;
  titles?: boolean;
  publishQuota?: typeof pollCodexQuota | null;
  onSourceHealth?: HealthObserver;
  resolveProcessCwd?: (
    proc: CodexCliProcessSnapshot,
    nowMs: number,
  ) => Promise<string | null>;
  resolveProcessOrchestration?: (
    pid: number,
  ) => { orchestratorAgent: "claude-code" | "codex-desktop" | "grok-build" | "antigravity"; delegationOrigin: "agent_executor" } | null;
  isNestedCliProcess?: (pid: number, candidatePids: ReadonlySet<number>) => boolean;
}

const observedCodexUnread = new Map<string, string>();
const restoreColdBootUnread = createColdBootUnreadEnhancer();

async function poll({
  snapshot: processSnapshot, publishQuota = pollCodexQuota, onSourceHealth,
  readReceipts = true, coldBootUnread = true, titles = true,
  resolveProcessCwd = projectPathFromProcessCwd, resolveProcessOrchestration, isNestedCliProcess,
}: CodexPollOptions): Promise<CodexPollOutcome> {
  const sessionAccessEnabled = loadCodexWatcherRuntimeConfig().codexSessionAccessEnabled;
  const nowMs = Date.now();
  const rows = processSnapshot.rows;
  const presenceReports = codexDesktopPresenceReports(rows);
  const desktopRunning = presenceReports.length > 0;
  const cli = codexCliProcesses(rows);
  const cliPids = new Set(cli.map(proc => proc.pid));
  const foregroundProcess = desktopRunning || cli.some(proc =>
    proc.terminalTty && !isNestedCliProcess?.(proc.pid, cliPids) && !resolveProcessOrchestration?.(proc.pid));
  const shouldReadDesktopState = sessionAccessEnabled && desktopRunning && (readReceipts || coldBootUnread);
  if (!shouldReadDesktopState) resetDesktopState();
  const stateSource = observeEnhancer("codex.unread", shouldReadDesktopState && (() => {
    const state = readCodexCurrentDesktopState();
    if (!state.loaded || !state.unreadStateLoaded) throw new Error("Unread source unavailable");
    return state;
  }), onSourceHealth);
  const desktopState = stateSource.value ?? emptyCodexDesktopState();
  const readScope = desktopReadScope(desktopState, presenceReports.map(row => row.taskId));
  // An unreadable sample cannot start another cold boot for the same live host.
  const desktopSignals = coldBootUnread && shouldReadDesktopState && !readScope ? []
    : restoreColdBootUnread(desktopState, coldBootUnread ? readScope : undefined);
  const relevantThreadIds = new Set<string>();
  const snapshot = await loadCodexProjectsSnapshot().catch(() => undefined);
  if (readReceipts && sessionAccessEnabled && desktopRunning && snapshot?.ok && snapshot.data.ok) {
    for (const project of snapshot.data.data ?? []) {
      for (const task of Array.isArray(project?.tasks) ? project.tasks : []) {
        if (task?.agent === "codex-desktop" && task.platform === "macos" && task.current_status === "waiting_confirm"
          && !task.terminal_tty && task.client_surface !== "unknown" && CODEX_THREAD_ID.test(task.task_id)) {
          relevantThreadIds.add(task.task_id);
        }
      }
    }
  }
  const viewSource = observeEnhancer("codex.receipt", relevantThreadIds.size > 0 && (() => readCodexDesktopLogObservations({
    desktopPids: codexDesktopLogProcessIds(rows), relevantThreadIds, nowMs,
  })));
  const observations = viewSource.value;
  sourceHealth("codex.receipt", observations?.authoritative === false ? "unavailable" : viewSource.health.status, onSourceHealth);
  if (!relevantThreadIds.size) clearCodexViewLogCache();
  const evidence: CodexPollEvidence = {
    processSnapshotAtMs: processSnapshot.collectedAtMs, desktopRunning,
    processes: new Map(codexProcessRows(rows).map(row => [row.pid, row])),
    mapped: new Set([...desktopState.threadProjectPathsById.keys(), ...(desktopState.projectlessThreadIds ?? [])]),
    views: codexViewedUnreadThreads(relevantThreadIds, observations?.viewActivities ?? [], nowMs),
    readScope: readReceipts ? readScope : undefined, unread: desktopState.unreadThreadIds, observedUnread: observedCodexUnread,
  };
  if (!evidence.readScope) observedCodexUnread.clear();
  const activity: CodexPollActivity = desktopSignals.length ? "active" : foregroundProcess ? "present_idle" : "absent";
  const currentTaskKeys = new Set<string>();
  const currentReports: CodexCurrentReport[] = [...presenceReports];
  const finishPoll = async (authority: CodexSnapshotAuthority, outcome: CodexPollActivity, healthy: boolean) => {
    const reconciled = await markInactiveCodexTasks(currentTaskKeys, undefined, async () => {
      if (!snapshot) throw new Error("Codex task snapshot unavailable");
      return snapshot;
    }, undefined,
      currentReports, undefined, authority, (tasks, revoke) => publishCodexConversations(
        tasks, revoke || !titles || !desktopRunning || !sessionAccessEnabled, onSourceHealth,
      ), evidence);
    await runEnhancer("codex.quota", publishQuota && (() => publishQuota(loadCodexWatcherRuntimeConfig(), foregroundProcess)), onSourceHealth);
    return { activity: outcome, healthy: healthy && reconciled, watchActive: sessionAccessEnabled && readReceipts };
  };

  for (const presence of presenceReports) {
    currentTaskKeys.add(codexTaskKey(
      presence.projectPath, presence.taskId, presence.projectIdOverride,
    ));
  }

  let cliSessions: CodexProjectSession[];
  try {
    cliSessions = await findCodexCliProjectSessions(
      rows, nowMs, resolveProcessCwd, {}, resolveProcessOrchestration, isNestedCliProcess,
    );
  } catch (error) {
    if (presenceReports.length === 0) throw error;
    // Desktop PID and start identity remain valid even if CLI cwd collection failed.
    return finishPoll("positive_only", "present_idle", false);
  }
  if (!foregroundProcess && !cliSessions.length) {
    codexReportTracker.clear();
  }

  for (const session of cliSessions) {
    const taskId = session.taskId ?? "codex-cli-main";
    currentTaskKeys.add(codexTaskKey(session.projectPath, taskId));
    currentReports.push({
      projectName: session.projectName,
      status: "idle",
      message: "Codex CLI connected",
      projectPath: session.projectPath,
      taskId,
      source: "codex-cli-adapter",
      terminalTty: session.terminalTty,
      ...(session.orchestratorAgent && session.delegationOrigin
        ? {
          orchestratorAgent: session.orchestratorAgent,
          delegationOrigin: session.delegationOrigin,
        }
        : {}),
    });
  }

  const effectiveActivity: CodexPollActivity =
    activity === "absent" && cliSessions.length > 0 ? "present_idle" : activity;

  for (const report of desktopSignals) {
    currentReports.push(report);
    currentTaskKeys.add(codexTaskKey(report.projectPath, report.taskId, report.projectIdOverride));
  }
  return finishPoll("complete", effectiveActivity, true);
}

async function inspectCodexSignalHealthOnce(): Promise<CodexSignalHealth> {
  if (!loadCodexWatcherRuntimeConfig().codexSessionAccessEnabled) return { ok: true };
  return inspectCodexDesktopStateHealth();
}

export async function runCodexPoll(
  options: CodexPollOptions,
): Promise<CodexPollOutcome> {
  if (!Array.isArray(options?.snapshot?.rows) || !Number.isFinite(options.snapshot.collectedAtMs)) {
    throw new TypeError("Codex polling requires a structured process snapshot");
  }
  if (pollInFlight) return { activity: "present_idle", healthy: true };

  pollInFlight = true;
  try {
    return await poll(options);
  } finally {
    pollInFlight = false;
  }
}

function isMainModule(): boolean {
  return Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
}

if (isMainModule()) {
  if (process.env.CODING_LIGHT_CODEX_WATCHER_HEALTH_ONCE === "1") {
    inspectCodexSignalHealthOnce()
      .then((health) => {
        console.log(JSON.stringify(health));
        process.exit(health.ok ? 0 : 2);
      })
      .catch((err) => {
        console.error("Codex signal health check failed:", err);
        process.exit(1);
      });
  } else {
    console.error(
      "Direct Codex watcher execution is disabled; use the unified monitor supervisor",
    );
    process.exitCode = 2;
  }
}
