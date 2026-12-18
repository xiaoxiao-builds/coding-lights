import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
// Self-contained VSIX archive has no node_modules; these two Node-only helpers are bundled by grok-build-vsix.mjs.
import {
  createDaemonAccessTokenCache,
  directLoopbackFetch,
  createWatcherClient,
  reportWatcherEvent,
} from "../../../packages/platform/src/shared/daemon-loopback.mjs";
import { resolveProjectIdentity } from "../../../packages/platform/src/shared/project-identity.mjs";

export const GROK_BUILD_WORKSPACE_HEARTBEAT_INTERVAL_MS = 60_000;
export const GROK_BUILD_WORKSPACE_LIMIT = 32;
export const GROK_BUILD_WORKSPACE_REPORT_CONCURRENCY = 4;
const GROK_BUILD_WORKSPACE_SOURCE = "grok_build_workspace_watcher";
const GROK_BUILD_WORKSPACE_LEASE_PREFIX = "grok-build-workspace-";
const GROK_BUILD_WORKSPACE_TASK_PREFIX = "grok-build-workspace-";
const DEFAULT_DAEMON_EVENT_URL = "http://127.0.0.1:8765/event";
const WINDOW_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;
const CONTENT_IDENTITY_PATTERN = /^[0-9a-f]{64}$/u;
const WATCHER_LEASE_PATTERN = /^grok-build-workspace-[0-9a-f]{64}$/u;

export function grokBuildWorkspaceWatcherLease(contentIdentityValue) {
  const contentIdentity = String(contentIdentityValue || "").trim();
  if (!CONTENT_IDENTITY_PATTERN.test(contentIdentity)) {
    throw new Error("Grok Build workspace extension content identity is invalid");
  }
  return `${GROK_BUILD_WORKSPACE_LEASE_PREFIX}${contentIdentity}`;
}

