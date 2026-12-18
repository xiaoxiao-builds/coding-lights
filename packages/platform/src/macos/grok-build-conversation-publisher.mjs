import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isCompletionStatus } from "@coding-lights/shared";
import { createGrokBuildReadReceiptEnhancer } from "./grok-build-read-receipt-enhancer.mjs";
import { runEnhancer } from "../shared/enhancer-contract.mjs";
import { readPrivateRuntimeConfig } from "@coding-lights/shared/private-config";
import {
  createGrokMoltenQuotaObserver,
  readGrokBuildConversationPresentations,
  readGrokBuildConversationViewStates,
} from "@coding-lights/grok-build/conversation-metadata";
import { sqliteFamilyIsBounded, withStableReadonlySqliteSnapshot } from "../shared/sqlite-snapshot.mjs";
import { TASK_GENERATION_PATTERN, eventKey } from "../shared/process-watcher.mjs";
import { isGrokBuildHookTask } from "../shared/grok-build-task.mjs";

const GROK_BUILD_WATCHER_SOURCE = "grok_build_macos_watcher";
const GROK_BUILD_HOOK_TASK_PREFIX = "grok-build-hook-";
const CONVERSATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const VIEW_POLL_INTERVAL_MS = 2_500;
const GROK_BUILD_STOP_HOOK_LAG_TOLERANCE_MS = 10_000;
const GROK_BUILD_ARCHIVE_ACTIVITY_GRACE_MS = 5_000;
const MAX_SEEN_UNREAD = 128;

