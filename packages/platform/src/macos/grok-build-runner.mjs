import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readPrivateRuntimeConfig } from "@coding-lights/shared/private-config";
import {
  VIEW_POLL_INTERVAL_MS,
  createGrokBuildConversationPublisher,
} from "./grok-build-conversation-publisher.mjs";
export { createGrokBuildConversationPublisher };
import { resolveProjectIdentity } from "../shared/project-identity.mjs";
import { MACOS_PROCESS_SNAPSHOT_TTL_MS, requiredPlatformCommand } from "./process-snapshot-broker.mjs";
import { evaluatePollFailure } from "./watcher-poll-lane.mjs";
import {
  createDaemonAccessTokenCache,
  directLoopbackFetch,
  createWatcherClient,
  positiveInteger,
  reportWatcherEvent,
} from "../shared/daemon-loopback.mjs";

import {
  eventKey, failureBackoff, pollInterval, reconcileProcesses, rememberReported, shouldReport, uniqueEvents,
} from "../shared/process-watcher.mjs";
import { isGrokBuildHookTask, isGrokBuildWorkspace } from "../shared/grok-build-task.mjs";

export {
  createDaemonAccessTokenCache,
  daemonAccessTokenPath,
  directLoopbackFetch,
  normalizeDaemonEventUrl,
  resolveDaemonAccessToken,
} from "../shared/daemon-loopback.mjs";

const GROK_BUILD_WATCHER_SOURCE = "grok_build_macos_watcher";
const GROK_BUILD_PROCESS_TASK_PREFIX = "grok-build-macos-process-";
const GROK_BUILD_APPLICATION_PRESENCE_PROJECT_ID = "grok-build-application-presence";
const GROK_BUILD_HOOK_TASK_PREFIX = "grok-build-hook-";
const GROK_BUILD_WORKSPACE_SOURCE = "grok_build_workspace_watcher";
const GROK_BUILD_WORKSPACE_TASK_PREFIX = "grok-build-workspace-";
const GROK_BUILD_PROCESS_TASK_PATTERN = /^grok-build-macos-process-([1-9][0-9]*)-[0-9a-f]{32}$/u;
const DEFAULT_INTERVAL_MS = Number(process.env.CODING_LIGHT_GROK_BUILD_WATCHER_INTERVAL_MS || 5000);
const DEFAULT_IDLE_INTERVAL_MS = Number(process.env.CODING_LIGHT_GROK_BUILD_WATCHER_IDLE_INTERVAL_MS || 15_000);
const DEFAULT_ABSENT_INTERVAL_MS = Number(process.env.CODING_LIGHT_GROK_BUILD_WATCHER_ABSENT_INTERVAL_MS || 60_000);
const MAX_FAILURE_BACKOFF_MS = Number(process.env.CODING_LIGHT_GROK_BUILD_WATCHER_MAX_BACKOFF_MS || 120_000);
const DEFAULT_DAEMON_EVENT_URL = process.env.CODING_LIGHT_DAEMON_EVENT_URL || "http://127.0.0.1:18765/event";
const MACOS_PROCESS_QUERY_TIMEOUT_MS = 5000;
const MACOS_PROCESS_ROW_LIMIT = 64;
const MACOS_PROCESS_NAME_MAX_CHARS = 1024;
const MACOS_LSOF_OUTPUT_MAX_BYTES = 64 * 1024;
const MACOS_PROCESS_CWD_CACHE_LIMIT = 64;
const DEFAULT_PROCESS_CWD_REFRESH_MS = 5 * 60 * 1000;
const DEFAULT_EMPTY_CWD_INITIAL_REFRESH_MS = 15 * 1000;
const DEFAULT_EMPTY_CWD_MAX_REFRESH_MS = 60 * 1000;
const SILENT_LOGGER = Object.freeze({
  error() {},
  warn() {},
});
const DETACHED_WORKER_PRESERVED_HOOK_STATUSES = new Set([
  "running",
  "working",
  "generating",
  "applying_changes",
  "in_progress",
  "processing",
  "waiting_input",
  "waiting_approval",
  "permission_required",
  "needs_attention",
]);

