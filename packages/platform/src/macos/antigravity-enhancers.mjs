import { isCompletionStatus } from "@coding-lights/shared";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ANTIGRAVITY_DESKTOP_UNREAD_SOURCE, ANTIGRAVITY_RUNNING_SETTLE_MS, ANTIGRAVITY_DB_LAG_MS, isAntigravityConversationId } from "@coding-lights/shared";
const SOURCE = "antigravity_watcher";
const ASK_QUESTION_STEP_TYPE = 138n;
const PERMISSION_INTERACTION_FIELDS = new Set([2, 3, 4, 5, 7, 8, 9, 13, 14, 21]);
const ANTIGRAVITY_MIN_VALID_TIME_MS = Date.UTC(2020, 0, 1);
const MISSING_ROW_GRACE_MS = 30_000;
const CLI_TRAJECTORY_SOURCE = "CORTEX_TRAJECTORY_SOURCE_CLI";
const MAX_SUMMARY_BYTES = 64 * 1024;
const BOUNDED_SUMMARY = "CASE WHEN length(CAST(raw_summary AS BLOB)) <= 65536 THEN CAST(raw_summary AS BLOB) END AS raw_summary";
const EXACT_VIEW_FIELDS = `last_modified_time, ${BOUNDED_SUMMARY} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`;
const SELECT_VIEW = `SELECT ${EXACT_VIEW_FIELDS}`;
const SELECT_INPUT_STATE_LEGACY = `SELECT status, not_fully_idle, last_user_input_step_index, ${EXACT_VIEW_FIELDS}`;
const SELECT_INPUT_STATE = `SELECT status, not_fully_idle, last_user_input_step_index, source, ${EXACT_VIEW_FIELDS}`;
const SELECT_SETTLED_BASE = `SELECT conversation_id, last_modified_time, CAST(raw_summary AS BLOB) AS raw_summary,
CASE WHEN length(CAST(workspace_uris AS BLOB)) <= 65536 THEN workspace_uris END AS workspace_uris
FROM conversation_summaries
WHERE status = 'CASCADE_RUN_STATUS_IDLE' AND parent_conversation_id = '' AND nesting_depth = 0
  AND last_user_input_step_index >= 0 AND not_fully_idle = 0 AND killed = 0
  AND length(CAST(raw_summary AS BLOB)) <= 65536`;
const SELECT_UNREAD_LEGACY = `${SELECT_SETTLED_BASE} ORDER BY last_modified_time DESC LIMIT 32`;
const SELECT_UNREAD = `${SELECT_SETTLED_BASE} AND coalesce(source, '') != '${CLI_TRAJECTORY_SOURCE}' ORDER BY last_modified_time DESC LIMIT 32`;
const SELECT_ACTIVE_ROWS_LEGACY = `SELECT conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle,
  killed, last_user_input_step_index, last_modified_time, CAST(raw_summary AS BLOB) AS raw_summary,
  CASE WHEN length(CAST(workspace_uris AS BLOB)) <= 65536 THEN workspace_uris END AS workspace_uris
FROM conversation_summaries
WHERE killed = 0 AND length(CAST(raw_summary AS BLOB)) <= 65536
  AND (status != 'CASCADE_RUN_STATUS_IDLE' OR not_fully_idle != 0)
ORDER BY last_modified_time DESC LIMIT 32`;
const SELECT_ACTIVE_ROWS = `SELECT conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle,
  killed, last_user_input_step_index, last_modified_time, source, CAST(raw_summary AS BLOB) AS raw_summary,
  CASE WHEN length(CAST(workspace_uris AS BLOB)) <= 65536 THEN workspace_uris END AS workspace_uris
FROM conversation_summaries
WHERE killed = 0 AND coalesce(source, '') != '${CLI_TRAJECTORY_SOURCE}'
  AND length(CAST(raw_summary AS BLOB)) <= 65536
  AND (status != 'CASCADE_RUN_STATUS_IDLE' OR not_fully_idle != 0)
ORDER BY last_modified_time DESC LIMIT 32`;
const SELECT_TASK_STATE_LEGACY = `SELECT conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle,
  killed, last_user_input_step_index, last_modified_time, ${BOUNDED_SUMMARY},
  CASE WHEN length(CAST(workspace_uris AS BLOB)) <= 65536 THEN workspace_uris END AS workspace_uris
FROM conversation_summaries
WHERE conversation_id = ? LIMIT 1`;
const SELECT_TASK_STATE = `SELECT conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle,
  killed, last_user_input_step_index, last_modified_time, source, ${BOUNDED_SUMMARY},
  CASE WHEN length(CAST(workspace_uris AS BLOB)) <= 65536 THEN workspace_uris END AS workspace_uris
FROM conversation_summaries
WHERE conversation_id = ? LIMIT 1`;
// A child outside the recent active window can still need its root. Inspect only
// lifecycle metadata. UNION visits each row once even if old links contain a cycle.
const DESCENDANTS = `WITH RECURSIVE children(id) AS (
  SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?
  UNION
  SELECT c.conversation_id FROM conversation_summaries c JOIN children ON c.parent_conversation_id = children.id
) SELECT EXISTS (SELECT 1 FROM children JOIN conversation_summaries c ON c.conversation_id = children.id`;
const SELECT_BUSY_DESCENDANT = `${DESCENDANTS}
  WHERE c.status IS NOT 'CASCADE_RUN_STATUS_IDLE' OR coalesce(c.not_fully_idle, 0) != 0) AS busy`;
