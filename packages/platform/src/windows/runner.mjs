#!/usr/bin/env node
import { execFile } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  WINDOWS_CURRENT_EVENT_LIMIT,
  WINDOWS_PROCESS_SNAPSHOT_LIMIT,
  WINDOWS_WATCHER_SOURCE,
  buildWindowsWatcherEvents,
  buildWindowsWatcherSnapshot,
  createDaemonAccessTokenCache,
  directLoopbackFetch,
  reportWindowsWatcherEvents,
} from "./index.mjs";
import { positiveInteger } from "../shared/daemon-loopback.mjs";
import {
  eventKey,
  failureBackoff, pollInterval, reconcileProcesses, rememberReported, shouldReport, uniqueEvents,
} from "../shared/process-watcher.mjs";
import { isGrokBuildHookTask, isGrokBuildWorkspace } from "../shared/grok-build-task.mjs";

const DEFAULT_ACTIVE_INTERVAL_MS = 5_000;
const DEFAULT_IDLE_INTERVAL_MS = 15_000;
const DEFAULT_ABSENT_INTERVAL_MS = 60_000;
const DEFAULT_FAILURE_BASE_MS = 15_000;
const MIN_INTERVAL_OVERRIDE_MS = 2_500;
const WINDOWS_PROCESS_QUERY_TIMEOUT_MS = 10_000;
const WINDOWS_PROCESS_QUERY_MAX_BYTES = 1024 * 1024;
const WINDOWS_PROCESS_ROW_LIMIT = 64;
const WINDOWS_PROCESS_IDENTITY_ROW_LIMIT = 256;
const WINDOWS_PROCESS_PATH_MAX_CHARS = 1024;
const WINDOWS_PROCESS_IDENTITY_NAMES = new Set([
  "claude.exe",
  "codex.exe",
  "cursor-agent.exe",
  "cursor.exe",
]);
const WINDOWS_CREATION_IDENTITY_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,7})?Z$/u;
const DEFAULT_DAEMON_REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_DAEMON_EVENT_URL = "http://127.0.0.1:18765/event";
const DEFAULT_FULL_PROCESS_REFRESH_MS = 300_000;
const MAX_WINDOWS_EVENT_MERGE_INPUTS =
  WINDOWS_CURRENT_EVENT_LIMIT + WINDOWS_PROCESS_SNAPSHOT_LIMIT;
const CLAUDE_HOOK_SOURCES = new Set([
  "claude_code_notification_hook",
  "claude_code_post_tool_use_failure_hook",
  "claude_code_post_tool_use_hook",
  "claude_code_session_end_hook",
  "claude_code_stop_failure_hook",
  "claude_code_stop_hook",
  "claude_code_user_prompt_submit_hook",
]);
const WINDOWS_AGENTS = new Set(["claude-code", "codex-desktop", "grok-build"]);
const SILENT_LOGGER = Object.freeze({
  error() {},
  warn() {},
});

export const WINDOWS_PROCESS_QUERY_SCRIPT = `
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$Rows = @(
  Get-CimInstance -ClassName Win32_Process -Filter "Name = 'codex.exe' OR Name = 'claude.exe' OR Name = 'cursor.exe' OR Name = 'cursor-agent.exe'" |
    Select-Object -First 65 |
    ForEach-Object {
      $ExecutablePath = [string]$_.ExecutablePath
      $CreationIdentity = if ($null -eq $_.CreationDate) {
        ""
      } else {
        $_.CreationDate.ToUniversalTime().ToString(
          "O",
          [Globalization.CultureInfo]::InvariantCulture
        )
      }
      [PSCustomObject]@{
        pid = $_.ProcessId
        name = [string]$_.Name
        path = $ExecutablePath.Substring(0, [Math]::Min($ExecutablePath.Length, 1024))
        creation_identity = $CreationIdentity
      }
    }
)
$Overflow = $Rows.Count -gt 64
$BoundedRows = @($Rows | Select-Object -First 64)
[PSCustomObject]@{
  overflow = $Overflow
  rows = $BoundedRows
} | ConvertTo-Json -Compress -Depth 4
`.trim();