export class MacosGrokBuildWatcherRunner {
  constructor(options = {}) {
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.intervalMs = intervalMs;
    this.idleIntervalMs = options.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS;
    this.absentIntervalMs = options.absentIntervalMs ?? DEFAULT_ABSENT_INTERVAL_MS;
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? directLoopbackFetch;
    this.daemonEventUrl = options.daemonEventUrl ?? DEFAULT_DAEMON_EVENT_URL;
    if (typeof options.collectProcesses !== "function") {
      throw new TypeError(
        "macOS Grok Build watcher requires an injected brokered process collector",
      );
    }
    this.collectProcesses = options.collectProcesses;
    this.tokenCache = options.tokenCache ?? createDaemonAccessTokenCache();
    this.sleepImpl = options.sleepImpl ?? ((delay, signal) => sleep(delay, undefined, { signal }));
    this.logger = options.logger ?? SILENT_LOGGER;
    this.previousRunningEvents = [];
    this.pollInFlight = null;
    this.reportedEventStates = new Map();
    this.stopped = false;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.wakePending = false;
    this.wakeFollowupAt = null;
    this.lastPollAt = -Infinity;
    this.sleepController = null;
    this.sleepAcceptsWake = false;
    this.publishConversations = createGrokBuildConversationPublisher({
      readConfig: options.readConversationConfig ?? (() => readPrivateRuntimeConfig({env: this.env})),
      readPresentations: options.readConversationPresentations,
      readViewStates: options.readConversationViewStates,
      createReadReceipt: options.createReadReceipt,
      onSourceHealth: options.onSourceHealth,
      observeMoltenQuota: options.observeMoltenQuota,
      sourceIdentity: options.conversationSourceIdentity,
      now: this.nowMs,
      homeDir: this.env.HOME || os.homedir(),
      postEvent: async event => {
        const [result] = await reportMacosGrokBuildEvents([event], {
          daemonEventUrl: this.daemonEventUrl, fetchImpl: this.fetchImpl, env: this.env, tokenCache: this.tokenCache,
        });
        return result.ok;
      },
      deliverEvent: async event => {
        try {
          const [result] = await reportMacosGrokBuildEvents([event], {
            daemonEventUrl: this.daemonEventUrl, fetchImpl: this.fetchImpl, env: this.env, tokenCache: this.tokenCache,
          });
          if (result.ok) return "delivered";
          if (result.staleConflict) return "conflict";
          return "failed";
        } catch {
          return "failed";
        }
      },
    });
  }

  stop() {
    this.stopped = true;
    this.wakePending = false;
    this.sleepController?.abort();
  }

  wake() {
    if (this.stopped || this.wakePending) return;
    this.wakePending = true;
    if (this.sleepAcceptsWake) this.sleepController?.abort();
  }

  async waitForNextPoll(delay, signal, failures) {
    const fallbackAt = this.nowMs() + delay;
    while (!this.stopped && !signal?.aborted) {
      const now = this.nowMs();
      const wakeAt = failures === 0 && this.wakePending
        ? Math.max(this.lastPollAt + 1_000, this.wakeFollowupAt ?? now)
        : Infinity;
      const remaining = Math.max(0, Math.ceil(Math.min(fallbackAt, wakeAt) - now));
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      this.sleepController = controller;
      this.sleepAcceptsWake = failures === 0;
      try {
        await this.sleepImpl(remaining, controller.signal);
        return;
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
        this.sleepController = null;
        this.sleepAcceptsWake = false;
      }
    }
  }

  async poll() {
    if (this.pollInFlight) return this.pollInFlight;
    const operation = this.pollOnce();
    this.pollInFlight = operation;
    try {
      return await operation;
    } finally {
      if (this.pollInFlight === operation) this.pollInFlight = null;
    }
  }

  async pollOnce() {
    const { rows: processes, collectedAtMs } = await this.collectProcesses({ env: this.env });
    if (!Array.isArray(processes) || !Number.isFinite(collectedAtMs)) {
      throw new TypeError("Grok Build polling requires a structured process snapshot");
    }
    const result = buildMacosGrokBuildPollResult({
      processes,
      previousRunningEvents: this.previousRunningEvents,
      env: this.env,
      nowIso: new Date(collectedAtMs).toISOString(),
    });
    const rawGrokBuildPresence = macosGrokBuildRawPresence(
      result.snapshot.classifiedProcesses,
    );
    const toolPresent = rawGrokBuildPresence.hostPresent;

    const reconciliation = await collectDaemonGrokBuildInactiveEvents(result.runningEvents, {
      daemonEventUrl: this.daemonEventUrl,
      fetchImpl: this.fetchImpl,
      env: this.env,
      tokenCache: this.tokenCache,
      nowIso: result.snapshot.collectedAt,
      logger: this.logger,
      rawGrokBuildPresence,
    });
    const daemonInactiveEvents = reconciliation.deliveryFailed
      ? []
      : reconciliation.events;
    if (!reconciliation.deliveryFailed) {
      for (const event of result.inactiveEvents) {
        if (!reconciliation.activeTaskKeys.has(eventKey(event))) {
          this.reportedEventStates.delete(eventKey(event));
        }
      }
    }
    const events = reconciliation.deliveryFailed
      ? result.runningEvents
      : [...result.runningEvents, ...daemonInactiveEvents];

    const reportableEvents = events.filter(event =>
      event.status === "inactive" || shouldReport(this.reportedEventStates, event, reconciliation.activeTaskKeys));
    const reportResults = reportableEvents.length > 0
      ? await reportMacosGrokBuildEvents(reportableEvents, {
        daemonEventUrl: this.daemonEventUrl,
        fetchImpl: this.fetchImpl,
        env: this.env,
        tokenCache: this.tokenCache,
      })
      : [];
    for (const result of reportResults) {
      if (result.ok) this.rememberReportedEvent(result.event);
    }
    const rejectedCount = reportResults.filter((row) => !row.ok && !row.staleConflict).length;
    if (rejectedCount > 0) {
      this.logger.error?.(`macOS Grok Build watcher daemon rejected ${rejectedCount} event(s)`);
    }
    let taskDeliveryFailed = false;
    const fastViewPoll = !reconciliation.deliveryFailed && await this.publishConversations({
      tasks: reconciliation.daemonCurrentTasks,
      retiring: new Set(daemonInactiveEvents.map(eventKey)), present: toolPresent,
      onDeliveryFailed: () => { taskDeliveryFailed = true; },
    });
    const deliveryFailed = reconciliation.deliveryFailed || rejectedCount > 0 || taskDeliveryFailed;
    if (!deliveryFailed) {
      this.previousRunningEvents = result.runningEvents;
    }
    const completed = {
      ...result,
      inactiveEvents: reconciliation.deliveryFailed
        ? []
        : uniqueEvents([
          ...result.inactiveEvents,
          ...daemonInactiveEvents,
        ]),
      events,
      reportResults,
      deliveryFailed,
    };
    if (!deliveryFailed) {
      return this.completeFullPoll(completed, {
        toolPresent,
        fastViewPoll,
        reportResults,
      });
    }
    return {
      ...completed,
      nextIntervalMs: this.intervalMs,
    };
  }

