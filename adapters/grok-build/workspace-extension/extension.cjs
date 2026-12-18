"use strict";

const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

let activeReporter;
let activeScheduler;
let activeHeartbeat;
const SNAPSHOT_RETRY_DELAYS_MS = [1000, 2000, 5000];

function createLatestOnlyScheduler(run, {
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let closed = false;
  let pending;
  let latest;
  let operation;
  let retryTimer;

  const cancelRetry = () => {
    if (retryTimer !== undefined) clearTimeoutImpl(retryTimer);
    retryTimer = undefined;
  };

  const pump = async () => {
    try {
      while (!closed && pending !== undefined) {
        const next = pending;
        pending = undefined;
        let delivered = false;
        try {
          const result = await run(next.value, {
            isCurrent: () => !closed && latest === next,
          });
          delivered = result?.delivered === true;
        } catch {
          // Monitoring must never block Grok Build.
        }
        if (!closed && latest === next && !delivered && next.retry
          && next.attempt < SNAPSHOT_RETRY_DELAYS_MS.length) {
          const delay = SNAPSHOT_RETRY_DELAYS_MS[next.attempt++];
          retryTimer = setTimeoutImpl(() => {
            retryTimer = undefined;
            if (closed || latest !== next) return;
            pending = next;
            if (!operation) startPump();
            return operation;
          }, delay);
          retryTimer?.unref?.();
        }
      }
    } finally {
      // Clear the running marker in the same continuation that observes an
      // empty queue. A request can therefore either join this pump or start
      // the next one; it cannot be stranded between two promise callbacks.
      operation = undefined;
    }
  };

  const startPump = () => {
    let resolveOperation;
    let rejectOperation;
    const currentOperation = new Promise((resolve, reject) => {
      resolveOperation = resolve;
      rejectOperation = reject;
    });
    // Publish the running marker before pump invokes run(), so a synchronous
    // re-entrant request joins this exact operation.
    operation = currentOperation;
    void pump().then(resolveOperation, rejectOperation);
    return currentOperation;
  };

  return {
    request(value, { retry = true } = {}) {
      if (closed) return operation || Promise.resolve();
      // A coincident heartbeat must not downgrade an active event retry budget.
      if (!retry && latest && (operation || retryTimer !== undefined)
        && Array.isArray(value) && Array.isArray(latest.value)
        && value.length === latest.value.length
        && value.every((entry, index) => entry === latest.value[index])) {
        return operation || Promise.resolve();
      }
      cancelRetry();
      // Retain only the latest complete snapshot. Never queue historical roots.
      latest = { value: Array.isArray(value) ? [...value] : value, retry, attempt: 0 };
      pending = latest;
      if (!operation) {
        startPump();
      }
      return operation;
    },
    async close() {
      closed = true;
      cancelRetry();
      pending = undefined;
      latest = undefined;
      await operation;
    },
  };
}

async function activate(context) {
  const vscode = require("vscode");
  const reporterModule = await import(
    new URL("./workspace-reporter.mjs", pathToFileURL(__filename)).href
  );
  const windowId = vscode.env.sessionId || crypto.randomUUID();
  const contentIdentity = context.extension.packageJSON.codingLightsContentSha256;
  const reporter = new reporterModule.GrokBuildWorkspaceReporter({
    contentIdentity,
    windowId,
  });
  const scheduler = createLatestOnlyScheduler((projectPaths, options) => reporter.sync(projectPaths, options));
  activeReporter = reporter;
  activeScheduler = scheduler;

  const sync = (retry = true) => {
    const projectPaths = (vscode.workspace.workspaceFolders || [])
      .filter((folder) => folder.uri.scheme === "file")
      // Keep an overflow sentinel so validation rejects the whole snapshot,
      // rather than silently retiring roots omitted by truncation.
      .slice(0, reporterModule.GROK_BUILD_WORKSPACE_LIMIT + 1)
      .map((folder) => folder.uri.fsPath);
    return scheduler.request(projectPaths, { retry });
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => sync()),
  );
  const heartbeat = setInterval(
    () => sync(false),
    reporterModule.GROK_BUILD_WORKSPACE_HEARTBEAT_INTERVAL_MS,
  );
  heartbeat.unref?.();
  activeHeartbeat = heartbeat;
  context.subscriptions.push({ dispose: () => clearInterval(heartbeat) });
  await sync();
}

async function deactivate() {
  const reporter = activeReporter;
  const scheduler = activeScheduler;
  activeReporter = undefined;
  activeScheduler = undefined;
  clearInterval(activeHeartbeat);
  activeHeartbeat = undefined;
  if (!reporter) return;
  await scheduler?.close();
  await reporter.shutdown().catch(() => undefined);
}

module.exports = { activate, createLatestOnlyScheduler, deactivate };