export class WindowsWatcherRunner {
  constructor({
    intervalMs,
    activeIntervalMs = DEFAULT_ACTIVE_INTERVAL_MS,
    idleIntervalMs = DEFAULT_IDLE_INTERVAL_MS,
    absentIntervalMs = DEFAULT_ABSENT_INTERVAL_MS,
    failureBaseMs = DEFAULT_FAILURE_BASE_MS,
    env = process.env,
    dryRun = false,
    fetchImpl = directLoopbackFetch,
    daemonEventUrl,
    collectProcesses = collectWindowsProcessSnapshot,
    collectProcessIdentity,
    reconcileDaemonTasks = collectDaemonWindowsInactiveEvents,
    nowIso = () => new Date().toISOString(),
    nowMs = () => Date.now(),
    fullProcessRefreshMs = DEFAULT_FULL_PROCESS_REFRESH_MS,
    onDryRun = defaultDryRunOutput,
    logger = SILENT_LOGGER,
    sleepImpl = (delay, signal) => sleep(delay, undefined, { signal }),
    tokenCache = createDaemonAccessTokenCache(),
  } = {}) {
    this.intervalOverrideMs = optionalPollingInterval(
      intervalMs ?? env.CODING_LIGHT_WINDOWS_WATCHER_INTERVAL_MS,
      "Windows watcher interval override",
    );
    this.activeIntervalMs = positiveInteger(activeIntervalMs, DEFAULT_ACTIVE_INTERVAL_MS);
    this.idleIntervalMs = positiveInteger(idleIntervalMs, DEFAULT_IDLE_INTERVAL_MS);
    this.absentIntervalMs = positiveInteger(absentIntervalMs, DEFAULT_ABSENT_INTERVAL_MS);
    this.failureBaseMs = Math.max(
      DEFAULT_FAILURE_BASE_MS,
      positiveInteger(failureBaseMs, DEFAULT_FAILURE_BASE_MS),
    );
    this.env = env;
    this.dryRun = dryRun;
    this.fetchImpl = fetchImpl;
    this.daemonEventUrl = daemonEventUrl
      ?? env.CODING_LIGHT_DAEMON_EVENT_URL
      ?? DEFAULT_DAEMON_EVENT_URL;
    this.collectProcesses = collectProcesses;
    this.collectProcessIdentity = collectProcessIdentity
      ?? (collectProcesses === collectWindowsProcessSnapshot
        ? collectWindowsProcessIdentity
        : null);
    this.reconcileDaemonTasks = reconcileDaemonTasks;
    this.nowIso = nowIso;
    this.nowMs = nowMs;
    this.fullProcessRefreshMs = positiveInteger(
      fullProcessRefreshMs,
      DEFAULT_FULL_PROCESS_REFRESH_MS,
    );
    this.onDryRun = onDryRun;
    this.logger = logger;
    this.tokenCache = tokenCache;
    this.sleepImpl = sleepImpl;
    this.previousRunningEvents = [];
    this.pollInFlight = null;
    this.startInFlight = null;
    this.cachedProcessSnapshot = null;
    this.processIdentitySignature = null;
    this.nextFullProcessRefreshAtMs = 0;
    this.reportedEventStates = new Map();
    this.stopController = new AbortController();
    this.stopped = false;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.stopController.abort(new Error("Windows watcher stopped"));
  }

  async poll({ signal } = {}) {
    if (this.pollInFlight) return this.pollInFlight;
    const pollSignal = combineAbortSignals(this.stopController.signal, signal);
    pollSignal.throwIfAborted();
    const operation = this.pollOnce({ signal: pollSignal });
    this.pollInFlight = operation;
    try {
      return await operation;
    } finally {
      if (this.pollInFlight === operation) this.pollInFlight = null;
    }
  }

