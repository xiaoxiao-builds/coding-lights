import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_CURRENT_IDS = 32;
// This bounds the source family eligible for an APFS zero-data-copy clone,
// not bytes parsed: exact indexed header reads remain capped at 4 MiB per poll.
const MAX_FAMILY_BYTES = 16 * 1024 * 1024 * 1024;
const MAX_GROK_SESSION_BYTES = 512 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024; // At most 64 exact rows: 4 MiB per poll.
// Indexed exact IDs only. Never return a whole header, message, blob or history row.
const SELECT_CURRENT = `SELECT
  json_extract(headers.value, '$.composerId') AS id,
  json_extract(headers.value, '$.name') AS title,
  json_extract(headers.value, '$.subagentInfo.parentComposerId') AS parent,
  json_extract(headers.value, '$.subagentInfo.subagentTypeName') AS kind,
  json_extract(headers.value, '$.subagentInfo.forkedFromComposerId') AS fork
FROM composerHeaders AS headers WHERE headers.composerId = ? AND length(CAST(headers.value AS BLOB)) <= ?
  AND json_valid(headers.value)
  AND NOT EXISTS (SELECT 1 FROM json_each(headers.value)
    WHERE key IN ('composerId', 'name', 'subagentInfo') GROUP BY key HAVING count(*) > 1)
  AND NOT EXISTS (SELECT 1 FROM json_each(headers.value, '$.subagentInfo')
    WHERE key IN ('parentComposerId', 'subagentTypeName', 'forkedFromComposerId')
    GROUP BY key HAVING count(*) > 1) LIMIT 1`;
const SELECT_VIEW_STATE = `SELECT
  CASE WHEN json_type(headers.value, '$.hasUnreadMessages') IN ('integer', 'true', 'false')
    THEN json_extract(headers.value, '$.hasUnreadMessages') END AS unread,
  CASE WHEN json_type(headers.value, '$.lastUpdatedAt') = 'integer'
    THEN json_extract(headers.value, '$.lastUpdatedAt') END AS updated,
  CASE WHEN json_type(headers.value, '$.isArchived') IN ('integer', 'true', 'false')
    THEN json_extract(headers.value, '$.isArchived') END AS archived
FROM composerHeaders AS headers WHERE headers.composerId = ? AND length(CAST(headers.value AS BLOB)) <= ?
  AND json_valid(headers.value)
  AND NOT EXISTS (SELECT 1 FROM json_each(headers.value)
    WHERE key IN ('hasUnreadMessages', 'lastUpdatedAt', 'isArchived') GROUP BY key HAVING count(*) > 1)
LIMIT 1`;
const SELECT_AGENT = `SELECT CAST(value AS TEXT) AS value FROM ItemTable
WHERE key = 'cursor/glass.selectedAgent' AND length(CAST(value AS BLOB)) IN (36, 38) LIMIT 1`;
const SELECT_GROK_VIEW_STATE = `SELECT
  CASE WHEN json_type(CAST(value AS TEXT), '$.isUnread') IN ('integer', 'true', 'false')
    THEN json_extract(CAST(value AS TEXT), '$.isUnread') END AS unread,
  CASE WHEN json_type(CAST(value AS TEXT), '$.isArchived') IN ('integer', 'true', 'false')
    THEN json_extract(CAST(value AS TEXT), '$.isArchived') END AS archived,
  CASE WHEN json_type(CAST(value AS TEXT), '$.updatedAtMs') = 'integer'
    THEN json_extract(CAST(value AS TEXT), '$.updatedAtMs') END AS updated,
  CASE WHEN json_type(CAST(value AS TEXT), '$.marksAtMs') = 'integer'
    THEN json_extract(CAST(value AS TEXT), '$.marksAtMs') END AS marks
FROM ItemTable
WHERE key = 'agentHost:listingProjection' AND length(CAST(value AS BLOB)) <= ?
  AND json_valid(CAST(value AS TEXT))
  AND NOT EXISTS (SELECT 1 FROM json_each(CAST(value AS TEXT))
    WHERE key IN ('isUnread', 'isArchived', 'updatedAtMs', 'marksAtMs') GROUP BY key HAVING count(*) > 1)
LIMIT 1`;
const SELECT_GROK_PRESENTATION = `SELECT
  CASE WHEN json_type(CAST(value AS TEXT), '$.title') = 'text'
    THEN json_extract(CAST(value AS TEXT), '$.title') END AS title
FROM ItemTable
WHERE key = 'agentHost:listingProjection' AND length(CAST(value AS BLOB)) <= ?
  AND json_valid(CAST(value AS TEXT))
  AND NOT EXISTS (SELECT 1 FROM json_each(CAST(value AS TEXT))
    WHERE key = 'title' GROUP BY key HAVING count(*) > 1)
LIMIT 1`;