const SELECT_RUNNING_DESCENDANT = `${DESCENDANTS}
  WHERE coalesce(c.killed, 0) = 0 AND (c.status IS NOT 'CASCADE_RUN_STATUS_IDLE' OR c.not_fully_idle IS NOT 0)) AS busy`;
const SELECT_TITLE = `SELECT substr(title, 1, 256) AS title FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`;
const SELECT_SIDEBAR_PROJECT = `SELECT project_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`;
const SIDEBAR_PROJECT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function extractAntigravityLastUserViewTimeMs(buffer) {
  return readAntigravityReadState(buffer)?.viewMs ?? null;
}

export function extractAntigravityAttentionStatus(buffer) {
  return readAntigravityReadState(buffer)?.attention ?? null;
}

function readAntigravityReadState(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.length > MAX_SUMMARY_BYTES) return null;
  let offset = 0;
  const invalid = () => { throw new Error("Invalid Antigravity timestamp wire data"); };
  function varint(end) {
    let result = 0n;
    for (let index = 0; index < 10 && offset < end; index++) {
      const byte = buffer[offset++];
      if (index === 9 && byte > 1) invalid();
      result |= BigInt(byte & 127) << BigInt(index * 7);
      if (byte < 128) return result;
    }
    return invalid();
  }

  function scan(end, read, group = 0, depth = 0) {
    if (depth > 32) invalid();
    while (offset < end) {
      const tag = varint(end);
      const field = Number(tag >> 3n);
      const wire = Number(tag & 7n);
      if (!field || field > 0x1fffffff) invalid();
      if (wire === 4) {
        if (field !== group) invalid();
        return;
      }
      const consume = read?.(field, wire);
      if (wire === 0) {
        const value = varint(end);
        consume?.(value);
      } else if (wire === 1) offset += 8;
      else if (wire === 2) {
        const length = varint(end);
        if (length > BigInt(end - offset)) invalid();
        const next = offset + Number(length);
        consume?.(next);
        offset = next;
      } else if (wire === 3) scan(end, undefined, field, depth + 1);
      else if (wire === 5) offset += 4;
      else invalid();
      if (offset > end) invalid();
    }
    if (group) invalid();
  }

  let foundAnnotations = false, foundTimestamp = false, foundOpenCards = false;
  let archived;
  let hasWaitingApproval = false, hasWaitingInput = false, unknownWaitingWire = false;
  let seconds = 0n, nanos = 0n;
  const timestampFields = new Set();
  try {
    scan(buffer.length, (field, wire) => {
      if (field === 8 && wire !== 2) {
        // Preserve independent view timestamps in older summaries, but abstain from negative attention evidence.
        unknownWaitingWire = true;
        return;
      }
      if (field === 8) {
        return (waitingStepEnd) => {
          let stepType = 0n;
          let questionInteraction = false;
          let permissionInteraction = false;
          scan(waitingStepEnd, (member, memberWire) => {
            if (member !== 1) return;
            if (memberWire !== 2) invalid();
            return (stepEnd) => scan(stepEnd, (stepField, stepWire) => {
              if (stepField === 1) {
                if (stepWire !== 0) invalid();
                return value => { stepType = value; };
              }
              if (stepField === 56) {
                if (stepWire !== 2) invalid();
                return (interactionEnd) => scan(interactionEnd, (intField) => {
                  if (intField === 20 || intField === 22) questionInteraction = true;
                  else if (PERMISSION_INTERACTION_FIELDS.has(intField)) permissionInteraction = true;
                });
              }
            });
          });
          if (permissionInteraction) {
            hasWaitingApproval = true;
          } else if (stepType === ASK_QUESTION_STEP_TYPE || questionInteraction) {
            hasWaitingInput = true;
          }
        };
      }
      if (field === 32) {
        if (wire !== 0 || foundOpenCards) invalid();
        foundOpenCards = true;
        return value => {
          if (value > 0n) hasWaitingInput = true;
        };
      }
      if (field !== 15) return;
      if (wire !== 2 || foundAnnotations) invalid();
      foundAnnotations = true;
      return (annotationsEnd) => scan(annotationsEnd, (annotation, annotationWire) => {
        if (annotation === 4) {
          if (annotationWire !== 0 || archived !== undefined) invalid();
          return value => {
            if (value > 1n) invalid();
            archived = value === 1n;
          };
        }
        if (annotation !== 7) return;
        if (annotationWire !== 2 || foundTimestamp) invalid();
        foundTimestamp = true;
        return (timestampEnd) => scan(timestampEnd, (member, memberWire) => {
          if (member !== 1 && member !== 2) return;
          if (memberWire !== 0 || timestampFields.has(member)) invalid();
          timestampFields.add(member);
          return (value) => {
            if (member === 1) seconds = BigInt.asIntN(64, value);
            else nanos = value;
          };
        });
      });
    });
  } catch {
    return null;
  }
  if (seconds < -62135596800n || seconds > 253402300799n || nanos > 999999999n) return null;
  const attention = hasWaitingApproval ? "waiting_approval" : hasWaitingInput ? "waiting_input" : null;
  return {
    viewMs: foundTimestamp ? Number(seconds * 1000n + nanos / 1000000n) : null,
    archived: archived === true,
    unknownWaitingWire,
    attention,
  };
}