  async pollOnce({ signal } = {}) {
    const checkedAtMs = this.nowMs();
    const nowIso = this.nowIso();
    const processSnapshot = await this.collectCurrentProcesses({ signal, checkedAtMs });
    const result = buildWindowsWatcherPollResult({
      processes: processSnapshot?.processes,
      overflow: processSnapshot?.overflow,
      identityUnavailable: processSnapshot === null,
      previousRunningEvents: this.previousRunningEvents,
      env: this.env,
      nowIso,
    });

    if (this.dryRun || !result.collectionComplete) {
      if (this.dryRun) this.onDryRun(result);
      if (result.collectionComplete) this.previousRunningEvents = result.runningEvents;
      return this.completePoll(result, {
        reportResults: [],
        deliveryFailed: !result.collectionComplete,
        failureReason: result.collectionComplete ? null : processSnapshot === null
          ? "Windows process identity unavailable"
          : "Windows process snapshot exceeded its safety bound",
      });
    }

    const reconciliation = await this.reconcileDaemonTasks(result.runningEvents, {
      daemonEventUrl: this.daemonEventUrl,
      fetchImpl: this.fetchImpl,
      env: this.env,
      tokenCache: this.tokenCache,
      nowIso: result.snapshot.collectedAt,
      logger: this.logger,
      signal,
      rawProcesses: result.snapshot.classifiedProcesses,
    });
    // A local disappearance is a hint only. Only the daemon can bind an exit
    // to the current generation after checking all the evidence.
    const daemonInactiveEvents = reconciliation.deliveryFailed ? [] : reconciliation.events;
    const daemonActiveTaskKeys = reconciliation.activeTaskKeys ?? null;
    const events = uniqueWindowsEvents([...result.runningEvents, ...daemonInactiveEvents]);
    const reportableEvents = events.filter((event) => (
      shouldReport(this.reportedEventStates, event, daemonActiveTaskKeys)
    ));
    const reportResults = reportableEvents.length > 0
      ? await reportWindowsWatcherEvents(reportableEvents, {
        daemonEventUrl: this.daemonEventUrl,
        fetchImpl: this.fetchImpl,
        env: this.env,
        tokenCache: this.tokenCache,
        signal,
      })
      : [];
    const rejectedCount = reportResults.filter(windowsDeliveryFailed).length;
    if (rejectedCount > 0) {
      this.logger.error?.(`windows watcher daemon rejected ${rejectedCount} event(s)`);
    }
    const deliveryFailed = reconciliation.deliveryFailed || rejectedCount > 0;
    if (!deliveryFailed) {
      for (const reportResult of reportResults) {
        if (reportResult.ok) this.rememberReportedEvent(reportResult.event);
      }
      if (daemonActiveTaskKeys !== null) {
        for (const event of result.inactiveEvents) {
          const key = eventKey(event);
          if (!daemonActiveTaskKeys.has(key)) this.reportedEventStates.delete(key);
        }
      }
      this.previousRunningEvents = result.runningEvents;
    }
    return this.completePoll({
      ...result,
      inactiveEvents: reconciliation.deliveryFailed
        ? []
        : uniqueWindowsEvents([...result.inactiveEvents, ...daemonInactiveEvents]),
      events,
    }, {
      reportResults,
      deliveryFailed,
      failureReason: deliveryFailed
        ? "Windows watcher delivery or reconciliation failed"
        : null,
    });
  }

