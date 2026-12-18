import { isCompletionStatus, viewedReply } from "@coding-lights/shared";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_APP_PROJECT_ID, ANTIGRAVITY_APP_TASK_ID, ANTIGRAVITY_DESKTOP_UNREAD_SOURCE,
  ANTIGRAVITY_RUNNING_SETTLE_MS,
  ANTIGRAVITY_METADATA_SOURCE, ANTIGRAVITY_UNLINKED_PROJECT_ID, isAntigravityConversationId,
} from "@coding-lights/shared";
import {
  createDaemonAccessTokenCache, directLoopbackFetch, createWatcherClient, isStaleGenerationConflict,
} from "../shared/daemon-loopback.mjs";
import { resolveManagedNativeHelper, sqliteFamilyIsBounded, withStableReadonlySqliteSnapshot } from "../shared/sqlite-snapshot.mjs";
import { readCurrentRuntimeConfig } from "./current-private-file.mjs";
import { createWatcherPollLane } from "./watcher-poll-lane.mjs";

import { createAntigravityQuotaProbeEnhancer } from "./antigravity-quota-probe-enhancer.mjs";
import {
  readAntigravityRecovery, readAntigravityReceipts, readAntigravitySidebarProjects, readAntigravityTitles,
} from "./antigravity-enhancers.mjs";
import { observeEnhancer, runEnhancer, sourceHealth } from "../shared/enhancer-contract.mjs";
const SOURCE = "antigravity_watcher";
const APP_EXECUTABLE = "/Antigravity.app/Contents/MacOS/Antigravity";
const LEASE = "antigravity-macos";
const GENERATION = /^[0-9a-f]{32}$/u;
const ATTENTIONS = new Set(["waiting_approval", "waiting_input"]);
const MAX_FAMILY_BYTES = 512 * 1024 * 1024;
const METADATA_BUDGET_MS = 2_500;