  rememberReportedEvent(event) {
    rememberReported(this.reportedEventStates, event);
  }

  completeFullPoll(result, { toolPresent, reportResults, fastViewPoll }) {
    // A Cursor process plus cwd proves only that the app is present. Cursor
    // hooks own execution semantics, so process evidence must never select the
    // five-second active tier or fabricate an AI-running state.
    const activeSession = false;
    const completed = {
      ...result,
      reportResults,
      activeSession,
      toolPresent,
      nextIntervalMs: fastViewPoll ? VIEW_POLL_INTERVAL_MS : grokBuildPollIntervalMs({
        activeSession,
        toolPresent,
        activeIntervalMs: this.intervalMs,
        idleIntervalMs: this.idleIntervalMs,
        absentIntervalMs: this.absentIntervalMs,
      }),
      deliveryFailed: false,
    };
    return completed;
  }

  async start({ signal, reportHealth } = {}) {
    let failures = 0;
    do {
      if (this.stopped || signal?.aborted) return;
      this.lastPollAt = this.nowMs();
      const servingWake = this.wakePending;
      const finishingWake = servingWake && this.wakeFollowupAt !== null
        && this.lastPollAt >= this.wakeFollowupAt;
      if (finishingWake) {
        // Consume before collection so a later workspaceOpen cannot be lost
        // behind a snapshot already taken by this final catch-up attempt.
        this.wakePending = false;
        this.wakeFollowupAt = null;
      }
      let delay = this.intervalMs;
      try {
        const result = await this.poll();
        if (result.deliveryFailed) {
          const next = evaluatePollFailure(failures, {
            computeBackoffDelayMs: step => grokBuildFailureBackoffMs(step, { baseMs: this.idleIntervalMs }),
          });
          failures = next.failures;
          if (next.shouldDegrade) reportHealth?.(false);
          delay = next.delayMs;
        } else {
          reportHealth?.(true);
          failures = 0;
          delay = result.nextIntervalMs;
          if (servingWake && !finishingWake) {
            if (this.wakeFollowupAt === null) {
              // A first wake may still see the shared broker's cached absence.
              // Keep one finite follow-up after its unchanged TTL; never clear
              // the broker or let a wake storm prolong this catch-up window.
              this.wakeFollowupAt = this.nowMs() + MACOS_PROCESS_SNAPSHOT_TTL_MS;
            }
          }
        }
      } catch (err) {
        const next = evaluatePollFailure(failures, {
          computeBackoffDelayMs: step => grokBuildFailureBackoffMs(step, { baseMs: this.idleIntervalMs }),
        });
        failures = next.failures;
        if (next.shouldDegrade) reportHealth?.(false);
        delay = next.delayMs;
        this.logger.error?.("macOS Grok Build watcher poll failed:", err);
      }
      if (finishingWake && failures > 0 && !this.wakePending) {
        this.wakePending = true;
        this.wakeFollowupAt = this.lastPollAt;
      }
      try {
        await this.waitForNextPoll(delay, signal, failures);
      } catch (err) {
        if (signal?.aborted) return;
        throw err;
      }
    } while (!this.stopped && !signal?.aborted);
  }
}

export function grokBuildPollIntervalMs({
  activeSession,
  toolPresent,
  activeIntervalMs = DEFAULT_INTERVAL_MS,
  idleIntervalMs = DEFAULT_IDLE_INTERVAL_MS,
  absentIntervalMs = DEFAULT_ABSENT_INTERVAL_MS,
} = {}) {
  return pollInterval(activeSession, toolPresent, { activeIntervalMs, idleIntervalMs, absentIntervalMs });
}