  async collectCurrentProcesses({ signal, checkedAtMs }) {
    if (typeof this.collectProcessIdentity !== "function") {
      return normalizeCollectedProcessSnapshot(
        await this.collectProcesses({ env: this.env, signal }),
      );
    }

    let identity = null;
    try {
      identity = await this.collectProcessIdentity({ env: this.env, signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      // Wait for the normal health refresh instead of launching WMI on every failure.
    }

    const observedIdentitySignature = identity === null
      ? null
      : `${identity.overflow === true ? "overflow" : "complete"}:${identity.signature}`;
    const refreshRequired = (
      this.cachedProcessSnapshot === null
      || (
        observedIdentitySignature !== null
        && observedIdentitySignature !== this.processIdentitySignature
      )
      || checkedAtMs >= this.nextFullProcessRefreshAtMs
    );
    if (!refreshRequired) {
      // An unchanged identity confirms the cache. Missing evidence cannot prove absence.
      return !identity || identity.overflow ? null : this.cachedProcessSnapshot;
    }

    const processSnapshot = normalizeCollectedProcessSnapshot(
      await this.collectProcesses({ env: this.env, signal }),
    );
    this.cachedProcessSnapshot = processSnapshot;
    this.processIdentitySignature = observedIdentitySignature;
    this.nextFullProcessRefreshAtMs = checkedAtMs + this.fullProcessRefreshMs;
    return this.cachedProcessSnapshot;
  }

  rememberReportedEvent(event) {
    rememberReported(this.reportedEventStates, event);
  }

  completePoll(result, { reportResults, deliveryFailed, failureReason = null }) {
    // Win32_Process plus a structured cwd-like field proves only that the tool is present.
    // Windows has no structured execution signal yet, so it must never select the
    // five-second active tier from process evidence alone.
    const activeSession = false;
    const toolPresent = (result.snapshot.classifiedProcesses || []).length > 0;
    return {
      ...result,
      reportResults,
      deliveryFailed,
      failureReason,
      activeSession,
      toolPresent,
      nextIntervalMs: windowsPollIntervalMs({
        activeSession,
        toolPresent,
        activeIntervalMs: this.activeIntervalMs,
        idleIntervalMs: this.idleIntervalMs,
        absentIntervalMs: this.absentIntervalMs,
        intervalOverrideMs: this.intervalOverrideMs,
      }),
    };
  }

  start({ once = false, signal } = {}) {
    if (this.startInFlight) return this.startInFlight;
    if (this.stopped || signal?.aborted) return Promise.resolve();

    const runSignal = combineAbortSignals(this.stopController.signal, signal);
    const operation = this.runLoop({ once, signal: runSignal });
    const tracked = operation.finally(() => {
      if (this.startInFlight === tracked) this.startInFlight = null;
    });
    this.startInFlight = tracked;
    return tracked;
  }

  async runLoop({ once = false, signal } = {}) {
    let failures = 0;
    while (!this.stopped && !signal?.aborted) {
      let delay = this.intervalOverrideMs ?? this.activeIntervalMs;
      try {
        const result = await this.poll({ signal });
        if (result.deliveryFailed) {
          if (once) {
            throw new Error(
              result.failureReason || "Windows watcher one-shot poll failed",
            );
          }
          failures += 1;
          delay = this.failureDelayMs(failures);
        } else {
          failures = 0;
          delay = result.nextIntervalMs;
        }
      } catch (err) {
        if (this.stopped || signal?.aborted) return;
        if (once) throw err;
        failures += 1;
        delay = this.failureDelayMs(failures);
        this.logger.error?.("windows watcher poll failed:", err);
      }
      if (once) return;
      if (this.stopped || signal?.aborted) return;
      try {
        await this.sleepImpl(delay, signal);
      } catch (err) {
        if (signal?.aborted) return;
        throw err;
      }
    }
  }

  failureDelayMs(failureCount) {
    return windowsFailureBackoffMs(failureCount, { baseMs: this.failureBaseMs });
  }
}

export function windowsPollIntervalMs({
  activeSession,
  toolPresent,
  activeIntervalMs = DEFAULT_ACTIVE_INTERVAL_MS,
  idleIntervalMs = DEFAULT_IDLE_INTERVAL_MS,
  absentIntervalMs = DEFAULT_ABSENT_INTERVAL_MS,
  intervalOverrideMs = null,
} = {}) {
  const override = optionalPollingInterval(intervalOverrideMs, "Windows watcher interval override");
  return pollInterval(activeSession, toolPresent, { activeIntervalMs, idleIntervalMs, absentIntervalMs }, override);
}

export function windowsFailureBackoffMs(failureCount, { baseMs } = {}) {
  return failureBackoff(failureCount, baseMs);
}

const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[A-Za-z]:\\/u;

function isWindowsDriveAbsolutePath(value) {
  return typeof value === "string"
    && WINDOWS_DRIVE_ABSOLUTE_PATH.test(value)
    && !value.includes("\0")
    && !/[\r\n]/u.test(value);
}

function defaultWindowsSystemRoot(env = process.env) {
  const root = env?.SystemRoot || env?.SYSTEMROOT || "C:\\Windows";
  return isWindowsDriveAbsolutePath(root) ? root : "C:\\Windows";
}

export function defaultWindowsPowerShellBin(env = process.env) {
  return path.win32.join(defaultWindowsSystemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function defaultWindowsTasklistBin(env = process.env) {
  return path.win32.join(defaultWindowsSystemRoot(env), "System32", "tasklist.exe");
}

export async function collectWindowsProcessSnapshot({
  execFileImpl = execFile,
  env = process.env,
  powershell = env.CODING_LIGHT_POWERSHELL_BIN ?? defaultWindowsPowerShellBin(env),
  allowNonWindows = false,
  signal,
  timeoutMs = WINDOWS_PROCESS_QUERY_TIMEOUT_MS,
} = {}) {
  assertWindowsPowerShell({ powershell, allowNonWindows });
  const stdout = await execFileText(execFileImpl, powershell, [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    WINDOWS_PROCESS_QUERY_SCRIPT,
  ], { signal, timeoutMs });
  return parseWindowsProcessSnapshotJson(stdout);
}

export async function collectWindowsProcessIdentity({
  execFileImpl = execFile,
  env = process.env,
  tasklist = env.CODING_LIGHT_TASKLIST_BIN ?? defaultWindowsTasklistBin(env),
  allowNonWindows = false,
  signal,
  timeoutMs = WINDOWS_PROCESS_QUERY_TIMEOUT_MS,
} = {}) {
  assertWindowsTasklist({ tasklist, allowNonWindows });
  const stdout = await execFileText(
    execFileImpl,
    tasklist,
    ["/FO", "CSV", "/NH"],
    { signal, timeoutMs },
  );
  return parseWindowsTasklistCsv(stdout);
}

export async function collectDaemonWindowsInactiveEvents(currentEvents, options = {}) {
  const {
    daemonEventUrl = DEFAULT_DAEMON_EVENT_URL, fetchImpl = directLoopbackFetch,
    nowIso = new Date().toISOString(), logger = SILENT_LOGGER, signal,
    requestTimeoutMs = DEFAULT_DAEMON_REQUEST_TIMEOUT_MS, rawProcesses = [],
  } = options;
  const failed = { events: [], deliveryFailed: true, activeTaskKeys: null };
  if (!Array.isArray(rawProcesses) || rawProcesses.length > WINDOWS_PROCESS_SNAPSHOT_LIMIT) return failed;
  const presence = windowsRawToolPresence(rawProcesses);
  const currentKeys = new Set(currentEvents.slice(0, WINDOWS_PROCESS_SNAPSHOT_LIMIT).map(eventKey));
  try {
    const { events, activeTaskKeys } = await reconcileProcesses({
      ...options, daemonEventUrl, fetchImpl, nowIso, requestTimeoutMs,
    }, {
      lease: "windows", platform: "windows", source: WINDOWS_WATCHER_SOURCE,
      looksOwned: windowsTaskLooksOwned,
      taskKind: windowsReconciliationTaskKind,
      endedMessage: windowsToolEndedMessage,
      trackAcknowledgements: true,
      ownsAcknowledgement(row) {
        if (row?.platform === "macos") return false;
        if (row?.platform !== "windows" && !windowsReconciliationAgent(row?.agent)) return false;
        if (row?.platform !== "windows" || !WINDOWS_AGENTS.has(row.agent)) {
          throw new Error("Invalid Windows acknowledgement owner");
        }
        return true;
      },
      keep(row, kind, key) {
        if (kind !== "process") return presence.presentAgents.has(row.agent);
        return currentKeys.has(key) || presence.exactTaskIds.has(row.task_id)
          || presence.ambiguousAgents.has(row.agent);
      },
    });
    return { events, activeTaskKeys, deliveryFailed: false };
  } catch (err) {
    if (signal?.aborted) throw err;
    logger.warn?.("windows watcher could not reconcile daemon tasks:", err);
    return failed;
  }
}

export function buildWindowsWatcherPollResult({
  processes = [],
  overflow = false,
  identityUnavailable = false,
  previousRunningEvents = [],
  env = process.env,
  nowIso = new Date().toISOString(),
} = {}) {
  if (!Array.isArray(processes)) {
    throw new Error("Windows watcher poll requires a process array");
  }
  const processOverflow = overflow === true
    || processes.length > WINDOWS_PROCESS_SNAPSHOT_LIMIT;
  const collectionComplete = !processOverflow && !identityUnavailable;
  const snapshot = buildWindowsWatcherSnapshot({
    processes,
    env,
    nowIso,
    processOverflow,
  });
  const runningEvents = buildWindowsWatcherEvents(snapshot);
  const runningKeys = new Set(runningEvents.map(eventKey));
  const inactiveEvents = [];

  if (collectionComplete) {
    for (const previous of previousRunningEvents.slice(0, WINDOWS_PROCESS_SNAPSHOT_LIMIT)) {
      if (runningKeys.has(eventKey(previous))) continue;
      inactiveEvents.push({
        ...previous,
        status: "inactive",
        message: inactiveMessage(previous),
        timestamp: nowIso,
      });
    }
  }

  return {
    snapshot,
    collectionComplete,
    runningEvents,
    inactiveEvents,
    events: [...runningEvents, ...inactiveEvents],
  };
}

export function parseWindowsProcessSnapshotJson(stdout) {
  const text = String(stdout || "").trim();
  if (!text) {
    throw new Error("Windows process snapshot returned no structured result");
  }
  const value = JSON.parse(text);
  if (
    value === null
    || Array.isArray(value)
    || typeof value !== "object"
    || typeof value.overflow !== "boolean"
    || !Array.isArray(value.rows)
  ) {
    throw new Error("Windows process snapshot has an invalid envelope");
  }
  const overflow = value.overflow === true
    || value.rows.length > WINDOWS_PROCESS_ROW_LIMIT;
  const processes = value.rows
    .slice(0, WINDOWS_PROCESS_ROW_LIMIT)
    .map(normalizeProcessRow);
  return normalizeCollectedProcessSnapshot({ processes, overflow });
}

export function parseWindowsTasklistCsv(stdout) {
  const text = String(stdout || "").replace(/^\uFEFF/u, "").trim();
  if (!text) throw new Error("tasklist returned empty output");
  const rows = [];
  let overflow = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = parseCsvRow(line);
    if (fields.length < 2) {
      throw new Error("tasklist returned an invalid process row");
    }
    const executable = fields[0].toLowerCase();
    if (!WINDOWS_PROCESS_IDENTITY_NAMES.has(executable)) continue;
    if (!/^[1-9][0-9]*$/u.test(fields[1])) {
      throw new Error("tasklist returned an invalid process identifier");
    }
    if (rows.length >= WINDOWS_PROCESS_IDENTITY_ROW_LIMIT) {
      overflow = true;
      continue;
    }
    const pid = Number(fields[1]);
    if (!Number.isSafeInteger(pid)) {
      throw new Error("tasklist returned an invalid process identifier");
    }
    rows.push({
      pid,
      name: executable.slice(0, -4),
    });
  }
  rows.sort((left, right) => left.pid - right.pid || left.name.localeCompare(right.name));
  return {
    signature: JSON.stringify(rows),
    overflow,
  };
}

export function parseWindowsWatcherArgs(argv = process.argv.slice(2)) {
  const options = {
    once: false,
    dryRun: false,
    json: false,
    intervalMs: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--once") options.once = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--interval-ms") {
      const value = Number(argv[index + 1]);
      options.intervalMs = optionalPollingInterval(value, "--interval-ms");
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

export async function runWindowsWatcherCli(argv = process.argv.slice(2)) {
  const options = parseWindowsWatcherArgs(argv);
  const runner = new WindowsWatcherRunner({
    intervalMs: options.intervalMs,
    dryRun: options.dryRun,
    onDryRun: options.json ? defaultDryRunOutput : conciseDryRunOutput,
  });
  await runner.start({ once: options.once || options.dryRun });
}

function execFileText(execFileImpl, command, args, { signal, timeoutMs = WINDOWS_PROCESS_QUERY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, {
      windowsHide: true,
      maxBuffer: WINDOWS_PROCESS_QUERY_MAX_BYTES,
      timeout: positiveInteger(timeoutMs, WINDOWS_PROCESS_QUERY_TIMEOUT_MS),
      signal,
    }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
  });
}

function assertWindowsPowerShell({ powershell, allowNonWindows }) {
  if (process.platform !== "win32" && !allowNonWindows) {
    throw new Error("Windows process collection requires a Windows host");
  }
  if (!isWindowsDriveAbsolutePath(powershell)) {
    throw new Error(
      "Windows process collection requires CODING_LIGHT_POWERSHELL_BIN "
      + "from the verified runtime contract",
    );
  }
}

function assertWindowsTasklist({ tasklist, allowNonWindows }) {
  if (process.platform !== "win32" && !allowNonWindows) {
    throw new Error("Windows process identity collection requires a Windows host");
  }
  if (
    !isWindowsDriveAbsolutePath(tasklist)
    || path.win32.basename(tasklist).toLowerCase() !== "tasklist.exe"
  ) {
    throw new Error(
      "Windows process identity collection requires CODING_LIGHT_TASKLIST_BIN "
      + "from the verified runtime contract",
    );
  }
}

function normalizeCollectedProcessSnapshot(value) {
  const processes = Array.isArray(value)
    ? value
    : value?.processes;
  if (!Array.isArray(processes)) {
    throw new Error("Windows process collector returned an invalid snapshot");
  }
  for (const processRow of processes) {
    const pid = Number(
      processRow?.pid
      ?? processRow?.PID
      ?? processRow?.ProcessId
      ?? processRow?.Id,
    );
    const creationIdentity = String(
      processRow?.creationIdentity
      ?? processRow?.creation_identity
      ?? processRow?.CreationDate
      ?? "",
    ).trim();
    if (
      !Number.isSafeInteger(pid)
      || pid <= 0
      || !WINDOWS_CREATION_IDENTITY_PATTERN.test(creationIdentity)
    ) {
      throw new Error(
        "Windows process snapshot lacks a valid PID plus creation identity",
      );
    }
  }
  return {
    processes: processes.slice(0, WINDOWS_PROCESS_SNAPSHOT_LIMIT),
    overflow: value?.overflow === true
      || processes.length > WINDOWS_PROCESS_SNAPSHOT_LIMIT,
  };
}

function parseCsvRow(line) {
  const fields = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char !== '"') {
        field += char;
        continue;
      }
      if (line[index + 1] === '"') {
        field += '"';
        index += 1;
        continue;
      }
      quoted = false;
      closedQuote = true;
      continue;
    }
    if (char === ",") {
      fields.push(field);
      field = "";
      closedQuote = false;
      continue;
    }
    if (char === '"' && field === "" && !closedQuote) {
      quoted = true;
      continue;
    }
    if (closedQuote || char === '"') {
      throw new Error("tasklist returned malformed CSV");
    }
    field += char;
  }
  if (quoted) throw new Error("tasklist returned unterminated CSV");
  fields.push(field);
  return fields;
}

function optionalPollingInterval(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < MIN_INTERVAL_OVERRIDE_MS) {
    throw new RangeError(`${label} requires an integer of at least ${MIN_INTERVAL_OVERRIDE_MS}ms`);
  }
  return numeric;
}