function parseAntigravitySqlTimeMs(value) {
  if (typeof value !== "string" || value.length > 64) return NaN;
  const iso = value.trim().replace(" ", "T");
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(iso) ? iso : `${iso}Z`);
}

function workspacePath(value) {
  try {
    const uris = JSON.parse(value);
    if (!Array.isArray(uris) || !uris.length || uris.length > 2) return null;
    const roots = uris.map(uri => {
      if (typeof uri !== "string" || !uri.startsWith("file:///") || /[?#\p{Cc}]/u.test(uri)) throw new Error();
      const absolutePath = fileURLToPath(uri, { windows: false });
      const normalized = path.posix.normalize(absolutePath).replace(/\/$/u, "");
      if (!normalized.startsWith("/") || normalized.trim() !== normalized
        || normalized.length > 4096 || /\p{Cc}/u.test(normalized)) throw new Error();
      return normalized;
    });
    return roots.every(root => root === roots[0]) ? roots[0] : null;
  } catch { return null; }
}

function presentationTitle(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\p{Cc}\ud800-\udfff]/gu, " ").trim().normalize("NFC")
    .slice(0, 128).replace(/[\ud800-\udbff]$/u, "").trimEnd();
}

function sidebarProjectId(value) {
  return typeof value === "string" && SIDEBAR_PROJECT_UUID.test(value) ? value.toLowerCase() : null;
}