export function grokBuildFailureBackoffMs(failureCount, { baseMs, maxMs = MAX_FAILURE_BACKOFF_MS } = {}) {
  return failureBackoff(failureCount, baseMs, maxMs);
}

export async function collectMacosProcessRows({
  execFileImpl = execFile,
  allowNonDarwin = false,
  env = process.env,
  snapshot,
  cwdCache,
  nowMs = Date.now(),
  cwdRefreshMs = DEFAULT_PROCESS_CWD_REFRESH_MS,
  emptyCwdInitialRefreshMs = DEFAULT_EMPTY_CWD_INITIAL_REFRESH_MS,
  emptyCwdMaxRefreshMs = DEFAULT_EMPTY_CWD_MAX_REFRESH_MS,
} = {}) {
  if (process.platform !== "darwin" && !allowNonDarwin) {
    throw new Error("macOS Grok Build process collection requires a macOS host");
  }

  if (!Array.isArray(snapshot?.rows) || !Number.isFinite(snapshot.collectedAtMs)) {
    throw new TypeError(
      "macOS Grok Build process collection requires a structured process snapshot",
    );
  }
  const grokBuildRows = snapshot.rows.filter(row => classifyMacosGrokBuildProcess(row));
  if (grokBuildRows.length > MACOS_PROCESS_ROW_LIMIT) {
    throw new Error("macOS Grok Build process snapshot exceeded its bounded row limit");
  }
  if (grokBuildRows.length === 0) {
    cwdCache?.clear();
    return [];
  }

  const livePids = new Set(grokBuildRows.map((row) => row.pid));
  if (cwdCache) {
    for (const pid of cwdCache.keys()) {
      if (!livePids.has(pid)) cwdCache.delete(pid);
    }
  }

  const withCwd = [];
  for (const row of grokBuildRows) {
    if (isMacosGrokBuildDetachedWorker(row)) {
      // Keep raw liveness for independent Hook tasks, not its incidental cwd.
      cwdCache?.delete(row.pid);
      withCwd.push(row);
      continue;
    }
    const identity = macosProcessStartIdentity(row);
    const cached = cwdCache?.get(row.pid);
    const cacheAgeMs = Number(nowMs) - Number(cached?.checkedAtMs);
    const cacheRefreshMs = cached?.cwd
      ? positiveInteger(cwdRefreshMs, DEFAULT_PROCESS_CWD_REFRESH_MS)
      : emptyCwdRefreshMs(cached?.emptyChecks, {
        initialMs: emptyCwdInitialRefreshMs,
        maxMs: emptyCwdMaxRefreshMs,
      });
    if (
      identity
      && cached?.identity === identity
      && cached?.commandName === row.commandName
      && Number.isFinite(cacheAgeMs)
      && cacheAgeMs >= 0
      && cacheAgeMs < cacheRefreshMs
    ) {
      if (cached.cwd) withCwd.push({ ...row, cwd: cached.cwd });
      continue;
    }

    const classification = classifyMacosGrokBuildProcess(row);
    const cwd = row.cwd || (
      classification?.family === "grok-build-extension-host"
        ? await readMacosGrokBuildExtensionHostWorkspace(row.pid, execFileImpl, env)
        : await readMacosProcessCwd(row.pid, execFileImpl, env)
    );
    if (identity && cwdCache) {
      const sameIdentityEmptyChecks = cached?.identity === identity
        ? positiveInteger(cached.emptyChecks, 0)
        : 0;
      setBoundedMapValue(
        cwdCache,
        row.pid,
        {
          identity,
          checkedAtMs: Number(nowMs),
          commandName: row.commandName,
          cwd,
          emptyChecks: cwd ? 0 : sameIdentityEmptyChecks + 1,
        },
        MACOS_PROCESS_CWD_CACHE_LIMIT,
      );
    } else {
      cwdCache?.delete(row.pid);
    }
    if (!cwd) continue;
    withCwd.push({
      ...row,
      cwd,
    });
  }
  return withCwd;
}

export function emptyCwdRefreshMs(
  emptyChecksValue,
  {
    initialMs = DEFAULT_EMPTY_CWD_INITIAL_REFRESH_MS,
    maxMs = DEFAULT_EMPTY_CWD_MAX_REFRESH_MS,
  } = {},
) {
  const initial = positiveInteger(
    initialMs,
    DEFAULT_EMPTY_CWD_INITIAL_REFRESH_MS,
  );
  const maximum = Math.max(
    initial,
    positiveInteger(maxMs, DEFAULT_EMPTY_CWD_MAX_REFRESH_MS),
  );
  let delay = Math.min(initial, maximum);
  let remainingDoublings = Math.max(
    0,
    positiveInteger(emptyChecksValue, 1) - 1,
  );
  while (remainingDoublings > 0 && delay < maximum) {
    delay = Math.min(maximum, delay * 2);
    remainingDoublings -= 1;
  }
  return delay;
}