function combineAbortSignals(first, second) {
  return second ? AbortSignal.any([first, second]) : first;
}

function windowsDeliveryFailed(result) {
  if (result?.staleConflict === true) return false;
  const status = Number(result?.status);
  const httpFailed = Number.isFinite(status) && status > 0 && (status < 200 || status >= 300);
  return result?.ok !== true || httpFailed;
}

function normalizeProcessRow(row) {
  return {
    pid: row.pid ?? row.PID ?? row.ProcessId ?? row.Id ?? null,
    name: String(row.name ?? row.Name ?? "").slice(0, 256),
    path: String(row.path ?? row.Path ?? row.ExecutablePath ?? "")
      .slice(0, WINDOWS_PROCESS_PATH_MAX_CHARS),
    creationIdentity: String(
      row.creationIdentity
      ?? row.creation_identity
      ?? row.CreationDate
      ?? "",
    ).slice(0, 64),
  };
}

function windowsRawToolPresence(rawProcesses) {
  const presentAgents = new Set();
  const ambiguousAgents = new Set();
  const exactTaskIds = new Set();
  for (const process of rawProcesses) {
    const toolAgent = windowsReconciliationAgent(process?.agent);
    if (!toolAgent) continue;
    presentAgents.add(toolAgent);
    const pid = Number(process?.pid);
    const creationIdentity = String(process?.creationIdentity || "").trim();
    if (
      !Number.isSafeInteger(pid)
      || pid <= 0
      || !WINDOWS_CREATION_IDENTITY_PATTERN.test(creationIdentity)
    ) {
      ambiguousAgents.add(toolAgent);
      continue;
    }
    const creationToken = creationIdentity.replace(/[^0-9]/gu, "");
    exactTaskIds.add(`${windowsProcessTaskPrefix(toolAgent)}${pid}-${creationToken}`);
  }
  return { presentAgents, ambiguousAgents, exactTaskIds };
}

