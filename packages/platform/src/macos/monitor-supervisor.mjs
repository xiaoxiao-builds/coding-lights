#!/usr/bin/env node
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { recoverStaleReadonlySqliteSnapshots } from "../shared/sqlite-snapshot.mjs";
import { createWatcherClient } from "../shared/daemon-loopback.mjs";
import {
  createMacosProcessSnapshotBroker,
  isNestedMacosCliProcess,
  resolveMacosProcessOrchestration,
} from "./process-snapshot-broker.mjs";
import {
  acquireMacosClaudePublisherLease,
  createGrokBuildWorkspaceWakeServer,
  resolveMacosWakeLockCommand,
} from "./wake-server.mjs";

export {
  acquireMacosClaudePublisherLease,
  createGrokBuildWorkspaceWakeServer,
  resolveMacosWakeLockCommand,
};

const LANE_NAMES = Object.freeze(["codex", "grok-build", "antigravity"]);
const PUBLISHER_LANE_NAMES = Object.freeze(["claude"]);
export const MACOS_MONITOR_RESTART_DELAYS_MS = Object.freeze([
  15_000,
  30_000,
  60_000,
  120_000,
]);
export const MACOS_MONITOR_STABLE_WINDOW_MS = 300_000;
const MACOS_MONITOR_HEARTBEAT_INTERVAL_MS = 60_000;
const SILENT_LOGGER = Object.freeze({
  error() {},
});

function validateLaneFactory(name, factory) {
  if (typeof factory !== "function") {
    throw new TypeError(`macOS monitor supervisor lane ${name} requires a factory`);
  }
  return factory;
}

function validateLane(name, lane) {
  if (!lane || typeof lane.start !== "function") {
    throw new TypeError(`macOS monitor supervisor lane ${name} requires start()`);
  }
  if (lane.stop !== undefined && typeof lane.stop !== "function") {
    throw new TypeError(`macOS monitor supervisor lane ${name} stop must be a function`);
  }
  return lane;
}

function logLaneFailure(logger, name, error) {
  try {
    logger?.error?.(`macOS monitor supervisor lane ${name} failed`, error);
  } catch {
    // Monitoring must not let a diagnostic sink stop another component.
  }
}

function waitForAbort(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", resolve, { once: true });
  });
}

function codexLaneFromPoller(poller, onReportHealth) {
  return {
    wake() { poller.wake?.(); },
    async start({ signal, reportHealth } = {}) {
      onReportHealth?.(reportHealth ?? null);
      try {
        await poller.start();
        await waitForAbort(signal);
        await poller.stop();
      } finally {
        onReportHealth?.(null);
      }
    },
  };
}

function runnerLane(runner) {
  return {
    wake() { runner.wake?.(); },
    start({ signal, reportHealth } = {}) {
      return runner.start({ signal, reportHealth });
    },
    stop() {
      runner.stop();
    },
  };
}

export function createDaemonLaneHealthReporter({
  env = process.env,
  signal,
  fetchImpl,
  retryDelaysMs = [2_000, 5_000, 10_000],
} = {}) {
  const daemonEventUrl = env?.CODING_LIGHT_DAEMON_URL
    ?? env?.CODING_LIGHT_DAEMON_EVENT_URL
    ?? `http://127.0.0.1:${env?.CODING_LIGHT_DAEMON_PORT || 18765}/event`;
  let client = null;
  const desired = new Map();
  const synced = new Map();
  let flushing = false;
  let retryTimer = null;
  let retryAttempt = 0;

  const clearRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
  signal?.addEventListener("abort", clearRetry, { once: true });

  const ensureClient = () => {
    client ??= createWatcherClient({
      daemonEventUrl,
      env,
      platform: "darwin",
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    return client;
  };

  const scheduleRetry = () => {
    if (signal?.aborted || retryTimer !== null) return;
    const delayMs = retryDelaysMs[Math.min(retryAttempt, retryDelaysMs.length - 1)];
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flush();
    }, delayMs);
    retryTimer.unref?.();
  };

  const flush = async () => {
    if (flushing || signal?.aborted) return;
    flushing = true;
    let hadFailure = false;
    try {
      while (!signal?.aborted) {
        const pending = [...desired.entries()].filter(([lane, healthy]) => synced.get(lane) !== healthy);
        if (pending.length === 0) {
          retryAttempt = 0;
          clearRetry();
          return;
        }
        hadFailure = false;
        for (const [lane, healthy] of pending) {
          if (signal?.aborted) return;
          try {
            const response = await ensureClient().monitorHealth(
              JSON.stringify({ lane, healthy }),
              signal,
            );
            if (response.ok) synced.set(lane, healthy);
            else hadFailure = true;
          } catch {
            hadFailure = true;
          }
        }
        if (hadFailure) {
          scheduleRetry();
          return;
        }
      }
    } finally {
      flushing = false;
    }
  };

  return (report) => {
    if (!report || typeof report.lane !== "string" || typeof report.healthy !== "boolean" || signal?.aborted) {
      return;
    }
    if (report.heartbeat) synced.delete(report.lane);
    desired.set(report.lane, report.healthy);
    clearRetry();
    void flush();
  };
}

