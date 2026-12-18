import { createReadMarkers } from "../shared/read-markers.mjs";
import { viewedReply } from "@coding-lights/shared";
// All acknowledgements carry the generation that supplied the unread baseline.
export function createGrokBuildReadReceiptEnhancer({ readViewStates, homeDir, sourceIdentity, confirmViewed, taskKey }) {
  const MAX_SEEN_UNREAD = 128;
  const GROK_BUILD_HOOK_TASK_PREFIX = "grok-build-hook-";
  let pendingCursor = 0;
  const seenUnreadByTaskKey = new Map();
  const readMarkers = createReadMarkers(10_000);

  function takeRotatingSlice(items, limit, cursor) {
    if (limit <= 0 || items.length === 0) return { slice: [], nextCursor: 0 };
    if (items.length <= limit) return { slice: items, nextCursor: 0 };
    const start = cursor % items.length;
    const slice = [];
    for (let index = 0; index < limit; index += 1) {
      slice.push(items[(start + index) % items.length]);
    }
    return { slice, nextCursor: (start + limit) % items.length };
  }

  async function acknowledgeViewedTasks(tasks, confirmedTasks = [], budget = 32) {
    const pendingPick = takeRotatingSlice(tasks, budget, pendingCursor);
    pendingCursor = pendingPick.nextCursor;
    const pendingSlice = pendingPick.slice;
    const confirmedCap = Math.max(0, budget - pendingSlice.length);
    const confirmedSlice = confirmedTasks.slice(0, confirmedCap);
    const queryIds = [...new Set([
      ...pendingSlice.map(task => task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length)),
      ...confirmedSlice.map(task => task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length)),
    ])].slice(0, 32);
    if (!queryIds.length) return;
    let observation;
    try {
      const sourceBefore = sourceIdentity(homeDir, queryIds);
      observation = readViewStates(queryIds, { enabled: true, homeDir });
      if (sourceIdentity(homeDir, queryIds) !== sourceBefore) return;
    } catch { return; }
    const confirmedMarkerMs = (state) => {
      const candidates = [state?.lastUpdatedAtMs, state?.marksAtMs].filter(Number.isSafeInteger);
      return candidates.length ? Math.max(...candidates) : null;
    };
    for (const task of confirmedSlice) {
      const state = observation.states.get(task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length));
      if (state && state.hasUnreadMessages === 0) {
        readMarkers.remember(taskKey(task), confirmedMarkerMs(state));
      }
    }
    let deliveryFailed = false;
    for (const task of pendingSlice) {
      const id = task.task_id.slice(GROK_BUILD_HOOK_TASK_PREFIX.length);
      const state = observation.states.get(id);
      if (!state) continue;
      const key = taskKey(task);
      if (state.hasUnreadMessages === 1) {
        seenUnreadByTaskKey.set(key, task.generation);
        if (seenUnreadByTaskKey.size > MAX_SEEN_UNREAD) {
          seenUnreadByTaskKey.delete(seenUnreadByTaskKey.keys().next().value);
        }
        continue;
      }
      if (state.hasUnreadMessages !== 0) continue;
      const taskUpdatedMs = Date.parse(task.updated_at);
      const selectedCurrentCompletion = observation.selectedAgentId === id
        && readMarkers.isCurrent(key, taskUpdatedMs, state.lastUpdatedAtMs);
      const markedReadCurrentCompletion = readMarkers.isCurrent(key, taskUpdatedMs, state.marksAtMs)
        && (!Number.isSafeInteger(state.lastUpdatedAtMs) || state.marksAtMs >= state.lastUpdatedAtMs);
      if (
        seenUnreadByTaskKey.get(key) !== task.generation
        && !selectedCurrentCompletion
        && !markedReadCurrentCompletion
      ) continue;
      try {
        const outcome = await confirmViewed({
          project_id: task.project_id, task_id: task.task_id, agent: "grok-build", platform: "macos",
          ...viewedReply(task.generation, task.completion_id),
        });
        if (outcome === "delivered" || outcome === true || outcome === undefined) {
          seenUnreadByTaskKey.delete(key);
          readMarkers.remember(key, confirmedMarkerMs(state));
        } else if (outcome === "failed" || outcome === false) {
          deliveryFailed = true;
        }
      } catch {
        deliveryFailed = true;
      }
    }
    return { deliveryFailed };
  }

  return {
    acknowledgeViewedTasks,
    retain(pending) {
      const current = new Map(pending.map(task => [taskKey(task), task.generation]));
      for (const [key, generation] of seenUnreadByTaskKey) {
        if (current.get(key) !== generation) seenUnreadByTaskKey.delete(key);
      }
    },
    reset() {
      pendingCursor = 0;
      seenUnreadByTaskKey.clear();
      readMarkers.clear();
    },
  };
}