function uniqueWindowsEvents(events) {
  return uniqueEvents(events.slice(0, MAX_WINDOWS_EVENT_MERGE_INPUTS));
}

function windowsReconciliationTaskKind(task) {
  if (task?.platform !== "windows") return null;
  const toolAgent = task.agent;
  if (!WINDOWS_AGENTS.has(toolAgent)) return null;
  const { source, task_id: taskId } = task;
  if (typeof taskId !== "string") return null;
  if (
    source === WINDOWS_WATCHER_SOURCE
    && windowsProcessTaskMatches(toolAgent, taskId)
  ) {
    return "process";
  }
  if (isGrokBuildHookTask(task)) return "hook";
  if (isGrokBuildWorkspace(task)) return "workspace";
  if (
    toolAgent === "claude-code"
    && CLAUDE_HOOK_SOURCES.has(source)
    && taskId.length > 0
    && !windowsProcessTaskLooksLikeAnyAgent(taskId)
    && !taskId.startsWith("grok-build-hook-")
    && !taskId.startsWith("grok-build-macos-process-")
  ) {
    return "hook";
  }
  return null;
}

function windowsReconciliationAgent(agent) {
  const normalized = String(agent || "").toLowerCase();
  if (["codex", "codex-cli", "codex-desktop"].includes(normalized)) {
    return "codex-desktop";
  }
  if (["claude", "claude-code", "claude-desktop"].includes(normalized)) {
    return "claude-code";
  }
  if (normalized === "grok-build") return "grok-build";
  return null;
}