export function macosMonitorRestartDelayMs(failureCount) {
  const safeCount = Math.max(1, Math.trunc(Number(failureCount) || 1));
  return MACOS_MONITOR_RESTART_DELAYS_MS[
    Math.min(safeCount - 1, MACOS_MONITOR_RESTART_DELAYS_MS.length - 1)
  ];
}

async function acquireDuringHandoff(acquire, signal) {
  for (const delay of [0, 100, 250, 500, 1000]) {
    signal.throwIfAborted();
    if (delay) await sleep(delay, undefined, { signal });
    try { return await acquire(); } catch (error) {
      if (delay === 1000 || signal.aborted) throw error;
    }
  }
}

export function createMacosMonitorSupervisor({
  codexLaneFactory,
  grokBuildLaneFactory,
  antigravityLaneFactory,
  claudeLaneFactory,
  acquireClaudePublisher,
  reportAvailability = () => {},
  reportLaneHealth = () => {},
  abortController = new AbortController(),
  restartSchedule = (callback, delayMs) => setTimeout(callback, delayMs),
  restartCancel = (timer) => clearTimeout(timer),
  nowMs = Date.now,
  logger = SILENT_LOGGER,
  wakeSourceFactory,
} = {}) {
  const laneFactories = new Map([
    ["codex", validateLaneFactory("codex", codexLaneFactory)],
    ["grok-build", validateLaneFactory("grok-build", grokBuildLaneFactory)],
  ]);
  if (antigravityLaneFactory) {
    laneFactories.set("antigravity", validateLaneFactory("antigravity", antigravityLaneFactory));
  }
  if (claudeLaneFactory || acquireClaudePublisher) {
    if (typeof acquireClaudePublisher !== "function") {
      throw new TypeError("Claude requires an exclusive publisher handoff");
    }
    laneFactories.set("claude", validateLaneFactory("claude", claudeLaneFactory));
  }
  const names = [...laneFactories.keys()];
  const states = new Map(names.map((name) => [name, "idle"]));
  const activeLanes = new Map();
  const laneControllers = new Map();
  const cancelledLanes = new Set();
  const stoppedLanes = new WeakSet();
  const operations = new Map();
  const restartTimers = new Map();
  const failureCounts = new Map(names.map((name) => [name, 0]));
  const generations = new Map(names.map((name) => [name, 0]));
  const laneHealth = new Map();
  let lastMonitorHeartbeatAtMs = null;
  const launchedAtMs = new Map();
  let started = false;
  let stopped = false;
  let stopOperation = null;
  let wakeSourceOperation = Promise.resolve(null);
  let publisherOperation = Promise.resolve(null);
  let publisher = null;
  let resolveStopped;
  const stoppedPromise = new Promise((resolve) => {
    resolveStopped = resolve;
  });
  const readNowMs = () => {
    try {
      const value = Number(nowMs());
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  };

  const stopLane = (name, lane) => {
    if (stoppedLanes.has(lane)) return;
    stoppedLanes.add(lane);
    try {
      lane.stop?.();
    } catch (error) {
      logLaneFailure(logger, name, error);
    }
  };

  const cancelRestart = (name) => {
    const restart = restartTimers.get(name);
    if (!restart) return;
    restartTimers.delete(name);
    try {
      restartCancel(restart.handle);
    } catch (error) {
      logLaneFailure(logger, name, error);
    }
  };

  const shouldStopLane = (name) => stopped || abortController.signal.aborted || cancelledLanes.has(name);

  const setLaneHealth = (name, healthy, { allowWhenCancelled = false, fromPoll = false } = {}) => {
    if (stopped || abortController.signal.aborted) return;
    if (!allowWhenCancelled && cancelledLanes.has(name)) return;
    const isHealthy = Boolean(healthy);
    if (laneHealth.get(name) !== isHealthy) {
      laneHealth.set(name, isHealthy);
      try {
        reportLaneHealth({ lane: name, healthy: isHealthy });
      } catch (error) {
        logLaneFailure(logger, name, error);
      }
    }
    if (fromPoll && isHealthy) {
      const now = readNowMs() ?? Date.now();
      if (lastMonitorHeartbeatAtMs === null || now - lastMonitorHeartbeatAtMs >= MACOS_MONITOR_HEARTBEAT_INTERVAL_MS) {
        lastMonitorHeartbeatAtMs = now;
        try {
          reportLaneHealth({ lane: "monitor", healthy: true, heartbeat: true });
        } catch (error) {
          logLaneFailure(logger, "monitor", error);
        }
      }
    }
  };

  const scheduleLaneRestart = (name) => {
    const failureCount = (failureCounts.get(name) ?? 0) + 1;
    failureCounts.set(name, failureCount);
    const delayMs = macosMonitorRestartDelayMs(failureCount);
    const restart = { handle: null };
    states.set(name, "backoff");
    restartTimers.set(name, restart);
    try {
      restart.handle = restartSchedule(() => {
        if (
          shouldStopLane(name)
          || restartTimers.get(name) !== restart
        ) {
          return;
        }
        restartTimers.delete(name);
        launchLane(name);
      }, delayMs);
    } catch (error) {
      restartTimers.delete(name);
      states.set(name, "failed");
      logLaneFailure(logger, name, error);
    }
  };

  const settleLane = (name, generation, lane, error) => {
    if (generations.get(name) !== generation) return;
    const launchedAt = launchedAtMs.get(name);
    launchedAtMs.delete(name);
    activeLanes.delete(name);
    laneControllers.get(name)?.abort();
    laneControllers.delete(name);
    operations.delete(name);
    stopLane(name, lane);
    if (shouldStopLane(name)) {
      states.set(name, "stopped");
      return;
    }
    const settledAt = readNowMs();
    if (
      launchedAt !== null
      && settledAt !== null
      && settledAt - launchedAt >= MACOS_MONITOR_STABLE_WINDOW_MS
    ) {
      failureCounts.set(name, 0);
    }
    logLaneFailure(
      logger,
      name,
      error ?? new Error(`macOS monitor supervisor lane ${name} exited unexpectedly`),
    );
    setLaneHealth(name, false);
    scheduleLaneRestart(name);
  };

  const launchLane = (name) => {
    if (shouldStopLane(name)) return;
    const factory = laneFactories.get(name);
    let lane;
    try {
      lane = validateLane(name, factory(publisher));
    } catch (error) {
      logLaneFailure(logger, name, error);
      setLaneHealth(name, false);
      scheduleLaneRestart(name);
      return;
    }
    const generation = (generations.get(name) ?? 0) + 1;
    generations.set(name, generation);
    launchedAtMs.set(name, readNowMs());
    activeLanes.set(name, lane);
    states.set(name, "running");
    const controller = new AbortController();
    laneControllers.set(name, controller);
    let operation;
    try {
      const signal = AbortSignal.any([abortController.signal, controller.signal]);
      operation = Promise.resolve(lane.start({
        signal,
        reportHealth: (healthy) => {
          if (generations.get(name) === generation && !shouldStopLane(name)) {
            setLaneHealth(name, healthy, { fromPoll: true });
          }
        },
      }));
    } catch (error) {
      operation = Promise.reject(error);
    }
    const guarded = operation.then(
      () => {
        settleLane(name, generation, lane, null);
      },
      (error) => {
        settleLane(name, generation, lane, error);
      },
    );
    operations.set(name, guarded);
  };

  return Object.freeze({
    start() {
      if (started) return;
      if (stopped || abortController.signal.aborted) {
        throw new Error("macOS monitor supervisor cannot start after stop");
      }
      started = true;
      for (const name of LANE_NAMES) if (laneFactories.has(name)) launchLane(name);
      if (acquireClaudePublisher) {
        publisherOperation = Promise.resolve().then(async () => {
          if (stopped || abortController.signal.aborted) return;
          try {
            publisher = await acquireDuringHandoff(() => acquireClaudePublisher({ signal: abortController.signal }), abortController.signal);
            publisher.assertCurrent();
          } catch {
            try { publisher?.close(); } catch { /* A failed claim is never used. */ }
            publisher = null;
            if (!stopped) reportAvailability("publisher-unavailable");
            for (const name of PUBLISHER_LANE_NAMES) {
              if (!shouldStopLane(name)) {
                states.set(name, "blocked");
                setLaneHealth(name, false);
              }
            }
            return;
          }
          for (const name of PUBLISHER_LANE_NAMES) launchLane(name);
        });
      }
      if (wakeSourceFactory) {
        wakeSourceOperation = Promise.resolve().then(() => stopped || abortController.signal.aborted ? null : acquireDuringHandoff(() => wakeSourceFactory({
          signal: abortController.signal,
          onWake: () => { if (!stopped) activeLanes.get("grok-build")?.wake?.(); },
        }), abortController.signal)).catch(() => {
          if (!stopped) reportAvailability("wake-unavailable");
          return null;
        });
      }
    },

    cancelLane(name) {
      if (!(name === "antigravity" || PUBLISHER_LANE_NAMES.includes(name)) || !laneFactories.has(name)) {
        throw new TypeError("lane cannot be cancelled independently");
      }
      cancelledLanes.add(name);
      setLaneHealth(name, true, { allowWhenCancelled: true });
      cancelRestart(name);
      laneControllers.get(name)?.abort();
      const lane = activeLanes.get(name);
      if (lane) stopLane(name, lane);
      const operation = operations.get(name);
      if (!operation) states.set(name, "stopped");
      return operation ?? Promise.resolve();
    },

    wakeLane(name) {
      if (stopped || abortController.signal.aborted || !laneFactories.has(name)) return;
      try {
        activeLanes.get(name)?.wake?.();
      } catch (error) {
        logLaneFailure(logger, name, error);
      }
    },

    stop() {
      if (stopOperation) return stopOperation;
      stopped = true;
      abortController.abort();
      for (const name of restartTimers.keys()) cancelRestart(name);
      for (const [name, lane] of activeLanes) stopLane(name, lane);
      stopOperation = Promise.allSettled([
        ...operations.values(),
        wakeSourceOperation.then((source) => source?.close()),
        publisherOperation,
      ]).then(() => {
        try {
          publisher?.close();
        } finally {
          for (const name of names) states.set(name, "stopped");
          resolveStopped();
        }
      });
      return stopOperation;
    },

    wait() {
      return stoppedPromise;
    },

    status() {
      return Object.freeze(Object.fromEntries(states));
    },
  });
}

export function composeMacosMonitorSupervisor({
  broker,
  codexModule,
  grokBuildModule,
  reportAvailability,
  reportLaneHealth,
  env = process.env,
  execFileImpl,
  nowMs = Date.now,
  allowNonDarwin = false,
  abortController,
  logger = SILENT_LOGGER,
  wakeSourceFactory,
  publisherHandoff,
} = {}) {
  if (typeof broker?.getSnapshot !== "function") {
    throw new TypeError("macOS monitor supervisor requires a process snapshot broker");
  }
  if (
    typeof codexModule?.createCodexAdaptivePoller !== "function"
    || typeof codexModule?.runCodexPoll !== "function"
  ) {
    throw new TypeError("macOS monitor supervisor requires the Codex watcher runtime");
  }
  if (
    typeof grokBuildModule?.MacosGrokBuildWatcherRunner !== "function"
    || typeof grokBuildModule?.collectMacosProcessRows !== "function"
  ) {
    throw new TypeError("macOS monitor supervisor requires the Grok Build watcher runtime");
  }

  const grokBuildCwdCache = new Map();

  const supervisor = createMacosMonitorSupervisor({
    abortController,
    wakeSourceFactory,
    acquireClaudePublisher: publisherHandoff?.acquireClaudePublisher,
    antigravityLaneFactory: () => {
      let innerLane = null;
      return {
        wake() { innerLane?.wake?.(); },
        async start({ signal, reportHealth } = {}) {
          const { createAntigravityWatcherLane } = await import("./antigravity-watcher.mjs");
          signal.throwIfAborted();
          innerLane = createAntigravityWatcherLane({ broker, env });
          await innerLane.start({ signal, reportHealth });
        },
      };
    },
    claudeLaneFactory: publisherHandoff?.claudeLaneFactory,
    codexLaneFactory: () => {
      let reportCodexHealth = null;
      return codexLaneFromPoller(
        codexModule.createCodexAdaptivePoller({
          poll: async () => {
            const snapshot = await broker.getSnapshot();
            return codexModule.runCodexPoll({
              snapshot,
              resolveProcessOrchestration: pid => resolveMacosProcessOrchestration(
                snapshot.rows, pid, { selfAgent: "codex-desktop" },
              ),
              isNestedCliProcess: (pid, candidatePids) => isNestedMacosCliProcess(
                snapshot.rows, pid, "codex-desktop", { candidatePids },
              ),
            });
          },
          onHealth: (healthy) => {
            reportCodexHealth?.(healthy);
          },
          onError: (error) => {
            logLaneFailure(logger, "codex", error);
          },
          onLogWake: () => broker.clear?.(),
          watchLogRoot: typeof env?.HOME === "string" && path.isAbsolute(env.HOME)
            ? path.join(env.HOME, "Library", "Logs", "com.openai.codex")
            : null,
        }),
        (reporter) => { reportCodexHealth = reporter; },
      );
    },
    grokBuildLaneFactory: () => runnerLane(
      new grokBuildModule.MacosGrokBuildWatcherRunner({
        env,
        collectProcesses: async ({ env: collectionEnv = env } = {}) => {
          const snapshot = await broker.getSnapshot();
          const rows = await grokBuildModule.collectMacosProcessRows({
            allowNonDarwin,
            cwdCache: grokBuildCwdCache,
            env: collectionEnv,
            execFileImpl,
            nowMs: nowMs(),
            snapshot,
          });
          const grokBuildAgentPids = new Set(
            rows
              .filter((row) => grokBuildModule.classifyMacosGrokBuildProcess?.(row)?.family === "grok-build-agent")
              .map((row) => row.pid),
          );
          const processes = rows
            .filter((row) => !(
              grokBuildAgentPids.has(row.pid)
              && isNestedMacosCliProcess(snapshot.rows, row.pid, "grok-build", { candidatePids: grokBuildAgentPids })
            ))
            .map((row) => {
              const orchestration = resolveMacosProcessOrchestration(
                snapshot.rows,
                row.pid,
                { selfAgent: "grok-build" },
              );
              return orchestration
                ? {
                  ...row,
                  orchestratorAgent: orchestration.orchestratorAgent,
                  delegationOrigin: orchestration.delegationOrigin,
                }
                : row;
            });
          return { collectedAtMs: snapshot.collectedAtMs, rows: processes };
        },
        logger,
        // Keep the runner's monotonic scheduler clock. nowMs above is the
        // wall clock for process metadata/cache identities, not wake timing.
      }),
    ),
    reportAvailability,
    reportLaneHealth,
    nowMs,
    logger,
  });

  return Object.freeze({
    ...supervisor,
    wakeLane(name) {
      broker.clear?.();
      supervisor.wakeLane(name);
    },
  });
}

export async function createDefaultMacosMonitorSupervisor({
  env = process.env,
  execFileImpl,
  nowMs = Date.now,
  broker = createMacosProcessSnapshotBroker({ env, execFileImpl, nowMs }),
  runtimeRoot = env.CODING_LIGHT_RUNTIME_ROOT,
  loadCodexModule = (entry) => import(entry),
  loadGrokBuildModule = () => import("./grok-build-runner.mjs"),
  reportAvailability,
  reportLaneHealth,
  abortController,
  logger = SILENT_LOGGER,
  wakeSourceFactory,
  claudePublisherSupport,
} = {}) {
  if (runtimeRoot !== undefined && !path.isAbsolute(runtimeRoot)) throw new Error("runtime root must be absolute");
  const entry = runtimeRoot
    ? pathToFileURL(path.join(runtimeRoot, "adapters/codex-desktop/dist/watcher.js"))
    : new URL("../../../../adapters/codex-desktop/dist/watcher.js", import.meta.url);
  const [codexModule, grokBuildModule] = await Promise.all([loadCodexModule(entry), loadGrokBuildModule()]);
  const publisherHandoff = claudePublisherSupport === undefined ? undefined : {
    async acquireClaudePublisher({ signal }) {
      const tokenPath = path.join(claudePublisherSupport, "daemon-access-token");
      if (env.CODING_LIGHT_SUPPORT_DIR !== claudePublisherSupport
        || (env.CODING_LIGHT_APP_SUPPORT_DIR && env.CODING_LIGHT_APP_SUPPORT_DIR !== claudePublisherSupport)
        || env.CODING_LIGHT_ACCESS_TOKEN
        || (env.CODING_LIGHT_ACCESS_TOKEN_FILE && env.CODING_LIGHT_ACCESS_TOKEN_FILE !== tokenPath)
        || typeof broker.getSnapshot !== "function") {
        throw new Error("Claude publisher handoff has no matching support directory or snapshot");
      }
      const lease = await acquireMacosClaudePublisherLease({
        supportDirectory: claudePublisherSupport, env, signal,
      });
      try {
        const { createClaudePublisherLanes } = await import("./claude-publisher-lanes.mjs");
        signal.throwIfAborted();
        const publisherEnv = { ...env, CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath };
        return Object.freeze({
          ...lease,
          ...createClaudePublisherLanes({ lease, broker, env: publisherEnv, execFileImpl, nowMs }),
        });
      } catch (error) {
        lease.close();
        throw error;
      }
    },
    claudeLaneFactory: (publisher) => publisher.createClaudeLane(),
  };
  return composeMacosMonitorSupervisor({
    abortController,
    wakeSourceFactory,
    publisherHandoff,
    broker,
    codexModule,
    grokBuildModule,
    env,
    execFileImpl,
    logger,
    nowMs,
    reportAvailability,
    reportLaneHealth,
  });
}

export async function runMacosMonitorSupervisorCli(options = {}) {
  const { values } = parseArgs({ options: {
    "parent-eof": { type: "boolean" }, "claude-publisher-support": { type: "string" },
  } });
  const env = options.env ?? process.env;
  const managed = values["parent-eof"] === true;
  const support = values["claude-publisher-support"] ?? options.claudePublisherSupport;
  if ((support !== undefined || managed) && (!support || support !== env.CODING_LIGHT_SUPPORT_DIR)) {
    throw new Error("publisher support must match the configured directory");
  }
  let supervisor;
  let deadline;
  const shutdown = () => {
    deadline ??= setTimeout(() => {
      // Rust starts managed children in a private group. No PID or port discovery.
      if (managed) { try { process.kill(-process.pid, "SIGKILL"); } catch { /* standalone group */ } }
      process.exit(1);
    }, 4000);
    void supervisor?.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (managed) {
    process.stdout.on("error", shutdown);
    let stdinLine = "";
    let stdinOversized = false;
    const WAKE_COMMANDS = new Map([
      ["wake codex", "codex"],
      ["wake grok-build", "grok-build"],
      ["wake claude", "claude"],
      ["wake antigravity", "antigravity"],
    ]);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      for (const char of chunk) {
        if (char === "\n") {
          const line = stdinOversized ? "" : stdinLine.trim();
          stdinLine = "";
          stdinOversized = false;
          const lane = WAKE_COMMANDS.get(line);
          if (lane) supervisor?.wakeLane?.(lane);
        } else if (!stdinOversized) {
          if (stdinLine.length < 64) stdinLine += char;
          else stdinOversized = true;
        }
      }
    });
    process.stdin.once("end", shutdown).once("error", shutdown).resume();
  }
  const healthAbort = new AbortController();
  try {
    recoverStaleReadonlySqliteSnapshots();
    supervisor = await createDefaultMacosMonitorSupervisor({
      ...options,
      claudePublisherSupport: support,
      reportAvailability: (state) => process.stdout.write(state + "\n"),
      reportLaneHealth: options.reportLaneHealth ?? createDaemonLaneHealthReporter({
        env,
        signal: healthAbort.signal,
      }),
      wakeSourceFactory: options.wakeSourceFactory ?? (({ onWake, signal }) => (
        createGrokBuildWorkspaceWakeServer({ env, onWake, signal })
      )),
    });
    if (deadline) await supervisor.stop();
    else supervisor.start();
    await supervisor.wait();
  } finally {
    healthAbort.abort();
    clearTimeout(deadline);
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    if (managed) process.stdin.destroy();
  }
}

if (pathToFileURL(process.argv[1] || "").href === import.meta.url) {
  runMacosMonitorSupervisorCli().then(() => process.exit(0), () => process.exit(1));
}