export function grokBuildWorkspaceTaskId(windowIdValue, canonicalProjectPath) {
  const windowId = normalizeWindowId(windowIdValue);
  if (!windowId || !canonicalProjectPath) return "";
  const digest = createHash("sha256")
    .update(
      `coding-lights/grok-build-workspace/v1\0${windowId}\0${canonicalProjectPath}`,
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
  return `${GROK_BUILD_WORKSPACE_TASK_PREFIX}${digest}`;
}

export function buildGrokBuildWorkspaceSnapshot({
  projectPaths = [],
  windowId,
  previousEvents = [],
  nowIso = new Date().toISOString(),
  platform = process.platform,
} = {}) {
  const safeWindowId = normalizeWindowId(windowId);
  if (!safeWindowId) throw new Error("Grok Build workspace window identity is invalid");
  if (!Array.isArray(projectPaths) || projectPaths.length > GROK_BUILD_WORKSPACE_LIMIT) {
    throw new Error("Grok Build workspace list exceeded its bounded limit");
  }
  if (!Array.isArray(previousEvents) || previousEvents.length > GROK_BUILD_WORKSPACE_LIMIT) {
    throw new Error("Grok Build previous workspace list exceeded its bounded limit");
  }
  const eventPlatform = normalizePlatform(platform);
  const identityPlatform = platform === "win32" ? "win32" : "darwin";
  const currentEvents = [];
  const currentKeys = new Set();

  for (const projectPath of projectPaths) {
    const identity = resolveProjectIdentity(projectPath, {
      platform: identityPlatform,
    });
    if (!identity || currentKeys.has(identity.canonicalPath)) continue;
    currentKeys.add(identity.canonicalPath);
    currentEvents.push({
      project_id: identity.projectId,
      project_name: identity.projectName,
      task_id: grokBuildWorkspaceTaskId(safeWindowId, identity.canonicalPath),
      agent: "grok-build",
      status: "idle",
      message: "Grok Build 已打开项目",
      cwd: identity.projectPath,
      source: GROK_BUILD_WORKSPACE_SOURCE,
      platform: eventPlatform,
      timestamp: nowIso,
    });
  }

  const currentTaskIds = new Set(currentEvents.map((event) => event.task_id));
  const inactiveEvents = previousEvents
    .filter((event) => (
      event?.source === GROK_BUILD_WORKSPACE_SOURCE
      && !currentTaskIds.has(event.task_id)
    ))
    .map((event) => ({
      ...event,
      status: "inactive",
      message: "Grok Build 已关闭项目",
      timestamp: nowIso,
    }));

  return { currentEvents, inactiveEvents };
}

export async function reportGrokBuildWorkspaceEvents(
  events,
  {
    daemonEventUrl = DEFAULT_DAEMON_EVENT_URL,
    fetchImpl = directLoopbackFetch,
    env = process.env,
    platform = process.platform,
    homeDir = env.HOME || os.homedir(),
    tokenCache,
  } = {},
) {
  if (!Array.isArray(events) || events.length > GROK_BUILD_WORKSPACE_LIMIT * 2) {
    throw new Error("Grok Build workspace event batch exceeded its bounded limit");
  }
  if (events.length === 0) return [];
  const client = createWatcherClient({
    daemonEventUrl, fetchImpl, tokenCache, platform, homeDir,
    env: installedDaemonTokenEnvironment(env, platform, homeDir),
  });
  const results = new Array(events.length);
  let nextIndex = 0;

  const reportNext = async () => {
    while (nextIndex < events.length) {
      const index = nextIndex;
      nextIndex += 1;
      const event = events[index];
      try {
        results[index] = await reportWatcherEvent(client, event);
      } catch {
        results[index] = { ok: false, status: null, event };
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(GROK_BUILD_WORKSPACE_REPORT_CONCURRENCY, events.length) },
      () => reportNext(),
    ),
  );
  return results;
}

export async function reportGrokBuildWorkspaceLease({
  watcherLease,
  daemonEventUrl = DEFAULT_DAEMON_EVENT_URL,
  fetchImpl = directLoopbackFetch,
  env = process.env,
  platform = process.platform,
  homeDir = env.HOME || os.homedir(),
  tokenCache,
} = {}) {
  const safeWatcherLease = String(watcherLease || "").trim();
  if (!WATCHER_LEASE_PATTERN.test(safeWatcherLease)) {
    throw new Error("Grok Build workspace watcher lease is invalid");
  }
  const client = createWatcherClient({
    daemonEventUrl, fetchImpl, tokenCache, platform, homeDir,
    env: installedDaemonTokenEnvironment(env, platform, homeDir),
  });
  const response = await client.projects(safeWatcherLease);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return Boolean(response.ok)
    && data?.ok === true
    && Array.isArray(data?.watcher_leases)
    && data.watcher_leases.includes(safeWatcherLease);
}

export class GrokBuildWorkspaceReporter {
  constructor(options = {}) {
    this.windowId = normalizeWindowId(options.windowId);
    if (!this.windowId) throw new Error("Grok Build workspace window identity is invalid");
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? this.env.HOME ?? os.homedir();
    this.daemonEventUrl = options.daemonEventUrl ?? DEFAULT_DAEMON_EVENT_URL;
    this.fetchImpl = options.fetchImpl ?? directLoopbackFetch;
    this.tokenCache = options.tokenCache ?? createDaemonAccessTokenCache();
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.watcherLease = grokBuildWorkspaceWatcherLease(options.contentIdentity);
    this.previousEvents = [];
  }

  async sync(projectPaths, { reportLease = true, isCurrent = () => true } = {}) {
    const snapshot = buildGrokBuildWorkspaceSnapshot({
      projectPaths,
      windowId: this.windowId,
      previousEvents: this.previousEvents,
      nowIso: this.nowIso(),
      platform: this.platform,
    });
    const deliveryOptions = {
      daemonEventUrl: this.daemonEventUrl,
      fetchImpl: this.fetchImpl,
      env: this.env,
      platform: this.platform,
      homeDir: this.homeDir,
      tokenCache: this.tokenCache,
    };
    // Settle retirement before admitting a different root set. A failed or
    // uncertain idle delivery may already exist in the daemon, so previousEvents
    // is the bounded set of possible remote owners, not just acknowledged rows.
    const retired = await reportGrokBuildWorkspaceEvents(snapshot.inactiveEvents, deliveryOptions);
    const retiredIds = new Set(retired.filter((result) => result.ok).map((result) => result.event.task_id));
    this.previousEvents = this.previousEvents.filter((event) => !retiredIds.has(event.task_id));
    if (retired.some((result) => !result.ok) || !isCurrent()) {
      return { ...snapshot, events: snapshot.inactiveEvents, results: retired, leaseReported: false, delivered: false };
    }
    // At most 32 possible owners are retained, including transport-uncertain
    // writes. No new roots are sent while old retirement remains unconfirmed.
    this.previousEvents = snapshot.currentEvents;
    const current = await reportGrokBuildWorkspaceEvents(snapshot.currentEvents, deliveryOptions);
    const events = [...snapshot.inactiveEvents, ...snapshot.currentEvents];
    const results = [...retired, ...current];
    const eventsReported = results.every((result) => result.ok);
    const leaseReported = eventsReported
      && snapshot.currentEvents.length > 0
      && reportLease
      && isCurrent()
      && await reportGrokBuildWorkspaceLease({
        watcherLease: this.watcherLease,
        daemonEventUrl: this.daemonEventUrl,
        fetchImpl: this.fetchImpl,
        env: this.env,
        platform: this.platform,
        homeDir: this.homeDir,
        tokenCache: this.tokenCache,
      }).catch(() => false);
    const delivered = eventsReported && isCurrent()
      && (!reportLease || snapshot.currentEvents.length === 0 || leaseReported);
    return { ...snapshot, events, results, leaseReported, delivered };
  }

  async shutdown() {
    return this.sync([], { reportLease: false });
  }
}

function installedDaemonTokenEnvironment(env, platform, homeDir) {
  if (env.CODING_LIGHT_ACCESS_TOKEN || env.CODING_LIGHT_ACCESS_TOKEN_FILE) return env;
  if (platform !== "darwin") return env;
  return {
    ...env,
    CODING_LIGHT_ACCESS_TOKEN_FILE: path.join(
      homeDir,
      "Library",
      "Application Support",
      "CodingLights",
      "daemon-access-token",
    ),
  };
}

function normalizeWindowId(value) {
  const normalized = String(value || "").trim().normalize("NFC");
  return WINDOW_ID_PATTERN.test(normalized) ? normalized : "";
}

function normalizePlatform(platform) {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  throw new Error(`Unsupported Grok Build workspace platform: ${platform}`);
}