function safeTitle(value) {
  if (typeof value !== "string") return undefined;
  const normalized = value.normalize("NFC").trim();
  if (!normalized || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(normalized)) return undefined;
  let result = "";
  for (const character of normalized) {
    if (result.length + character.length > 128) break;
    result += character;
  }
  return result.trim() || undefined;
}

function currentIds(ids) {
  const current = [...new Set(ids)];
  return current.length <= MAX_CURRENT_IDS && current.every(id => typeof id === "string" && UUID.test(id))
    ? current : [];
}

function boundedDatabasePath(homeDir, isDatabaseBounded) {
  const databasePath = path.join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  return path.isAbsolute(databasePath) && path.normalize(databasePath) === databasePath
    && isDatabaseBounded(databasePath, MAX_FAMILY_BYTES) ? databasePath : null;
}

function boundedGrokSessionPath(homeDir, id, isDatabaseBounded) {
  if (!UUID.test(id)) return null;
  const databasePath = path.join(homeDir, ".grok", "agent-host-daemon", "sessions", id, "session.sqlite");
  return path.isAbsolute(databasePath) && path.normalize(databasePath) === databasePath
    && isDatabaseBounded(databasePath, MAX_GROK_SESSION_BYTES) ? databasePath : null;
}

function hasItemTableSchema(db) {
  const columns = db.prepare("PRAGMA table_info(ItemTable)").all();
  return Array.isArray(columns) && columns.length <= 16
    && columns.some(column => column.name === "key")
    && columns.some(column => column.name === "value");
}

function hasComposerHeaderKey(db) {
  const columns = db.prepare("PRAGMA table_info(composerHeaders)").all();
  return Array.isArray(columns) && columns.length <= 32
    && columns.filter(column => column.pk > 0).length === 1
    && columns.some(column => column.name === "composerId" && column.pk === 1)
    && columns.some(column => column.name === "value");
}

function readGrokSessionViewState(homeDir, id, inspectDatabase, isDatabaseBounded) {
  const sessionPath = boundedGrokSessionPath(homeDir, id, isDatabaseBounded);
  if (!sessionPath) return null;
  try {
    return inspectDatabase(sessionPath, db => {
      if (!hasItemTableSchema(db)) return null;
      const query = db.prepare(SELECT_GROK_VIEW_STATE);
      query.setReadBigInts(true);
      const row = query.get(MAX_HEADER_BYTES);
      if (!row) return null;
      const updated = Number(row.updated);
      const marks = Number(row.marks);
      return {
        hasUnreadMessages: row.unread === 0n || row.unread === 1n ? Number(row.unread) : null,
        lastUpdatedAtMs: row.updated !== null && Number.isSafeInteger(updated) ? updated : null,
        isArchived: row.archived === 0n || row.archived === 1n ? Number(row.archived) : null,
        marksAtMs: row.marks !== null && Number.isSafeInteger(marks) ? marks : null,
      };
    }, { maxFamilyBytes: MAX_GROK_SESSION_BYTES });
  } catch {
    return null;
  }
}

function readGrokSessionPresentation(homeDir, id, inspectDatabase, isDatabaseBounded) {
  const sessionPath = boundedGrokSessionPath(homeDir, id, isDatabaseBounded);
  if (!sessionPath) return undefined;
  try {
    return inspectDatabase(sessionPath, db => {
      if (!hasItemTableSchema(db)) return null;
      const row = db.prepare(SELECT_GROK_PRESENTATION).get(MAX_HEADER_BYTES);
      const title = safeTitle(row?.title);
      return title ? { id, title } : null;
    }, { maxFamilyBytes: MAX_GROK_SESSION_BYTES });
  } catch {
    return null;
  }
}

