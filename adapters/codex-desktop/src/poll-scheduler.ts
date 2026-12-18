import fs from "node:fs";
import path from "node:path";
import { loadCodexWatcherRuntimeConfig } from "./watcher-runtime.js";
import { CODEX_DESKTOP_LOG_NAME } from "./process-discovery.js";

const CODEX_LOG_WATCH_DEBOUNCE_MS = 300;
const CODEX_LOG_WATCH_MIN_INTERVAL_MS = 1_000;
const CODEX_ACTIVE_POLL_MS = 5_000;
const CODEX_PRESENT_IDLE_POLL_MS = 15_000;
const CODEX_ABSENT_POLL_MS = 60_000;
const CODEX_FAILURE_POLL_BASE_MS = 15_000;
const CODEX_FAILURE_POLL_MAX_MS = 120_000;
const CODEX_REPORT_CACHE_MAX_ENTRIES = 512;
const CODEX_TIMESTAMP_INSENSITIVE_STATUSES = new Set([
  "running",
  "working",
  "generating",
  "applying_changes",
  "in_progress",
  "processing",
  "recent",
  "idle",
  "inactive",
]);

export type CodexPollActivity = "active" | "present_idle" | "absent";

export interface CodexPollOutcome {
  activity: CodexPollActivity;
  healthy: boolean;
  watchActive?: boolean;
}

export type CodexDeliveryResult = "delivered" | "unchanged" | "conflict" | "failed";

interface CodexReportState {
  signature: string;
}

export class CodexReportTracker {
  private readonly entries = new Map<string, CodexReportState>();