function windowsProcessTaskPrefix(toolAgent) {
  if (toolAgent === "codex-desktop") return "codex-windows-process-";
  if (toolAgent === "claude-code") return "claude-windows-process-";
  if (toolAgent === "grok-build") return "grok-build-windows-process-";
  return "windows-process-";
}

function windowsProcessTaskMatches(toolAgent, taskId) {
  const prefix = windowsProcessTaskPrefix(toolAgent);
  const match = new RegExp(`^${prefix}([1-9][0-9]*)-([0-9]+)$`, "u").exec(taskId);
  return Boolean(match && Number.isSafeInteger(Number(match[1])));
}

function windowsProcessTaskLooksLikeAnyAgent(taskId) {
  return ["codex-desktop", "claude-code", "grok-build"].some((toolAgent) => (
    taskId.startsWith(windowsProcessTaskPrefix(toolAgent))
  ));
}

function windowsToolEndedMessage(toolAgent) {
  if (toolAgent === "codex-desktop") return "Codex Windows 会话已结束";
  if (toolAgent === "claude-code") return "Claude Windows 会话已结束";
  if (toolAgent === "grok-build") return "Grok Build Windows 会话已结束";
  return "Windows 会话已结束";
}

function windowsTaskLooksOwned(task) {
  const agent = String(task?.agent || "").toLowerCase();
  const platform = String(task?.platform || "").toLowerCase();
  const taskId = String(task?.task_id || "");
  const source = String(task?.source || "").toLowerCase();
  const windowsSpecific = source === WINDOWS_WATCHER_SOURCE
    || windowsProcessTaskLooksLikeAnyAgent(taskId);
  if (windowsSpecific) return true;
  if (platform === "macos") return false;
  return (
    (platform === "windows" && windowsReconciliationAgent(agent) !== null)
    || taskId.startsWith("grok-build-hook-")
    || source.startsWith("grok_build_hook_")
    || source.startsWith("claude_code_") && source.endsWith("_hook")
  );
}

function inactiveMessage(event) {
  return windowsToolEndedMessage(windowsReconciliationAgent(event.agent));
}

function defaultDryRunOutput(result) {
  console.log(JSON.stringify(safeDryRunResult(result), null, 2));
}

function conciseDryRunOutput(result) {
  const payload = safeDryRunResult(result);
  console.log(
    `windows watcher dry-run: complete=${payload.collection_complete} running=${payload.running_events.length} inactive=${payload.inactive_events.length} candidates=${payload.process_summary.length}`,
  );
}

function safeDryRunResult(result) {
  return {
    platform: result.snapshot.platform,
    collected_at: result.snapshot.collectedAt,
    collection_complete: result.collectionComplete,
    process_overflow: result.snapshot.processOverflow === true,
    process_summary: result.snapshot.processSummary,
    running_events: result.runningEvents,
    inactive_events: result.inactiveEvents,
  };
}

if (pathToFileURL(process.argv[1] || "").href === import.meta.url) {
  runWindowsWatcherCli().catch((err) => {
    if (process.argv.includes("--once") || process.argv.includes("--dry-run")) {
      console.error(err);
    }
    process.exitCode = 1;
  });
}