/** Read only the exact current headers' view fields and one fixed selection key. */
export function readGrokBuildConversationViewStates(ids, {
  enabled = false,
  homeDir = os.homedir(),
  inspectDatabase,
  isDatabaseBounded,
} = {}) {
  const missing = { selectedAgentId: null, states: new Map() };
  if (enabled !== true || typeof inspectDatabase !== "function" || typeof isDatabaseBounded !== "function") return missing;
  const current = currentIds(ids);
  if (!current.length) return missing;
  const states = new Map();
  const remaining = [];
  for (const id of current) {
    const grokState = readGrokSessionViewState(homeDir, id, inspectDatabase, isDatabaseBounded);
    if (grokState) states.set(id, grokState);
    else remaining.push(id);
  }
  if (!remaining.length) return { selectedAgentId: null, states };
  try {
    const databasePath = boundedDatabasePath(homeDir, isDatabaseBounded);
    if (!databasePath) return { selectedAgentId: null, states };
    const legacy = inspectDatabase(databasePath, db => {
      if (!hasComposerHeaderKey(db)) return { selectedAgentId: null, states: new Map() };
      const query = db.prepare(SELECT_VIEW_STATE);
      query.setReadBigInts(true);
      const legacyStates = new Map();
      for (const id of remaining) {
        const row = query.get(id, MAX_HEADER_BYTES);
        if (!row) continue;
        const updated = Number(row.updated);
        legacyStates.set(id, {
          hasUnreadMessages: row.unread === 0n || row.unread === 1n ? Number(row.unread) : null,
          lastUpdatedAtMs: row.updated !== null && Number.isSafeInteger(updated) ? updated : null,
          isArchived: row.archived === 0n || row.archived === 1n ? Number(row.archived) : null,
        });
      }
      let selectedAgentId = null;
      try {
        const raw = db.prepare(SELECT_AGENT).get()?.value;
        if (typeof raw === "string") {
          const id = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
          if (UUID.test(id)) selectedAgentId = id;
        }
      } catch { /* An unavailable selection cannot prove this conversation is open. */ }
      return { selectedAgentId, states: legacyStates };
    }, { maxFamilyBytes: MAX_FAMILY_BYTES });
    for (const [id, state] of legacy.states) states.set(id, state);
    return { selectedAgentId: legacy.selectedAgentId, states };
  } catch {
    return { selectedAgentId: null, states };
  }
}

/** Opt-in names/lineage for already monitored IDs; errors revoke labels only. */
export function readGrokBuildConversationPresentations(ids, {
  enabled = false,
  homeDir = os.homedir(),
  inspectDatabase,
  isDatabaseBounded,
} = {}) {
  if (enabled !== true || typeof inspectDatabase !== "function" || typeof isDatabaseBounded !== "function") return new Map();
  const current = currentIds(ids);
  if (!current.length) return new Map();
  const result = new Map(current.map(id => [id, null]));
  const remaining = [];
  for (const id of current) {
    const grokPresentation = readGrokSessionPresentation(homeDir, id, inspectDatabase, isDatabaseBounded);
    if (grokPresentation !== undefined) {
      if (grokPresentation) result.set(id, grokPresentation);
    } else {
      remaining.push(id);
    }
  }
  if (!remaining.length) return result;
  try {
    const databasePath = boundedDatabasePath(homeDir, isDatabaseBounded);
    if (!databasePath) return result;
    const legacy = inspectDatabase(databasePath, db => {
      if (!hasComposerHeaderKey(db)) return new Map();
      const query = db.prepare(SELECT_CURRENT);
      let consumed = 0;
      const read = id => {
        if (++consumed > MAX_CURRENT_IDS * 2) throw Error("metadata budget");
        const row = query.get(id, MAX_HEADER_BYTES);
        return row && row.id === id ? row : undefined;
      };
      const legacyResult = new Map();
      for (const id of remaining) {
        const row = read(id);
        if (!row) continue;
        const title = safeTitle(row.title);
        const value = { id, ...(title ? {title} : {}) };
        // Side chats are independently openable user conversations. Generic
        // Task subagents and fork-grounding metadata do not prove that relation.
        if (row.kind === "side-chat" && typeof row.parent === "string"
            && UUID.test(row.parent) && row.parent !== id) {
          const parent = read(row.parent);
          if (parent) {
            value.parent_id = row.parent;
            value.relation = "side_session";
            const parentTitle = safeTitle(parent.title);
            if (parentTitle) value.parent_title = parentTitle;
          }
        }
        legacyResult.set(id, Object.keys(value).length > 1 ? value : null);
      }
      return legacyResult;
    }, { maxFamilyBytes: MAX_FAMILY_BYTES });
    for (const [id, value] of legacy) result.set(id, value);
    return result;
  } catch {
    return result;
  }
}

const MAX_MOLTEN_LOG_READ_BYTES = 256 * 1024;
const MAX_MOLTEN_LOG_LINE_BYTES = 8 * 1024;
const MAX_MOLTEN_OUTCOME_ENTRIES = 64;
const MOLTEN_OUTCOME_LINE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)\s+\[engine\]\s+info\s+\[composer\]\s+agent\.turn\.outcome\s+(\{.*\})$/u;