function isCliTrajectoryRow(row) {
  return row?.source === CLI_TRAJECTORY_SOURCE;
}

function isSettledHeadlessConversation(row, observed) {
  return row?.status === "CASCADE_RUN_STATUS_IDLE" && row.not_fully_idle === 0
    && typeof row.last_user_input_step_index === "number" && row.last_user_input_step_index < 0
    && observed?.viewMs === null && !observed.archived && !observed.attention && !observed.unknownWaitingWire;
}

function taskReadsCompletion(task, row, viewMs, taskUpdatedMs, now) {
  const modifiedMs = parseAntigravitySqlTimeMs(row?.last_modified_time);
  return viewMs !== null && viewMs <= now + 5000
    && viewMs >= taskUpdatedMs - 500
    && (Number.isFinite(modifiedMs) ? viewMs >= modifiedMs - 500 : task.source !== ANTIGRAVITY_DESKTOP_UNREAD_SOURCE);
}


export function readAntigravityReceipts(db, pending, now, exactRows) {
  const viewed = new Set();
  if (!pending.length) return viewed;
  let query;
  for (const task of pending) {
    const updated = Date.parse(task.updated_at);
    if (!Number.isFinite(updated)) continue;
    const row = exactRows.has(task.task_id) ? exactRows.get(task.task_id) : (query ??= db.prepare(SELECT_VIEW)).get(task.task_id);
    const observed = readAntigravityReadState(row?.raw_summary);
    if (observed && !observed.archived && !observed.attention
      && taskReadsCompletion(task, row, observed.viewMs, updated, now)) viewed.add(task);
  }
  return viewed;
}

export function readAntigravityTitles(db, tasks) {
  const titles = [];
  if (!tasks.length) return titles;
  const query = db.prepare(SELECT_TITLE);
  for (const task of tasks.slice(0, 32)) {
    const current = presentationTitle(query.get(task.task_id)?.title);
    if (current !== (task.conversation?.title ?? "")) {
      titles.push([task, current ? { id: task.task_id, title: current } : null]);
    }
  }
  return titles;
}

export function readAntigravitySidebarProjects(db, tasks) {
  const updates = [];
  if (!tasks.length) return updates;
  let query;
  try { query = db.prepare(SELECT_SIDEBAR_PROJECT); }
  catch (error) {
    if (/no such column/iu.test(error.message)) return updates;
    throw error;
  }
  for (const task of tasks.slice(0, 32)) {
    const row = query.get(task.task_id);
    if (!row) continue;
    const current = sidebarProjectId(row.project_id);
    if (current !== (task.antigravity_project_id ?? null)) {
      updates.push([task, current]);
    }
  }
  return updates;
}