function grokBuildMetadataSourceIdentity(homeDir, ids = []) {
  const files = [
    path.join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"),
  ];
  for (const id of ids) {
    if (typeof id === "string" && CONVERSATION_UUID.test(id)) {
      files.push(path.join(homeDir, ".grok", "agent-host-daemon", "sessions", id, "session.sqlite"));
    }
  }
  return files.flatMap(database => [database, `${database}-wal`]).map(filename => {
    try { const st = fs.lstatSync(filename); return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`; }
    catch { return "missing"; }
  }).join("/");
}

const defaultReadPresentations = (ids, options = {}) => readGrokBuildConversationPresentations(ids, {
  inspectDatabase: withStableReadonlySqliteSnapshot,
  isDatabaseBounded: sqliteFamilyIsBounded,
  ...options,
});

const defaultReadViewStates = (ids, options = {}) => readGrokBuildConversationViewStates(ids, {
  inspectDatabase: withStableReadonlySqliteSnapshot,
  isDatabaseBounded: sqliteFamilyIsBounded,
  ...options,
});

/** Reuse current-task reconciliation for independent presentation and view evidence. */
export function createGrokBuildConversationPublisher({
  readConfig = () => readPrivateRuntimeConfig(),
  readPresentations = defaultReadPresentations,
  readViewStates = defaultReadViewStates,
  observeMoltenQuota,
  createReadReceipt = createGrokBuildReadReceiptEnhancer,
  onSourceHealth,
  sourceIdentity = grokBuildMetadataSourceIdentity,
  now = () => performance.now(),
  homeDir = os.homedir(),
  postEvent,
  deliverEvent,
} = {}) {
  const moltenObserver = observeMoltenQuota === undefined ? createGrokMoltenQuotaObserver({ homeDir }) : observeMoltenQuota;
  let lastReadAt = -Infinity, misses = 0, retryAt = 0;
  let lastViewReadAt = -Infinity;
  let lastQuotaReadAt = -Infinity;
  const queriedPresentationIds = new Set();
  const queriedPendingPresentationGenerations = new Map();
  const deliverTaskEvent = async (event) => {
    try {
      const outcome = deliverEvent ? await deliverEvent(event) : await postEvent(event);
      if (outcome === "delivered" || outcome === true || outcome === undefined) return "delivered";
      if (outcome === "conflict") return "conflict";
      return "failed";
    } catch {
      return "failed";
    }
  };
  const receipt = readViewStates && createReadReceipt?.({
    readViewStates, sourceIdentity, homeDir, confirmViewed: deliverTaskEvent, taskKey: eventKey,
  });
  let archivedCursor = 0;
  async function retireArchivedTasks(tasks) {
    if (!tasks.length) return { deliveryFailed: false };
    const candidates = Array.from({ length: Math.min(8, tasks.length) }, (_, i) => tasks[(archivedCursor + i) % tasks.length]);
    archivedCursor = (archivedCursor + candidates.length) % tasks.length;
    const ids = candidates.map(task => task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length));
    const before = sourceIdentity(homeDir, ids);
    const observation = readViewStates(ids, { enabled: true, homeDir });
    if (sourceIdentity(homeDir, ids) !== before) return { deliveryFailed: false };
    let deliveryFailed = false;
    for (const task of candidates) {
      const state = observation.states.get(task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length));
      if (state?.isArchived !== 1) continue;
      const taskUpdatedMs = Date.parse(task.updated_at);
      if (
        Number.isSafeInteger(state.lastUpdatedAtMs)
        && Number.isFinite(taskUpdatedMs)
        && taskUpdatedMs > state.lastUpdatedAtMs + GROK_BUILD_ARCHIVE_ACTIVITY_GRACE_MS
      ) {
        continue;
      }
      const outcome = await deliverTaskEvent({
        project_id: task.project_id, task_id: task.task_id, agent: "grok-build", platform: "macos",
        source: GROK_BUILD_WATCHER_SOURCE, status: "inactive", expected_generation: task.generation,
      });
      if (outcome === "failed") deliveryFailed = true;
    }
    return { deliveryFailed };
  }

  return async ({tasks = [], retiring = new Set(), present = false, onDeliveryFailed, onReceiptDeliveryFailed} = {}) => {
    const reportDeliveryFailure = onDeliveryFailed ?? onReceiptDeliveryFailed;
    let fastViewPoll = false;
    try {
      const eligible = tasks.filter(task => task?.platform === "macos" && isGrokBuildHookTask(task)
        && (task.host === undefined || task.host === "direct")
        && !task.terminal_tty && typeof task.generation === "string" && TASK_GENERATION_PATTERN.test(task.generation)
        && CONVERSATION_UUID.test(task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length)) && typeof task.project_id === "string" && task.project_id
        && task.current_status !== "inactive" && !retiring.has(eventKey(task)));
      const pending = eligible.filter(task => task.client_surface !== "terminal"
        && isCompletionStatus(String(task.current_status)));
      const archivedCandidates = eligible.filter(task => task.client_surface !== "terminal"
        && task.source === "grok_build_hook_activity"
        && String(task.current_status).toLowerCase() === "running");
      const confirmedTasks = eligible.filter(task => task.client_surface !== "terminal"
        && task.source === "ui_user_ack"
        && String(task.current_status).toLowerCase() === "confirmed");
      const failedQuotaCandidates = eligible.filter(task => task.client_surface !== "terminal"
        && ["failed", "error"].includes(String(task.current_status).toLowerCase()));
      receipt?.retain(pending);
      if (!eligible.length) return false;
      const enabled = readConfig()?.grokBuildConversationMetadataAccessEnabled === true;
      const candidates = enabled ? eligible.slice(0, 32) : eligible;
      // Disabling privacy access must promptly revoke any existing presentation.
      if (!enabled) {
        lastReadAt = -Infinity; misses = 0; retryAt = 0;
        queriedPresentationIds.clear();
        queriedPendingPresentationGenerations.clear();
        lastViewReadAt = -Infinity;
        lastQuotaReadAt = -Infinity;
        archivedCursor = 0;
        receipt?.reset();
        moltenObserver?.reset?.();
      }
      if (enabled && !present) return false;
      const timestamp = now();
      if (enabled && failedQuotaCandidates.length > 0 && timestamp - lastQuotaReadAt >= VIEW_POLL_INTERVAL_MS) {
        lastQuotaReadAt = timestamp;
        const quotaRun = await runEnhancer("grok-build.quota", moltenObserver && (async () => {
          const outcomes = moltenObserver.observe({ enabled: true });
          let deliveryFailed = false;
          for (const task of failedQuotaCandidates) {
            const outcome = outcomes.get(task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length));
            if (!outcome || outcome.outcome !== "resource_exhausted") continue;
            const taskUpdatedMs = Date.parse(task.updated_at);
            if (
              Number.isFinite(taskUpdatedMs)
              && outcome.timestampMs < taskUpdatedMs - GROK_BUILD_STOP_HOOK_LAG_TOLERANCE_MS
            ) {
              continue;
            }
            const delivered = await deliverTaskEvent({
              project_id: task.project_id,
              task_id: task.task_id,
              agent: "grok-build",
              platform: "macos",
              source: GROK_BUILD_WATCHER_SOURCE,
              status: "rate_limit_blocked",
              message: "Grok Build 额度受限",
              expected_generation: task.generation,
            });
            if (delivered === "failed") deliveryFailed = true;
          }
          return { deliveryFailed };
        }), onSourceHealth);
        if (quotaRun?.value?.deliveryFailed) reportDeliveryFailure?.();
      }
      const receiptBudget = 32 - Math.min(8, archivedCandidates.length);
      fastViewPoll = Boolean(receipt) && enabled && pending.length > 0;
      if (fastViewPoll && timestamp - lastViewReadAt >= VIEW_POLL_INTERVAL_MS) {
        lastViewReadAt = timestamp;
        const receiptRun = await runEnhancer(
          "grok-build.receipt",
          () => receipt.acknowledgeViewedTasks(pending, confirmedTasks, receiptBudget),
          onSourceHealth,
        );
        if (receiptRun?.value?.deliveryFailed) reportDeliveryFailure?.();
        const archiveRun = await runEnhancer("grok-build.archive", readViewStates && (() => retireArchivedTasks(archivedCandidates)), onSourceHealth);
        if (archiveRun?.value?.deliveryFailed) reportDeliveryFailure?.();
      } else if (
        enabled
        && !fastViewPoll
        && (archivedCandidates.length > 0 || confirmedTasks.length > 0)
        && timestamp - lastViewReadAt >= 15_000
      ) {
        lastViewReadAt = timestamp;
        const receiptRun = await runEnhancer("grok-build.receipt", receipt && (() => receipt.acknowledgeViewedTasks([], confirmedTasks, receiptBudget)), onSourceHealth);
        if (receiptRun?.value?.deliveryFailed) reportDeliveryFailure?.();
        const archiveRun = await runEnhancer("grok-build.archive", readViewStates && (() => retireArchivedTasks(archivedCandidates)), onSourceHealth);
        if (archiveRun?.value?.deliveryFailed) reportDeliveryFailure?.();
      }
      await runEnhancer("grok-build.title", readPresentations && (async () => {
        const hasNewUntitledCandidate = enabled && misses === 0 && candidates.some(task => {
          if (task.conversation?.title) return false;
          const id = task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length);
          if (!queriedPresentationIds.has(id)) return true;
          const isPending = isCompletionStatus(String(task.current_status));
          return isPending && queriedPendingPresentationGenerations.get(eventKey(task)) !== task.generation;
        });
        if (enabled && (timestamp < retryAt || (!hasNewUntitledCandidate && timestamp - lastReadAt < 15_000))) {
          return;
        }
        let values = new Map();
        if (enabled) {
          lastReadAt = timestamp;
          const candidateIds = candidates.map(task => task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length));
          for (const task of candidates) {
            const id = task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length);
            queriedPresentationIds.add(id);
            if (queriedPresentationIds.size > MAX_SEEN_UNREAD) {
              queriedPresentationIds.delete(queriedPresentationIds.keys().next().value);
            }
            if (isCompletionStatus(String(task.current_status))) {
              queriedPendingPresentationGenerations.set(eventKey(task), task.generation);
              if (queriedPendingPresentationGenerations.size > MAX_SEEN_UNREAD) {
                queriedPendingPresentationGenerations.delete(queriedPendingPresentationGenerations.keys().next().value);
              }
            }
          }
          try {
            const sourceBefore = sourceIdentity(homeDir, candidateIds);
            values = readPresentations(candidateIds, {enabled: true, homeDir});
            if (sourceIdentity(homeDir, candidateIds) !== sourceBefore) values = new Map();
          }
          catch { values = new Map(); }
          if ([...values.values()].some(value => value !== null && value !== undefined)) { misses = 0; retryAt = 0; }
          else { misses = Math.min(4, misses + 1); retryAt = timestamp + Math.min(120_000, 15_000 * (2 ** (misses - 1))); }
        }
        let attempted = 0;
        for (const task of candidates) {
          const conversation = values.get(task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length)) ?? null;
          const signature = value => value ? JSON.stringify([value.id, value.title ?? null, value.parent_id ?? null, value.parent_title ?? null, value.relation ?? null]) : "null";
          if (signature(conversation) === signature(task.conversation)) continue;
          if (attempted++ >= 8) break;
          try { await postEvent({project_id: task.project_id, task_id: task.task_id, agent: "grok-build", platform: "macos",
            source: "grok_build_metadata", status: "metadata", client_surface: "desktop", expected_generation: task.generation, conversation}); }
          catch { /* Optional labels never interrupt lifecycle delivery or emit content. */ }
        }
      }), onSourceHealth);
    } catch { /* Optional conversation observations never change monitoring health. */ }
    return fastViewPoll;
  };
}