function safeMoltenLogPath(homeDir) {
  const logPath = path.join(homeDir, "Library", "Application Support", "Cursor", "molten", "logs", "molten.log");
  return path.isAbsolute(logPath) && path.normalize(logPath) === logPath ? logPath : null;
}

function isOwnedRegularSingleLink(stats) {
  if (!stats || stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n) return false;
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    return stats.uid === BigInt(process.getuid());
  }
  return true;
}

function parseMoltenTurnOutcomeLine(line, nowMs) {
  if (!line || line.length > MAX_MOLTEN_LOG_LINE_BYTES) return null;
  const match = MOLTEN_OUTCOME_LINE.exec(line);
  if (!match) return null;
  const timestampMs = Date.parse(match[1]);
  if (!Number.isFinite(timestampMs) || timestampMs > nowMs + 5_000) return null;
  let parsed;
  try { parsed = JSON.parse(match[2]); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const conversationId = typeof parsed.conversation_id === "string" ? parsed.conversation_id : "";
  if (!UUID.test(conversationId)) return null;
  if (parsed.outcome === "error" && parsed.error_code === "resource_exhausted") {
    return { conversationId, outcome: "resource_exhausted", timestampMs };
  }
  if (parsed.outcome === "success") {
    return { conversationId, outcome: "success", timestampMs };
  }
  return null;
}

/** Bounded incremental whitelist reader for Grok Build molten.log turn outcomes. */
export function createGrokMoltenQuotaObserver({
  homeDir = os.homedir(),
  now = () => Date.now(),
} = {}) {
  let fileIdentity = null;
  let readOffset = 0;
  let trailing = "";
  const outcomes = new Map();

  function reset() {
    fileIdentity = null;
    readOffset = 0;
    trailing = "";
    outcomes.clear();
  }

  function recordOutcome(entry) {
    const previous = outcomes.get(entry.conversationId);
    if (previous && previous.timestampMs > entry.timestampMs) return;
    outcomes.delete(entry.conversationId);
    outcomes.set(entry.conversationId, {
      outcome: entry.outcome,
      timestampMs: entry.timestampMs,
    });
    while (outcomes.size > MAX_MOLTEN_OUTCOME_ENTRIES) {
      outcomes.delete(outcomes.keys().next().value);
    }
  }

  function observe({ enabled = false } = {}) {
    if (enabled !== true) {
      reset();
      return new Map();
    }
    const logPath = safeMoltenLogPath(homeDir);
    if (!logPath) return new Map(outcomes);
    let fd;
    try {
      const pathStats = fs.lstatSync(logPath, { bigint: true });
      if (!isOwnedRegularSingleLink(pathStats)) return new Map(outcomes);
      const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
      fd = fs.openSync(logPath, flags);
      const fdStats = fs.fstatSync(fd, { bigint: true });
      if (!isOwnedRegularSingleLink(fdStats) || fdStats.dev !== pathStats.dev || fdStats.ino !== pathStats.ino) {
        return new Map(outcomes);
      }
      const identity = `${fdStats.dev}:${fdStats.ino}`;
      const fileSize = Number(fdStats.size);
      if (!Number.isSafeInteger(fileSize) || fileSize < 0) return new Map(outcomes);
      if (fileIdentity !== identity || fileSize < readOffset) {
        fileIdentity = identity;
        readOffset = Math.max(0, fileSize - MAX_MOLTEN_LOG_READ_BYTES);
        trailing = "";
      }
      const available = fileSize - readOffset;
      if (available <= 0) return new Map(outcomes);
      const toRead = Math.min(available, MAX_MOLTEN_LOG_READ_BYTES);
      const startOffset = available > MAX_MOLTEN_LOG_READ_BYTES
        ? fileSize - MAX_MOLTEN_LOG_READ_BYTES
        : readOffset;
      if (startOffset > readOffset) trailing = "";
      const buffer = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, startOffset);
      readOffset = startOffset + bytesRead;
      if (bytesRead <= 0) return new Map(outcomes);
      const text = trailing + buffer.subarray(0, bytesRead).toString("utf8");
      const lines = text.split("\n");
      trailing = lines.pop() ?? "";
      if (trailing.length > MAX_MOLTEN_LOG_LINE_BYTES) trailing = "";
      const nowMs = now();
      for (const line of lines) {
        const parsed = parseMoltenTurnOutcomeLine(line.trim(), nowMs);
        if (parsed) recordOutcome(parsed);
      }
    } catch {
      // Optional log observation never fails monitoring.
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    return new Map(outcomes);
  }

  return Object.freeze({ observe, reset });
}