function macosGrokBuildRawPresence(classifiedProcesses = []) {
  const exactTaskIds = new Set();
  const detachedWorkerTaskIds = new Set();
  let hostPresent = false;
  let detachedWorkerPresent = false;
  let ambiguousIdentity = false;
  for (const process of classifiedProcesses) {
    const detached = isMacosGrokBuildDetachedWorker(process);
    if (detached) detachedWorkerPresent = true;
    else hostPresent = true;
    const pid = Number(process?.pid);
    const startIdentity = boundedText(process?.startIdentity, 64);
    if (!Number.isInteger(pid) || pid <= 0 || !startIdentity) {
      ambiguousIdentity = true;
      continue;
    }
    const taskId = macosGrokBuildProcessTaskId(pid, startIdentity);
    if (taskId) exactTaskIds.add(taskId);
    if (taskId && detached) detachedWorkerTaskIds.add(taskId);
  }
  return {
    present: hostPresent || detachedWorkerPresent,
    hostPresent,
    detachedWorkerPresent,
    ambiguousIdentity,
    exactTaskIds,
    detachedWorkerTaskIds,
  };
}

export function macosGrokBuildProcessTaskId(pidValue, startIdentityValue) {
  const pid = Number(pidValue);
  const startIdentity = boundedText(startIdentityValue, 64);
  if (!Number.isInteger(pid) || pid <= 0 || !startIdentity) return null;
  const token = createHash("sha256")
    .update(`coding-lights/macos-grok-build-process/v1\0${pid}\0${startIdentity}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${GROK_BUILD_PROCESS_TASK_PREFIX}${pid}-${token}`;
}

export function classifyMacosGrokBuildProcess(processRow) {
  const commandName = String(
    processRow?.commandName || processRow?.comm || processRow?.name || "",
  ).trim();
  if (!commandName) return null;
  const executable = executableName(commandName);
  if (executable === "cursor-agent") {
    return { agent: "grok-build", family: "grok-build-agent", confidence: "candidate" };
  }
  if (executable === "cursor" || executable === "grok-build") {
    return { agent: "grok-build", family: "grok-build-desktop-or-cli", confidence: "candidate" };
  }
  const extensionHost =
    /^Cursor Helper \(Plugin\): extension-host(?: \([a-z][a-z0-9-]{0,31}\))? .{1,256} \[[1-9][0-9]*-[1-9][0-9]*\]$/u
      .test(commandName);
  if (extensionHost) {
    // Cursor changes the optional role label between releases and surfaces.
    // The title only selects a bounded extension-host candidate; project
    // identity still comes exclusively from the verified process's current
    // kernel-reported workspace marker below.
    return {
      agent: "grok-build",
      family: "grok-build-extension-host",
      confidence: "candidate",
    };
  }
  return null;
}

export function buildMacosGrokBuildSnapshot({ processes = [], env = process.env, nowIso = new Date().toISOString() } = {}) {
  const classifiedProcesses = [];
  for (const processRow of processes) {
    const match = classifyMacosGrokBuildProcess(processRow);
    if (!match) continue;
    if (classifiedProcesses.length >= MACOS_PROCESS_ROW_LIMIT) {
      throw new Error("macOS Grok Build process snapshot exceeded its bounded row limit");
    }
    classifiedProcesses.push({
      ...match,
      pid: processRow.pid ?? processRow.ProcessId ?? null,
      startIdentity: boundedText(processRow.startIdentity, 64),
      name: boundedText(
        processRow.commandName ?? processRow.name,
        MACOS_PROCESS_NAME_MAX_CHARS,
      ),
      terminalTty: boundedText(processRow.terminalTty, 64),
      projectPath: extractMacosProjectPath(processRow, env) ?? "",
      ...(processRow.orchestratorAgent && processRow.delegationOrigin
        ? {
          orchestratorAgent: processRow.orchestratorAgent,
          delegationOrigin: processRow.delegationOrigin,
        }
        : {}),
    });
  }

  return {
    platform: "macos",
    collectedAt: nowIso,
    processSummary: summarizeClassifiedProcesses(classifiedProcesses),
    classifiedProcesses,
  };
}

export function buildMacosGrokBuildEvents(snapshotOrOptions = {}) {
  const snapshot = isMacosGrokBuildSnapshot(snapshotOrOptions)
    ? snapshotOrOptions
    : buildMacosGrokBuildSnapshot(snapshotOrOptions);
  const events = [];
  const seenProjectPaths = new Set();

  const projectProcesses = [...(snapshot.classifiedProcesses || [])].sort((left, right) => (
    Number(isMacosGrokBuildApplicationMain(right, snapshotOrOptions.env) || right.family === "grok-build-extension-host")
    - Number(isMacosGrokBuildApplicationMain(left, snapshotOrOptions.env) || left.family === "grok-build-extension-host")
  ));
  for (const process of projectProcesses) {
    if (!isMacosGrokBuildApplicationMain(process, snapshotOrOptions.env)) continue;
    if (normalizeMacosProjectPath(process.projectPath || "")) continue;
    const pid = process.pid ?? "";
    const taskId = macosGrokBuildProcessTaskId(pid, process.startIdentity);
    if (!taskId) continue;
    events.push({
      project_id: GROK_BUILD_APPLICATION_PRESENCE_PROJECT_ID,
      project_name: "Grok Build",
      agent: "grok-build",
      task_id: taskId,
      status: "idle",
      message: "Grok Build 已打开",
      cwd: "",
      source: GROK_BUILD_WATCHER_SOURCE,
      client_surface: "desktop",
      platform: "macos",
      timestamp: snapshot.collectedAt,
    });
  }

  const seenDelegatedTaskIds = new Set();
  for (const process of projectProcesses) {
    if (isMacosGrokBuildDetachedWorker(process)) continue;
    const projectPath = normalizeMacosProjectPath(process.projectPath || "");
    if (!projectPath) continue;
    const projectIdentity = resolveProjectIdentity(projectPath, { platform: "darwin" });
    if (!projectIdentity) continue;
    const isDelegatedGrokBuildAgent = process.family === "grok-build-agent"
      && Boolean(process.orchestratorAgent)
      && process.delegationOrigin === "agent_executor";
    const pid = process.pid ?? "";
    const taskId = macosGrokBuildProcessTaskId(pid, process.startIdentity);
    if (!taskId) continue;
    if (isDelegatedGrokBuildAgent) {
      if (seenDelegatedTaskIds.has(taskId)) continue;
      seenDelegatedTaskIds.add(taskId);
    } else {
      if (seenProjectPaths.has(projectIdentity.canonicalPath)) continue;
      seenProjectPaths.add(projectIdentity.canonicalPath);
    }

    const projectName = projectIdentity.projectName;
    events.push({
      project_id: projectIdentity.projectId,
      project_name: projectName,
      agent: "grok-build",
      task_id: taskId,
      status: "idle",
      message: "Grok Build macOS 已打开",
      cwd: projectIdentity.projectPath,
      source: GROK_BUILD_WATCHER_SOURCE,
      client_surface: process.family === "grok-build-agent" && !isDelegatedGrokBuildAgent && macosGrokBuildTerminalTty(process.terminalTty) ? "terminal"
        : isMacosGrokBuildApplicationMain(process, snapshotOrOptions.env)
          || process.family === "grok-build-extension-host" ? "desktop" : "unknown",
      platform: "macos",
      timestamp: snapshot.collectedAt,
      ...(isDelegatedGrokBuildAgent
        ? {
          orchestrator_agent: process.orchestratorAgent,
          delegation_origin: process.delegationOrigin,
        }
        : {}),
    });
  }

  return events;
}

function macosGrokBuildTerminalTty(value) {
  return /^(?:\/dev\/)?ttys\d{1,6}$/u.test(String(value || ""));
}

function isMacosGrokBuildDetachedWorker(process) {
  const name = String(process?.commandName || process?.name || "");
  return name.startsWith("/")
    && name.endsWith("/Library/Application Support/Cursor/User/globalStorage/anysphere.cursor-agent-worker/agent-cli/.local/bin/cursor-agent")
    && !macosGrokBuildTerminalTty(process?.terminalTty);
}

function isMacosGrokBuildApplicationMain(process, env = process?.env ?? globalThis.process?.env ?? {}) {
  if (process?.family !== "grok-build-desktop-or-cli") return false;
  const home = normalizeMacosProjectPath(env?.HOME || os.homedir());
  const name = normalizeMacosProjectPath(process?.name || "");
  return name === "/Applications/Cursor.app/Contents/MacOS/Cursor"
    || name === "/Applications/Grok Build.app/Contents/MacOS/Cursor"
    || name === path.join(home, "Applications/Cursor.app/Contents/MacOS/Cursor")
    || name === path.join(home, "Applications/Grok Build.app/Contents/MacOS/Cursor");
}

export function buildMacosGrokBuildPollResult({
  processes = [],
  previousRunningEvents = [],
  env = process.env,
  nowIso = new Date().toISOString(),
} = {}) {
  const snapshot = buildMacosGrokBuildSnapshot({ processes, env, nowIso });
  const runningEvents = buildMacosGrokBuildEvents(snapshot);
  const runningKeys = new Set(runningEvents.map(eventKey));
  const inactiveEvents = [];

  for (const previous of previousRunningEvents.slice(0, MACOS_PROCESS_ROW_LIMIT)) {
    if (runningKeys.has(eventKey(previous))) continue;
    inactiveEvents.push({
      ...previous,
      status: "inactive",
      message: "Grok Build macOS 会话已结束",
      timestamp: nowIso,
    });
  }

  return {
    snapshot,
    runningEvents,
    inactiveEvents,
    events: [...runningEvents, ...inactiveEvents],
  };
}

export async function reportMacosGrokBuildEvents(events, options = {}) {
  const client = createWatcherClient({ daemonEventUrl: DEFAULT_DAEMON_EVENT_URL, ...options });
  const results = [];
  for (const event of events) {
    results.push(await reportWatcherEvent(client, event, { includeData: true }));
  }
  return results;
}

async function collectDaemonGrokBuildInactiveEvents(currentEvents, options) {
  const { rawGrokBuildPresence: presence, logger } = options;
  const currentKeys = new Set(currentEvents.map(eventKey));
  try {
    const { events, activeTaskKeys, projects } = await reconcileProcesses(options, {
      lease: "grok-build-macos", platform: "macos", source: GROK_BUILD_WATCHER_SOURCE,
      looksOwned: macosGrokBuildTaskLooksOwned,
      taskKind: macosGrokBuildReconciliationTaskKind,
      endedMessage: () => "Grok Build macOS 会话已结束",
      ignoreInactive: true,
      ownsAcknowledgement(row) {
        if (row?.platform === "windows" || String(row?.agent || "").toLowerCase() !== "grok-build") return false;
        if (row.agent !== "grok-build" || row.platform !== "macos"
          || (row.host !== undefined && row.host !== "direct")) {
          throw new Error("Invalid macOS Grok Build acknowledgement owner");
        }
        return true;
      },
      keep(row, kind, key) {
        if (kind === "acknowledgement") return presence.hostPresent;
        if (kind === "hook") {
          return presence.hostPresent || (presence.detachedWorkerPresent
            && DETACHED_WORKER_PRESERVED_HOOK_STATUSES.has(String(row.current_status || "").toLowerCase()));
        }
        return !presence.detachedWorkerTaskIds.has(row.task_id)
          && (currentKeys.has(key) || presence.exactTaskIds.has(row.task_id) || presence.ambiguousIdentity);
      },
    });
    return {
      events, activeTaskKeys, deliveryFailed: false,
      daemonCurrentTasks: projects.flatMap(project => project?.tasks ?? []),
    };
  } catch (err) {
    logger.warn?.("macOS Grok Build watcher could not reconcile daemon Grok Build tasks:", err);
    return { events: [], deliveryFailed: true, activeTaskKeys: null };
  }
}

function macosGrokBuildReconciliationTaskKind(task) {
  if (task?.host !== undefined && task.host !== "direct") return null;
  if (task?.platform !== "macos") return null;
  if (task?.agent !== "grok-build") return null;
  const { source, task_id: taskId } = task;
  if (typeof taskId !== "string") return null;
  const processMatch = GROK_BUILD_PROCESS_TASK_PATTERN.exec(taskId);
  if (
    source === GROK_BUILD_WATCHER_SOURCE
    && processMatch
    && Number.isSafeInteger(Number(processMatch[1]))
  ) {
    return "process";
  }
  if (isGrokBuildHookTask(task)) return "hook";
  if (isGrokBuildWorkspace(task)) return "workspace";
  return null;
}

function macosGrokBuildTaskLooksOwned(task) {
  const agent = String(task?.agent || "").toLowerCase();
  const platform = String(task?.platform || "").toLowerCase();
  const source = String(task?.source || "").toLowerCase();
  const taskId = String(task?.task_id || "");
  const macosSpecific = source === GROK_BUILD_WATCHER_SOURCE
    || taskId.startsWith(GROK_BUILD_PROCESS_TASK_PREFIX);
  if (macosSpecific) return true;
  if (platform === "windows") return false;
  return (
    (agent === "grok-build" && platform === "macos")
    || source.startsWith("grok_build_hook_")
    || taskId.startsWith(GROK_BUILD_HOOK_TASK_PREFIX)
    || source === GROK_BUILD_WORKSPACE_SOURCE
    || taskId.startsWith(GROK_BUILD_WORKSPACE_TASK_PREFIX)
  );
}

export function extractMacosProjectPath(processRow, env = process.env) {
  const directPath = firstString(
    processRow?.cwd,
    processRow?.Cwd,
    processRow?.workingDirectory,
    processRow?.WorkingDirectory,
  );
  const projectPath = normalizeMacosProjectPath(directPath);
  return projectPath && isLikelyMacosProjectPath(projectPath, env)
    ? projectPath
    : null;
}

function summarizeClassifiedProcesses(classifiedProcesses) {
  const counts = new Map();
  for (const item of classifiedProcesses) {
    const key = `${item.agent}:${item.family}:${item.confidence}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return [...counts.entries()].map(([key, count]) => {
    const [agent, family, confidence] = key.split(":");
    return { agent, family, confidence, count };
  });
}

function isMacosGrokBuildSnapshot(value) {
  return value?.platform === "macos" && Array.isArray(value?.classifiedProcesses);
}

function isLikelyMacosProjectPath(projectPath, env = process.env) {
  if (!path.isAbsolute(projectPath)) return false;

  const normalized = normalizeMacosProjectPath(projectPath);
  const lower = normalized.toLowerCase();
  const home = normalizeMacosProjectPath(env.HOME || os.homedir());
  const lowerHome = home.toLowerCase();
  if (!normalized || normalized === "/" || normalized === home) return false;

  const excludedPrefixes = [
    "/applications/",
    "/system/",
    "/library/",
    "/usr/",
    "/bin/",
    "/sbin/",
    "/private/var/folders/",
    "/var/folders/",
    "/opt/homebrew/",
  ];
  if (lowerHome) {
    excludedPrefixes.push(
      `${lowerHome}/library/`,
      `${lowerHome}/.cursor/`,
      `${lowerHome}/.npm/`,
    );
  }

  return !excludedPrefixes.some((prefix) => lower.startsWith(prefix));
}

function executableName(token) {
  return path.basename(stripArgQuotes(token)).toLowerCase().replace(/\.(?:js|mjs|cjs|cmd|exe)$/, "");
}

function stripArgQuotes(value) {
  return String(value || "").replace(/^["'](.+)["']$/, "$1").trim();
}

function normalizeMacosProjectPath(value) {
  const stripped = stripArgQuotes(String(value || "").trim());
  if (!stripped) return "";
  return path.normalize(stripped);
}

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.trim()) || "";
}

async function readMacosProcessCwd(pid, execFileImpl = execFile, env = process.env) {
  if (!pid) throw new Error("macOS Grok Build process identity is unavailable");
  const stdout = await execFileText(
    execFileImpl,
    requiredPlatformCommand(env, "CODING_LIGHT_LSOF_BIN"),
    ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
    { maxBuffer: MACOS_LSOF_OUTPUT_MAX_BYTES },
  );
  const line = stdout.split("\n").find((value) => value.startsWith("n"));
  const cwd = normalizeMacosProjectPath(line?.slice(1) || "");
  if (!cwd || !path.isAbsolute(cwd)) {
    throw new Error("macOS Grok Build cwd collection failed closed");
  }
  return cwd;
}

async function readMacosGrokBuildExtensionHostWorkspace(
  pid,
  execFileImpl = execFile,
  env = process.env,
) {
  if (!pid) throw new Error("macOS Grok Build process identity is unavailable");
  const stdout = await execFileText(
    execFileImpl,
    requiredPlatformCommand(env, "CODING_LIGHT_LSOF_BIN"),
    ["-a", "-p", String(pid), "-Fn"],
    { maxBuffer: MACOS_LSOF_OUTPUT_MAX_BYTES },
  );
  const home = normalizeMacosProjectPath(env.HOME || os.homedir());
  const expectedExecutables = new Set([
    "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
    "/Applications/Grok Build.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
    path.join(
      home,
      "Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
    ),
    path.join(
      home,
      "Applications/Grok Build.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
    ),
  ]);
  let descriptor = "";
  let executableMatched = false;
  const workspaceRoots = new Set();
  for (const line of stdout.split("\n")) {
    if (line.startsWith("f")) {
      descriptor = line.slice(1);
      continue;
    }
    if (!line.startsWith("n")) continue;
    const value = normalizeMacosProjectPath(line.slice(1));
    if (descriptor === "txt" && expectedExecutables.has(value)) {
      executableMatched = true;
    }
    if (descriptor === "cwd" || descriptor === "txt") continue;
    const marker = /^(.*)\/\.git\/cursor\/crepe\/[0-9a-f]{40}\/(?:index|postings)\.bin$/u
      .exec(value);
    const workspaceRoot = normalizeMacosProjectPath(marker?.[1] || "");
    if (workspaceRoot && path.isAbsolute(workspaceRoot)) {
      workspaceRoots.add(workspaceRoot);
    }
  }
  if (!executableMatched) {
    throw new Error("macOS Grok Build extension-host identity failed closed");
  }
  if (workspaceRoots.size > 1) {
    throw new Error("macOS Grok Build extension-host workspace identity is ambiguous");
  }
  return workspaceRoots.values().next().value || "";
}

function macosProcessStartIdentity(row) {
  const pid = Number(row?.pid);
  const startedAt = boundedText(row?.startIdentity, 64);
  if (!Number.isInteger(pid) || pid <= 0 || !startedAt) return "";
  return `${pid}:${startedAt}`;
}

function setBoundedMapValue(mapping, key, value, limit) {
  mapping.delete(key);
  mapping.set(key, value);
  while (mapping.size > limit) {
    mapping.delete(mapping.keys().next().value);
  }
}

function boundedText(value, maxChars) {
  return String(value || "").trim().slice(0, maxChars);
}

function execFileText(
  execFileImpl,
  command,
  args,
  {
    timeoutMs = MACOS_PROCESS_QUERY_TIMEOUT_MS,
    maxBuffer = MACOS_LSOF_OUTPUT_MAX_BYTES,
  } = {},
) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, { timeout: timeoutMs, maxBuffer }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}