  constructor(private readonly maxEntries = CODEX_REPORT_CACHE_MAX_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error("Codex report tracker capacity must be a positive integer");
    }
  }

  previous(reportKey: string): CodexReportState | undefined {
    const entry = this.entries.get(reportKey);
    if (!entry) return undefined;
    this.entries.delete(reportKey);
    this.entries.set(reportKey, entry);
    return entry;
  }

  remember(reportKey: string, signature: string): void {
    this.entries.delete(reportKey);
    this.entries.set(reportKey, { signature });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
    }
  }

  has(reportKey: string): boolean {
    return this.entries.has(reportKey);
  }

  forget(reportKey: string): void {
    this.entries.delete(reportKey);
  }

  clear(): void {
    this.entries.clear();
  }

  retain(reportKeys: ReadonlySet<string>): void {
    for (const reportKey of this.entries.keys()) {
      if (!reportKeys.has(reportKey)) this.entries.delete(reportKey);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

export function codexPollDelayMs(activity: CodexPollActivity, consecutiveFailures = 0): number {
  if (consecutiveFailures > 0) {
    const activityFloorMs = activity === "active"
      ? CODEX_ACTIVE_POLL_MS
      : activity === "present_idle"
      ? CODEX_PRESENT_IDLE_POLL_MS
      : CODEX_ABSENT_POLL_MS;
    const failureBaseMs = Math.max(activityFloorMs, CODEX_FAILURE_POLL_BASE_MS);
    return Math.min(
      CODEX_FAILURE_POLL_MAX_MS,
      failureBaseMs * (2 ** Math.max(0, consecutiveFailures - 1)),
    );
  }
  if (activity === "active") return CODEX_ACTIVE_POLL_MS;
  if (activity === "present_idle") return CODEX_PRESENT_IDLE_POLL_MS;
  return CODEX_ABSENT_POLL_MS;
}

export function codexReportIsDue(
  previousSignature: string | undefined,
  signature: string,
): boolean {
  return previousSignature !== signature;
}

export function codexReportSignature({
  taskId,
  status,
  message,
  projectPath,
  source,
  terminalTty,
  timestamp,
  completionId = "",
  orchestratorAgent = "",
  delegationOrigin = "",
}: {
  taskId: string;
  status: string;
  message: string;
  projectPath: string;
  source: string;
  terminalTty: string;
  timestamp: string;
  completionId?: string;
  orchestratorAgent?: string;
  delegationOrigin?: string;
}): string {
  const semanticTimestamp = CODEX_TIMESTAMP_INSENSITIVE_STATUSES.has(status) ? "" : timestamp;
  return `${taskId}:${status}:${message}:${projectPath}:${source}:${terminalTty}:${semanticTimestamp}:${completionId}:${orchestratorAgent}:${delegationOrigin}`;
}

type CodexPollTimer = unknown;

export function codexLogDayDirectory(logRoot: string, nowMs = Date.now(), dayOffset = 0): string {
  const date = new Date(nowMs);
  date.setDate(date.getDate() + dayOffset);
  return path.join(
    logRoot,
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  );
}

export interface CodexAdaptivePollerOptions {
  poll: () => Promise<CodexPollOutcome>;
  schedule?: (callback: () => void, delayMs: number) => CodexPollTimer;
  cancel?: (timer: CodexPollTimer) => void;
  onError?: (error: unknown) => void;
  onHealth?: (healthy: boolean) => void;
  onLogWake?: () => void;
  watchLogRoot?: string | null;
  watchDebounceMs?: number;
  watchMinIntervalMs?: number;
  isWatchEnabled?: () => boolean;
  now?: () => number;
}

function safeCodexWatchDirectory(
  logRoot: string,
  nowMs: number,
): { dir: string; identity: string; exactDay: boolean } | null {
  if (!path.isAbsolute(logRoot) || path.normalize(logRoot) !== logRoot) return null;
  const date = new Date(nowMs);
  const segments = [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ];
  let current = logRoot;
  let deepestDir: string | null = null;
  let deepestStats: fs.Stats | null = null;
  let reachedLeaf = true;
  for (const segment of ["", ...segments]) {
    current = segment ? path.join(current, segment) : current;
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(current);
    } catch {
      reachedLeaf = false;
      break;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
    deepestDir = current;
    deepestStats = stats;
  }
  if (!deepestDir || !deepestStats) return null;
  return { dir: deepestDir, identity: `${deepestStats.dev}:${deepestStats.ino}`, exactDay: reachedLeaf };
}

export function createCodexAdaptivePoller({
  poll,
  schedule = (callback, delayMs) => setTimeout(callback, delayMs),
  cancel = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  onError = () => {},
  onHealth = () => {},
  onLogWake = () => {},
  watchLogRoot = null,
  watchDebounceMs = CODEX_LOG_WATCH_DEBOUNCE_MS,
  watchMinIntervalMs = CODEX_LOG_WATCH_MIN_INTERVAL_MS,
  isWatchEnabled = () => loadCodexWatcherRuntimeConfig().codexSessionAccessEnabled,
  now = Date.now,
}: CodexAdaptivePollerOptions) {
  let timer: CodexPollTimer | null = null;
  let wakeTimer: CodexPollTimer | null = null;
  let logWatcher: fs.FSWatcher | null = null;
  let watchedDir: string | null = null;
  let watchedDirIdentity: string | null = null;
  let inFlight: Promise<void> = Promise.resolve();
  let tickRunning = false;
  let pendingLogWake = false;
  let pendingForceWake = false;
  let failureLogWakeUsed = false;
  let lastTickFinishedAtMs = -Infinity;
  let started = false;
  let stopped = false;
  let lastActivity: CodexPollActivity = "absent";
  // The permission allows startup watch until a poll explicitly disables it.
  let watchActive: boolean | undefined;
  let hasHealthyPoll = false;
  let consecutiveFailures = 0;

  const closeLogWatcher = (): void => {
    const active = logWatcher;
    logWatcher = null;
    watchedDir = null;
    watchedDirIdentity = null;
    if (active) {
      try {
        active.close();
      } catch {
        // Closing an FSWatcher during teardown must not throw.
      }
    }
  };

  const wakeDelayMs = (): number => {
    const elapsedMs = now() - lastTickFinishedAtMs;
    const cooldownMs = Number.isFinite(elapsedMs)
      ? Math.max(0, watchMinIntervalMs - Math.max(0, elapsedMs))
      : 0;
    return Math.max(watchDebounceMs, cooldownMs);
  };

  const logWatchEnabled = (): boolean => watchActive !== false && isWatchEnabled();

  const logWakeAllowed = (): boolean => logWatchEnabled() && (
    consecutiveFailures === 0 || (lastActivity === "absent" && !failureLogWakeUsed)
  );

  const scheduleFastWake = (): void => {
    if (wakeTimer !== null || tickRunning || stopped) return;
    if (!pendingForceWake && !(pendingLogWake && logWakeAllowed())) return;
    wakeTimer = schedule(() => {
      wakeTimer = null;
      if (stopped || tickRunning) return;
      const elapsedMs = now() - lastTickFinishedAtMs;
      if (Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs < watchMinIntervalMs) {
        scheduleFastWake();
        return;
      }
      const logWake = pendingLogWake && logWakeAllowed();
      const forceWake = pendingForceWake;
      pendingLogWake = false;
      pendingForceWake = false;
      if (!logWake && !forceWake) return;
      if (logWake && lastActivity === "absent") {
        if (consecutiveFailures > 0) failureLogWakeUsed = true;
        // Clear the broker immediately before a permitted absent-state retry.
        try { onLogWake(); } catch { /* Best-effort cache invalidation. */ }
      }
      if (timer !== null) {
        cancel(timer);
        timer = null;
      }
      inFlight = tick();
    }, wakeDelayMs());
  };

  const syncLogWatcher = (): void => {
    if (stopped || !watchLogRoot || !logWatchEnabled()) {
      closeLogWatcher();
      return;
    }
    const target = safeCodexWatchDirectory(watchLogRoot, now());
    if (!target) {
      closeLogWatcher();
      return;
    }
    if (logWatcher !== null && watchedDir === target.dir && watchedDirIdentity === target.identity) {
      return;
    }
    closeLogWatcher();
    try {
      const watcher = fs.watch(target.dir, { persistent: false }, (_eventType, filename) => {
        if (logWatcher !== watcher || stopped) return;
        if (target.exactDay && typeof filename === "string" && filename.length > 0 && !CODEX_DESKTOP_LOG_NAME.test(filename)) {
          return;
        }
        if (!target.exactDay) syncLogWatcher();
        if (logWakeAllowed()) {
          pendingLogWake = true;
          scheduleFastWake();
        }
      });
      watcher.on("error", () => {
        if (logWatcher === watcher) closeLogWatcher();
      });
      logWatcher = watcher;
      watchedDir = target.dir;
      watchedDirIdentity = target.identity;
    } catch {
      closeLogWatcher();
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    tickRunning = true;
    let pollHealthy = false;
    try {
      const outcome = await poll();
      lastActivity = outcome.activity;
      watchActive = outcome.watchActive ?? true;
      pollHealthy = outcome.healthy;
      consecutiveFailures = outcome.healthy ? 0 : consecutiveFailures + 1;
      if (outcome.healthy) {
        hasHealthyPoll = true;
        failureLogWakeUsed = false;
      }
    } catch (error) {
      consecutiveFailures += 1;
      onError(error);
    } finally {
      tickRunning = false;
      lastTickFinishedAtMs = now();
    }
    if (stopped) {
      closeLogWatcher();
      return;
    }
    if (pollHealthy) {
      onHealth(true);
    } else if (consecutiveFailures >= 2) {
      onHealth(false);
    }
    syncLogWatcher();
    if (!logWakeAllowed()) pendingLogWake = false;
    const delayMs = !hasHealthyPoll && lastActivity === "absent" && consecutiveFailures > 0
      ? [2_000, 5_000][consecutiveFailures - 1] ?? codexPollDelayMs("active", consecutiveFailures - 2)
      : consecutiveFailures === 1
        ? 2_000
        : codexPollDelayMs(lastActivity, consecutiveFailures > 1 ? consecutiveFailures - 1 : 0);
    timer = schedule(() => {
      timer = null;
      failureLogWakeUsed = false;
      inFlight = tick();
    }, delayMs);
    scheduleFastWake();
  };

  return {
    wake(): void {
      if (!started || stopped) return;
      pendingForceWake = true;
      scheduleFastWake();
    },
    async start(): Promise<void> {
      if (started || stopped) return;
      started = true;
      inFlight = tick();
      await inFlight;
    },
    stop(): Promise<void> {
      stopped = true;
      pendingLogWake = false;
      pendingForceWake = false;
      if (timer !== null) cancel(timer);
      timer = null;
      if (wakeTimer !== null) cancel(wakeTimer);
      wakeTimer = null;
      closeLogWatcher();
      return inFlight;
    },
  };
}