export function readAntigravityRecovery(db, { pending, dormant, running, waiting, desktopOpen,
  tasks, now, signal, dormantBaselines, acknowledgements, exactRows }) {
  const unread = [];
  const attentionUpdates = [];
  const newConversations = [];
  if (!desktopOpen && !pending.length && !running.length && !dormant.length) {
    db.prepare("SELECT 1 FROM conversation_summaries LIMIT 1").all();
  }
  const resumedRunning = new Set();
  const dormantBaselineUpdates = new Map();
  const retired = new Set();
  const archived = new Set();
  let lifecycleReadComplete = true;
  // Old schemas still provide exact view evidence, but cannot prove absence of user input.
  const optionalQuery = sql => {
    try { return db.prepare(sql); }
    catch (error) {
      if (!/no such column/iu.test(error.message)) throw error;
      lifecycleReadComplete = false;
    }
  };
  const prepareWithOptionalSource = (sql, legacySql, prepareFallback = value => db.prepare(value)) => {
    try { return db.prepare(sql); }
    catch (error) {
      if (!/no such column/iu.test(error.message)) throw error;
      return prepareFallback(legacySql);
    }
  };
  const viewQuery = (pending.length || dormant.length)
    && (prepareWithOptionalSource(SELECT_INPUT_STATE, SELECT_INPUT_STATE_LEGACY, optionalQuery) ?? db.prepare(SELECT_VIEW));
  const headless = new Set();
  for (const task of [...pending, ...dormant]) {
    signal.throwIfAborted();
    const status = task.current_status.toLowerCase();
    const taskUpdatedMs = Date.parse(task.updated_at);
    if (!Number.isFinite(taskUpdatedMs)) continue;
    const row = viewQuery.get(task.task_id);
    exactRows.set(task.task_id, row);
    const observed = readAntigravityReadState(row?.raw_summary);
    if (isCliTrajectoryRow(row)) {
      if (isCompletionStatus(status) && task.source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE) archived.add(task);
      else if (desktopOpen || isCompletionStatus(status)) retired.add(task);
    } else if (isSettledHeadlessConversation(row, observed) && status !== "confirmed") {
      headless.add(task);
    } else if (observed?.archived) {
      if (isCompletionStatus(status) && task.source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE) archived.add(task);
      else if (desktopOpen || isCompletionStatus(status)) retired.add(task);
    } else if (!row && desktopOpen) {
      if (isCompletionStatus(status) && task.source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE) {
        archived.add(task);
      } else if (status === "confirmed") {
        retired.add(task);
      } else if ((isCompletionStatus(status) || status === "idle") && now - taskUpdatedMs >= MISSING_ROW_GRACE_MS) {
        retired.add(task);
      }
    }
  }
  const idle = new Set();
  const stateQuery = (desktopOpen || running.length)
    && prepareWithOptionalSource(SELECT_TASK_STATE, SELECT_TASK_STATE_LEGACY, optionalQuery);
  if (stateQuery) {
    const getTaskState = id => stateQuery.get(id);
    const candidates = new Map();
    const attentionByRootId = new Map();
    const rootRows = new Map();
    const runningRoots = new Set();
    const delegatedRoots = new Set();
    let runningDescendants;
    const mergeAttention = (id, next) => {
      const prior = attentionByRootId.get(id);
      if (!prior || next === "waiting_approval") attentionByRootId.set(id, next);
    };
    const resolveRootRow = row => {
      let cur = row;
      for (let hop = 0; cur && hop < 4; hop++) {
        if (!cur.parent_conversation_id && Number(cur.nesting_depth ?? 0) === 0) {
          return Number(cur.killed ?? 0) === 0 && !isCliTrajectoryRow(cur)
            && (Number(cur.last_user_input_step_index ?? -1) >= 0 || tasks.has(cur.conversation_id))
            ? cur : null;
        }
        if (!cur.parent_conversation_id) return null;
        cur = getTaskState(cur.parent_conversation_id);
      }
      return null;
    };
    if (desktopOpen) {
      for (const row of prepareWithOptionalSource(SELECT_UNREAD, SELECT_UNREAD_LEGACY).all()) {
        candidates.set(row.conversation_id, row);
        rootRows.set(row.conversation_id, row);
        const obs = readAntigravityReadState(row.raw_summary);
        if (obs && !obs.archived && obs.attention) mergeAttention(row.conversation_id, obs.attention);
      }
      for (const row of prepareWithOptionalSource(SELECT_ACTIVE_ROWS, SELECT_ACTIVE_ROWS_LEGACY).all()) {
        const obs = readAntigravityReadState(row.raw_summary);
        if (!obs || obs.archived || isCliTrajectoryRow(row)) continue;
        const topLevelUser = !row.parent_conversation_id && row.nesting_depth === 0
          && row.killed === 0 && Number.isInteger(row.last_user_input_step_index) && row.last_user_input_step_index >= 0;
        if (topLevelUser && !tasks.has(row.conversation_id) && isAntigravityConversationId(row.conversation_id)) {
          if (row.status === "CASCADE_RUN_STATUS_RUNNING") {
            rootRows.set(row.conversation_id, row);
            runningRoots.add(row.conversation_id);
          } else if (row.status === "CASCADE_RUN_STATUS_IDLE"
            && Number.isInteger(row.not_fully_idle) && row.not_fully_idle !== 0) {
            let busyDescendant = false;
            try {
              runningDescendants ??= db.prepare(SELECT_RUNNING_DESCENDANT);
              busyDescendant = runningDescendants.get(row.conversation_id)?.busy !== 0;
            } catch {
              lifecycleReadComplete = false;
            }
            rootRows.set(row.conversation_id, row);
            if (busyDescendant) runningRoots.add(row.conversation_id);
            else delegatedRoots.add(row.conversation_id);
          }
        }
        if (!obs.attention) continue;
        const rootRow = resolveRootRow(row);
        if (!rootRow || !isAntigravityConversationId(rootRow.conversation_id)) continue;
        const rootObs = rootRow === row ? obs : readAntigravityReadState(rootRow.raw_summary);
        if (!rootObs || rootObs.archived) continue;
        rootRows.set(rootRow.conversation_id, rootRow);
        mergeAttention(rootRow.conversation_id, obs.attention);
      }
    }
    // A known running or waiting task can fall outside the recent 32 rows.
    const hasActiveDelegation = task => Array.isArray(task?.delegated_agents) && task.delegated_agents.length > 0;
    for (const task of running) {
      const updatedMs = Date.parse(task.updated_at);
      const stateRow = getTaskState(task.task_id);
      if (!stateRow) {
        if (desktopOpen && Number.isFinite(updatedMs) && now - updatedMs >= MISSING_ROW_GRACE_MS) {
          retired.add(task);
        }
        continue;
      }
      const stateObs = readAntigravityReadState(stateRow.raw_summary);
      const modifiedMs = parseAntigravitySqlTimeMs(stateRow.last_modified_time);
      if (!stateObs) continue;
      if (stateObs.archived || isCliTrajectoryRow(stateRow) || (Number(stateRow.killed ?? 0) !== 0
        && (!Number.isFinite(modifiedMs) || modifiedMs >= updatedMs - ANTIGRAVITY_DB_LAG_MS))) {
        if (desktopOpen) retired.add(task);
        continue;
      }
      if (desktopOpen && !attentionByRootId.has(task.task_id) && stateObs.attention
        && !stateRow.parent_conversation_id && Number(stateRow.nesting_depth ?? 0) === 0) {
        rootRows.set(task.task_id, stateRow);
        mergeAttention(task.task_id, stateObs.attention);
        continue;
      }
      if (stateRow.status === "CASCADE_RUN_STATUS_IDLE" && !stateRow.parent_conversation_id
        && Number(stateRow.nesting_depth ?? 0) === 0 && stateRow.not_fully_idle === 0
        && Number(stateRow.killed ?? 0) === 0) {
        if (isSettledHeadlessConversation(stateRow, stateObs)) {
          if (modifiedMs <= now + 5000 && modifiedMs >= updatedMs - ANTIGRAVITY_DB_LAG_MS) headless.add(task);
        } else if (typeof stateRow.last_user_input_step_index === "number"
          && (stateRow.last_user_input_step_index >= 0 || stateObs.viewMs !== null) && !candidates.has(task.task_id)) {
          candidates.set(task.task_id, stateRow);
        }
      }
    }
    for (const task of waiting) {
      if (attentionByRootId.has(task.task_id)) continue;
      const stateRow = getTaskState(task.task_id);
      const stateObs = stateRow ? readAntigravityReadState(stateRow.raw_summary) : null;
      if (stateRow && !stateObs) continue;
      if (!stateRow || Number(stateRow.killed ?? 0) !== 0 || stateObs?.archived) {
        retired.add(task);
        continue;
      }
      if (stateObs?.attention && !stateRow.parent_conversation_id && Number(stateRow.nesting_depth ?? 0) === 0) {
        rootRows.set(task.task_id, stateRow);
        mergeAttention(task.task_id, stateObs.attention);
        continue;
      }
      let childBusy = false;
      if (stateRow.status === "CASCADE_RUN_STATUS_IDLE" && stateRow.not_fully_idle === 0) {
        if (hasActiveDelegation(task)) {
          childBusy = true;
        } else {
          try {
            runningDescendants ??= db.prepare(SELECT_RUNNING_DESCENDANT);
            childBusy = runningDescendants.get(task.task_id)?.busy !== 0;
          } catch {
            lifecycleReadComplete = false;
            childBusy = true;
          }
        }
      }
      if (!childBusy && stateRow.status === "CASCADE_RUN_STATUS_IDLE" && stateRow.not_fully_idle === 0) {
        idle.add(task);
        if (!candidates.has(task.task_id) && !stateRow.parent_conversation_id
          && Number(stateRow.nesting_depth ?? 0) === 0 && Number(stateRow.last_user_input_step_index ?? -1) >= 0) {
          candidates.set(task.task_id, stateRow);
        }
      } else {
        resumedRunning.add(task);
      }
    }
    if (desktopOpen) {
      for (const task of dormant) {
        if (retired.has(task) || archived.has(task) || headless.has(task)
          || attentionByRootId.has(task.task_id)) continue;
        const stateRow = getTaskState(task.task_id);
        const stateObs = stateRow ? readAntigravityReadState(stateRow.raw_summary) : null;
        if (!stateRow || !stateObs || stateObs.archived || stateRow.killed !== 0
          || stateRow.parent_conversation_id || Number(stateRow.nesting_depth ?? 0) !== 0) continue;
        if (stateObs.attention) {
          rootRows.set(task.task_id, stateRow);
          mergeAttention(task.task_id, stateObs.attention);
          continue;
        }
        const modifiedMs = parseAntigravitySqlTimeMs(stateRow.last_modified_time);
        const validModified = Number.isFinite(modifiedMs)
          && modifiedMs >= ANTIGRAVITY_MIN_VALID_TIME_MS && modifiedMs <= now + 5000;
        const watcherDemotedIdle = String(task.current_status).toLowerCase() === "idle" && task.source === SOURCE;
        if (watcherDemotedIdle) {
          if (stateRow.status === "CASCADE_RUN_STATUS_RUNNING" && validModified) {
            resumedRunning.add(task);
          }
          continue;
        }
        const previous = dormantBaselines.get(task.task_id);
        const nextModifiedMs = validModified ? modifiedMs : null;
        if (!previous || previous.generation !== task.generation) {
          dormantBaselineUpdates.set(task.task_id, {
            generation: task.generation,
            status: stateRow.status,
            modifiedMs: nextModifiedMs,
          });
          continue;
        }
        if (stateRow.status === "CASCADE_RUN_STATUS_RUNNING" && validModified
          && (previous.status !== "CASCADE_RUN_STATUS_RUNNING"
            || (previous.modifiedMs !== null && modifiedMs > previous.modifiedMs))) {
          resumedRunning.add(task);
        } else {
          dormantBaselineUpdates.set(task.task_id, {
            generation: task.generation,
            status: stateRow.status,
            modifiedMs: nextModifiedMs ?? previous.modifiedMs,
          });
        }
      }
    }
    for (const [id, attention] of attentionByRootId) {
      const task = tasks.get(id);
      if (task && (retired.has(task) || archived.has(task))) continue;
      headless.delete(task);
      resumedRunning.delete(task);
      idle.delete(task);
      if (!isAntigravityConversationId(id) || (task && (task.platform !== "macos"
        || task.client_surface !== "desktop" || task.terminal_tty))) continue;
      if (task && String(task.current_status).toLowerCase() !== attention) {
        attentionUpdates.push({ task, status: attention });
      }
    }
    let projectQuery;
    const readSidebarProject = id => {
      if (projectQuery === undefined) {
        try { projectQuery = db.prepare(SELECT_SIDEBAR_PROJECT); }
        catch (error) {
          if (!/no such column/iu.test(error.message)) throw error;
          projectQuery = null;
        }
      }
      return projectQuery ? sidebarProjectId(projectQuery.get(id)?.project_id) : null;
    };
    for (const [id, row] of rootRows) {
      if (tasks.has(id) || !isAntigravityConversationId(id)) continue;
      // Settled rows can only create attention or unread, never running.
      const attention = attentionByRootId.get(id);
      const status = attention ?? (runningRoots.has(id) || delegatedRoots.has(id) ? "running" : null);
      if (status) {
        const projectUuid = readSidebarProject(id);
        newConversations.push({
          id, status, root: workspacePath(row.workspace_uris),
          ...(projectUuid ? { sidebarProjectId: projectUuid } : {}),
          ...(!attention && !runningRoots.has(id) && delegatedRoots.has(id) ? { requiresDelegation: true } : {}),
        });
      }
    }
    for (const [id, row] of candidates) {
      if (attentionByRootId.has(id)) continue;
      const task = tasks.get(id);
      if (task && (retired.has(task) || archived.has(task) || headless.has(task) || resumedRunning.has(task))) continue;
      if (!isAntigravityConversationId(id) || (task && (task.platform !== "macos"
        || task.client_surface !== "desktop" || task.terminal_tty))) continue;
      const observed = readAntigravityReadState(row.raw_summary);
      const modifiedMs = parseAntigravitySqlTimeMs(row.last_modified_time);
      if (!observed || observed.archived || isCliTrajectoryRow(row) || observed.viewMs === null || observed.viewMs < 0
        || observed.viewMs > now + 5000 || !Number.isFinite(modifiedMs) || modifiedMs > now + 5000) continue;
      if (task?.current_status === "running") {
        if (hasActiveDelegation(task)) continue;
        const updatedMs = Date.parse(task.updated_at);
        if (!(now - updatedMs >= ANTIGRAVITY_RUNNING_SETTLE_MS && modifiedMs >= updatedMs - ANTIGRAVITY_DB_LAG_MS)) continue;
        try {
          runningDescendants ??= db.prepare(SELECT_RUNNING_DESCENDANT);
          if (runningDescendants.get(id)?.busy !== 0) continue;
        } catch { lifecycleReadComplete = false; continue; }
        if (observed.viewMs >= modifiedMs - 500) idle.add(task);
      } else if (task && !idle.has(task) && !["idle", "recent", "presence", "confirmed"].includes(task.current_status)) continue;
      if (!desktopOpen || modifiedMs <= observed.viewMs + 500) continue;
      const completionId = createHash("sha256")
        .update(`antigravity-unread:${id}:${row.last_modified_time}`).digest("hex");
      if (acknowledgements?.some(ack => ack?.agent === "antigravity"
        && ack.platform === "macos" && ack.task_id === id
        && (ack.completion_id === completionId
          || (Number.isSafeInteger(ack.completion_observed_at_ms)
            && modifiedMs <= ack.completion_observed_at_ms + ANTIGRAVITY_DB_LAG_MS)))) continue;
      if (task) idle.delete(task);
      const projectUuid = readSidebarProject(id);
      unread.push({
        id, completionId, modifiedMs, root: workspacePath(row.workspace_uris),
        ...(projectUuid ? { sidebarProjectId: projectUuid } : {}),
        expectedGeneration: task?.generation,
      });
    }
  }
  if (headless.size) {
    const children = optionalQuery(SELECT_BUSY_DESCENDANT);
    for (const task of headless) {
      if (children?.get(task.task_id)?.busy === 0) retired.add(task);
    }
  }
  return {
    lifecycleReadComplete, unread, archived, idle, attentionUpdates,
    newConversations, resumedRunning, retired, dormantBaselineUpdates,
  };
}