async function resolveWorkspaceProjects(roots, supportDir, signal) {
  if (!roots.length) return [];
  const executable = resolveManagedNativeHelper();
  const projects = [];
  // Keep each batch within the native helper's 64 KiB input limit.
  for (let start = 0; start < roots.length;) {
    let end = start + 1;
    while (end < roots.length && end - start < 32 && Buffer.byteLength(JSON.stringify(roots.slice(start, end + 1))) <= 64 * 1024) end++;
    const output = await new Promise((resolve, reject) => {
      const child = execFile(executable, ["resolve-workspaces", supportDir], {
        signal, encoding: "utf8", env: { PATH: "/usr/bin:/bin" },
        timeout: 1500, killSignal: "SIGKILL", maxBuffer: 512 * 1024,
      }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin.on("error", reject);
      child.stdin.end(JSON.stringify(roots.slice(start, end)));
    });
    const resolved = JSON.parse(output);
    if (!Array.isArray(resolved) || resolved.length !== end - start) throw new Error("Invalid workspace resolution");
    projects.push(...resolved);
    start = end;
  }
  return projects;
}

export function createAntigravityWatcherLane({
  broker,
  env = process.env,
  homeDir = os.homedir(),
  readRuntimeConfig = readCurrentRuntimeConfig,
  probeCliQuota, onSourceHealth,
  quotaClock = () => performance.now(),
  quotaEnhancer = createAntigravityQuotaProbeEnhancer({ probe: probeCliQuota, now: quotaClock, onSourceHealth }),
  recovery = readAntigravityRecovery, receipts = readAntigravityReceipts,
  titles = readAntigravityTitles, sidebarProjects = readAntigravitySidebarProjects,
  inspectDatabase = withStableReadonlySqliteSnapshot,
  fetchImpl = directLoopbackFetch,
  tokenCache = createDaemonAccessTokenCache(),
  metadataBudgetMs = METADATA_BUDGET_MS,
  pause,
} = {}) {
  const client = createWatcherClient({
    daemonEventUrl: env.CODING_LIGHT_DAEMON_URL ?? env.CODING_LIGHT_DAEMON_EVENT_URL ?? "http://127.0.0.1:18765/event",
    env, platform: "darwin", tokenCache, fetchImpl,
  });

  let nextTaskCheck = 0;
  let nextSidebarProjectCheck = 0;
  const dormantBaselines = new Map();
  async function poll({ signal, laneSignal }) {
    const { rows, collectedAtMs } = await broker.getSnapshot({ signal });
    const appRows = rows.filter(row => row.commandName.startsWith("/") && row.commandName.endsWith(APP_EXECUTABLE)
      && !/^[ZX]/iu.test(row.state) && ANTIGRAVITY_APP_TASK_ID.test(`antigravity-app-process-${row.pid}-${row.startIdentity}`));
    const desktopOpen = appRows.length > 0;
    const liveCli = rows.filter(row => path.posix.basename(row.commandName) === "agy" && !/^[ZX]/iu.test(row.state));
    const liveTtys = new Set(liveCli.map(row => row.terminalTty?.replace(/^\/dev\//u, "")));
    const appOpen = desktopOpen || liveCli.length > 0;
    const response = await client.projects(appOpen ? LEASE : null, signal);
    if (!response.ok) throw new Error("Antigravity watcher request failed");
    const payload = await response.json();
    if (payload?.ok !== true || !Array.isArray(payload.data)
      || (payload.acknowledged_completions !== undefined && !Array.isArray(payload.acknowledged_completions))) {
      throw new Error("invalid presence snapshot");
    }
    const prior = payload.data.find(project => project?.project_id === ANTIGRAVITY_APP_PROJECT_ID);
    if (prior && !Array.isArray(prior.tasks)) throw new Error("invalid presence project");

    const seen = new Set();
    const publish = async (taskId, event, requestSignal = signal) => {
      const result = await client.post(JSON.stringify({
        project_id: ANTIGRAVITY_APP_PROJECT_ID, project_name: "Antigravity",
        task_id: taskId, agent: "antigravity", source: SOURCE, platform: "macos", ...event,
      }), requestSignal);
      let data = null;
      if (typeof result.json === "function") {
        try {
          data = await result.json();
        } catch {
          // Malformed JSON cannot verify delivery or a stale CAS conflict.
        }
      }
      if (result.ok && (typeof result.json !== "function" || data?.ok === true)) return "delivered";
      if (isStaleGenerationConflict(result.status, data)) return "conflict";
      const error = new Error("Antigravity watcher request failed");
      error.status = result.status;
      throw error;
    };
    for (const row of appRows) {
      const taskId = `antigravity-app-process-${row.pid}-${row.startIdentity}`;
      seen.add(taskId);
      await publish(taskId, { status: "idle", client_surface: "desktop", message: "Antigravity 已打开" });
    }
    for (const row of prior?.tasks ?? []) {
      if (row?.agent !== "antigravity" || row.source !== SOURCE || row.platform !== "macos"
        || !ANTIGRAVITY_APP_TASK_ID.test(row.task_id) || !GENERATION.test(row.generation)
        || seen.has(row.task_id) || !(Date.parse(row.updated_at) < collectedAtMs)) continue;
      await publish(row.task_id, { status: "inactive", expected_generation: row.generation });
    }
    const tasks = new Map();
    const delegatedProjectIds = new Set();
    for (const project of payload.data) {
      if (!Array.isArray(project?.tasks)) continue;
      for (const task of project.tasks) {
        if (task?.orchestrator_agent === "antigravity" && task.delegation_origin === "agent_executor"
          && task.current_status !== "inactive" && typeof task.project_id === "string") {
          delegatedProjectIds.add(task.project_id);
        }
        if (task?.agent === "antigravity" && (task.host === undefined || task.host === "direct")
          && typeof task.generation === "string" && GENERATION.test(task.generation)
          && isAntigravityConversationId(task.task_id) && typeof task.project_id === "string"
          && task.project_id === project.project_id) tasks.set(task.task_id, task);
      }
    }
    let deliveryFailed = false;
    const publishConversation = async (task, status, event, { affectsHealth = true, requestSignal = signal } = {}) => {
      if (signal.aborted || requestSignal.aborted) return false;
      try {
        return (await publish(task.task_id, {
          project_id: task.project_id, project_name: undefined, status, ...event,
        }, requestSignal)) === "delivered";
      } catch {
        if (affectsHealth) deliveryFailed = true;
        return false;
      }
    };
    // A cached process table cannot retire a task created or changed after collection began.
    for (const task of tasks.values()) {
      if (task.platform === "macos" && task.client_surface === "terminal" && /^tty[A-Za-z0-9]+$/u.test(task.terminal_tty)
        && Date.parse(task.updated_at) < collectedAtMs && !liveTtys.has(task.terminal_tty)) {
        await publishConversation(task, "inactive", { client_surface: "terminal", terminal_tty: task.terminal_tty,
          expected_generation: task.generation });
      }
    }
    const desktopTasks = [...tasks.values()].filter(task => task.platform === "macos"
      && task.client_surface === "desktop" && !task.terminal_tty);
    const now = Date.now();
    const eligible = desktopTasks.filter(task => {
      const normalized = String(task.current_status).toLowerCase();
      if (isCompletionStatus(normalized)) return true;
      if (desktopOpen && ATTENTIONS.has(normalized)) return true;
      const settled = now - Date.parse(task.updated_at) >= ANTIGRAVITY_RUNNING_SETTLE_MS;
      return (normalized === "running" && settled)
        || ((normalized === "idle" || (desktopOpen && normalized === "confirmed")) && settled);
    });
    // Rotate the bounded exact checks so long-running or persistently unread rows cannot starve later tasks.
    const offset = eligible.length > 32 ? nextTaskCheck % eligible.length : 0;
    const batch = eligible.slice(offset, offset + 32);
    if (offset && batch.length < 32) batch.push(...eligible.slice(0, 32 - batch.length));
    nextTaskCheck = offset + batch.length;
    // Rotate sidebar project UUID checks so >32 concurrent desktop sessions never starve.
    const projectOffset = desktopTasks.length > 32 ? nextSidebarProjectCheck % desktopTasks.length : 0;
    const sidebarProjectBatch = desktopTasks.slice(projectOffset, projectOffset + 32);
    if (projectOffset && sidebarProjectBatch.length < 32) {
      sidebarProjectBatch.push(...desktopTasks.slice(0, 32 - sidebarProjectBatch.length));
    }
    nextSidebarProjectCheck = projectOffset + sidebarProjectBatch.length;
    const pending = batch.filter(task => isCompletionStatus(String(task.current_status)));
    const waiting = batch.filter(task => ATTENTIONS.has(String(task.current_status).toLowerCase()));
    const running = batch.filter(task => String(task.current_status).toLowerCase() === "running");
    const dormant = batch.filter(task => ["confirmed", "idle"].includes(String(task.current_status).toLowerCase()));
    if (!appOpen && !desktopTasks.length) return { toolPresent: false, fastPoll: false, deliveryFailed };

    const { value: config } = await runEnhancer("antigravity.config", () => readRuntimeConfig({ env, signal }), onSourceHealth);
    observeEnhancer("antigravity.quota", quotaEnhancer && (() => quotaEnhancer.refresh({
      enabled: desktopOpen && config?.antigravityCliStatusLineQuotaAccessEnabled === true,
      quotas: payload.quotas, homeDir, signal: laneSignal,
    })));
    const hookAccess = config?.antigravityHookAccessEnabled === true;
    const titleAccess = Boolean(titles) && hookAccess && config?.antigravityConversationMetadataAccessEnabled === true;
    // Give optional display metadata its own bounded time budget so slow metadata posts never exhaust the core 12s poll timeout.
    const metadataDeadline = AbortSignal.timeout(metadataBudgetMs);
    const metadataSignal = AbortSignal.any([signal, metadataDeadline]);
    const presentMetadata = (task, fields) => publishConversation(task, "metadata", {
      source: ANTIGRAVITY_METADATA_SOURCE, client_surface: "desktop",
      expected_generation: task.generation, ...fields,
    }, { affectsHealth: false, requestSignal: metadataSignal });
    if (!titleAccess || !hookAccess) {
      for (const task of desktopTasks.filter(task => (!titleAccess && task.conversation)
        || (!hookAccess && task.antigravity_project_id)).slice(0, 32)) {
        if (metadataSignal.aborted) break;
        await presentMetadata(task, {
          ...(!titleAccess && task.conversation ? { conversation: null } : {}),
          ...(!hookAccess && task.antigravity_project_id ? { antigravity_project_id: null } : {}),
        });
      }
    }
    if ((!recovery && !receipts && !titleAccess && !sidebarProjects) || !hookAccess
      || (!appOpen && !pending.length && !running.length && !dormant.length && !titleAccess)) {
      return { toolPresent: appOpen, fastPoll: false, deliveryFailed };
    }

    const databasePath = path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db");
    let observation;
    try {
      signal.throwIfAborted();
      if (path.isAbsolute(databasePath) && sqliteFamilyIsBounded(databasePath, MAX_FAMILY_BYTES)) {
        observation = inspectDatabase(databasePath, db => {
          const exactRows = new Map();
          const facts = observeEnhancer("antigravity.recovery", recovery && (() => recovery(db, {
            pending, dormant, running, waiting, desktopOpen, tasks, now, signal, dormantBaselines, acknowledgements: payload.acknowledged_completions, exactRows,
          })));
          sourceHealth("antigravity.recovery", facts.value?.lifecycleReadComplete === false ? "unavailable" : facts.health.status, onSourceHealth);
          const read = observeEnhancer("antigravity.receipt", receipts && (() => receipts(db, pending, now, exactRows)), onSourceHealth);
          const presentation = observeEnhancer("antigravity.title", titleAccess && (() => titles(db, desktopTasks)), onSourceHealth);
          let projectLinks = [];
          if (sidebarProjects) {
            try { projectLinks = sidebarProjects(db, sidebarProjectBatch); }
            catch { /* Sidebar project UUIDs are optional jump hints; never degrade core monitoring. */ }
          }
          return {
            ...(facts.value ?? { idle: new Set(), archived: new Set(), retired: new Set(),
              resumedRunning: new Set(), attentionUpdates: [], unread: [], newConversations: [], dormantBaselineUpdates: [] }),
            viewed: read.value ?? [], titles: presentation.value ?? [], sidebarProjects: projectLinks,
          };
        }, { maxFamilyBytes: MAX_FAMILY_BYTES });
      }
    } catch { /* An unavailable snapshot leaves current lifecycle events intact. */ }
    if (!observation) {
      for (const [source, enabled] of [["recovery", recovery], ["receipt", receipts], ["title", titleAccess]]) {
        sourceHealth("antigravity." + source, enabled ? "unavailable" : "disabled", onSourceHealth);
      }
      return { toolPresent: appOpen, fastPoll: false, deliveryFailed };
    }
    const mutatedTasks = new Set([
      ...observation.idle, ...observation.viewed, ...observation.archived,
      ...observation.retired, ...observation.resumedRunning,
      ...observation.attentionUpdates.map(item => item.task),
      ...observation.unread.flatMap(row => {
        const tracked = tasks.get(row.id);
        return tracked ? [tracked] : [];
      }),
    ]);
    if (!desktopOpen) {
      dormantBaselines.clear();
    } else {
      const currentDormantIds = new Set(desktopTasks
        .filter(task => ["confirmed", "idle"].includes(String(task.current_status).toLowerCase()))
        .map(task => task.task_id));
      for (const id of dormantBaselines.keys()) {
        if (!currentDormantIds.has(id)) dormantBaselines.delete(id);
      }
      for (const [id, baseline] of observation.dormantBaselineUpdates) {
        if (currentDormantIds.has(id)) dormantBaselines.set(id, baseline);
      }
    }
    const sidebarProjectByTask = new Map(observation.sidebarProjects);
    const syncedSidebarProjects = new Set();
    const inlineSidebarProject = task => {
      const value = sidebarProjectByTask.get(task);
      return typeof value === "string" ? { antigravity_project_id: value } : {};
    };
    for (const task of observation.retired) {
      if (await publishConversation(task, "inactive", { expected_generation: task.generation })) {
        dormantBaselines.delete(task.task_id);
      }
    }
    for (const task of observation.resumedRunning) {
      const projectField = inlineSidebarProject(task);
      if (await publishConversation(task, "running", {
        client_surface: "desktop", message: "Antigravity 正在运行", expected_generation: task.generation,
        ...projectField,
      })) {
        dormantBaselines.delete(task.task_id);
        if (projectField.antigravity_project_id) syncedSidebarProjects.add(task);
      }
    }
    for (const { task, status } of observation.attentionUpdates) {
      const projectField = inlineSidebarProject(task);
      if (await publishConversation(task, status, {
        client_surface: "desktop",
        message: status === "waiting_approval" ? "等待你授权" : "等待你回答",
        expected_generation: task.generation,
        ...projectField,
      })) {
        dormantBaselines.delete(task.task_id);
        if (projectField.antigravity_project_id) syncedSidebarProjects.add(task);
      }
    }
    for (const task of observation.idle) {
      const projectField = inlineSidebarProject(task);
      if (await publishConversation(task, "idle", {
        client_surface: "desktop", expected_generation: task.generation,
        ...projectField,
      }) && projectField.antigravity_project_id) {
        syncedSidebarProjects.add(task);
      }
    }
    for (const task of observation.viewed) {
      if (observation.retired.has(task) || observation.archived.has(task)
        || observation.attentionUpdates.some(update => update.task === task)) continue;
      const receipt = viewedReply(task.generation, task.completion_id);
      await publishConversation(task, receipt.status, receipt);
    }
    for (const task of observation.archived) {
      if (await publishConversation(task, "inactive", {
        source: ANTIGRAVITY_DESKTOP_UNREAD_SOURCE, expected_generation: task.generation,
      })) {
        dormantBaselines.delete(task.task_id);
      }
    }
    let publishedUnread = false;
    let publishedConversation = observation.attentionUpdates.length > 0;
    try {
      signal.throwIfAborted();
      const supportDir = env.CODING_LIGHT_SUPPORT_DIR || env.CODING_LIGHT_APP_SUPPORT_DIR
        || path.join(homeDir, "Library", "Application Support", "CodingLights");
      const allBackfill = [...observation.unread, ...observation.newConversations];
      const roots = [...new Set(allBackfill.flatMap(row => row.root ? [row.root] : []))];
      const projects = new Map((await resolveWorkspaceProjects(roots, supportDir, signal))
        .map((project, index) => [roots[index], project]));
      for (const row of observation.newConversations) {
        if (signal.aborted) break;
        const [projectId, projectName, cwd] = projects.get(row.root) ?? [];
        const linked = projectId && ![ANTIGRAVITY_APP_PROJECT_ID, ANTIGRAVITY_UNLINKED_PROJECT_ID].includes(projectId);
        if (row.requiresDelegation && (!linked || !delegatedProjectIds.has(projectId))) continue;
        await publishConversation({
          project_id: linked ? projectId : ANTIGRAVITY_UNLINKED_PROJECT_ID, task_id: row.id,
        }, row.status, {
          project_name: linked ? projectName : "未关联项目", cwd: linked ? cwd : "",
          client_surface: "desktop",
          ...(row.sidebarProjectId ? { antigravity_project_id: row.sidebarProjectId } : {}),
          message: row.status === "running" ? "Antigravity 正在运行" : row.status === "waiting_approval" ? "等待你授权" : "等待你回答",
        });
        publishedConversation = true;
      }
      for (const row of observation.unread) {
        if (signal.aborted) break;
        const [projectId, projectName, cwd] = projects.get(row.root) ?? [];
        const linked = projectId && ![ANTIGRAVITY_APP_PROJECT_ID, ANTIGRAVITY_UNLINKED_PROJECT_ID].includes(projectId);
        await publishConversation({
          project_id: linked ? projectId : ANTIGRAVITY_UNLINKED_PROJECT_ID, task_id: row.id,
        }, "waiting_confirm", {
          project_name: linked ? projectName : "未关联项目", cwd: linked ? cwd : "",
          source: ANTIGRAVITY_DESKTOP_UNREAD_SOURCE, client_surface: "desktop",
          ...(row.sidebarProjectId ? { antigravity_project_id: row.sidebarProjectId } : {}),
          completion_id: row.completionId, timestamp: new Date(row.modifiedMs).toISOString(),
          ...(row.expectedGeneration ? { expected_generation: row.expectedGeneration } : {}),
        });
        publishedUnread = true;
      }
    } catch { /* Workspace resolution is retried on the next poll. */ }
    // Run optional display metadata updates AFTER core lifecycle/backfill, bounded by the independent metadata budget.
    const metadataUpdates = new Map();
    for (const [task, conversation] of observation.titles) {
      if (!mutatedTasks.has(task)) metadataUpdates.set(task, { conversation });
    }
    let deferredSidebarProject = false;
    for (const [task, sidebarProject] of observation.sidebarProjects) {
      if (syncedSidebarProjects.has(task)) continue;
      if (!mutatedTasks.has(task)) {
        const entry = metadataUpdates.get(task) ?? {};
        entry.antigravity_project_id = sidebarProject;
        metadataUpdates.set(task, entry);
      } else {
        deferredSidebarProject = true;
      }
    }
    for (const [task, fields] of metadataUpdates) {
      if (metadataSignal.aborted) break;
      await presentMetadata(task, fields);
    }
    return {
      toolPresent: appOpen,
      deliveryFailed,
      fastPoll: pending.length > 0 || running.length > 0 || waiting.length > 0
        || publishedUnread || publishedConversation || observation.resumedRunning.size > 0
        || deferredSidebarProject,
    };
  }

  const lane = createWatcherPollLane({ poll, assertOwnership() {}, pause });
  return {
    wake() {
      lane.wake?.();
    },
    async start({ signal, reportHealth } = {}) {
      const stop = new AbortController();
      try {
        await lane.start({ signal: AbortSignal.any([signal, stop.signal]), reportHealth });
      } finally {
        stop.abort();
        await quotaEnhancer?.settled?.();
      }
    },
  };
}
