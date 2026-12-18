import { CODEX_DESKTOP_UNLINKED_PROJECT_ID, CODEX_UNREAD_UNAVAILABLE } from "@coding-lights/shared";
import { SelectiveJsonCursor, type JsonStringToken } from "@coding-lights/shared/selective-json";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withStableReadonlySqliteSnapshot } from "@coding-lights/platform/sqlite-snapshot";
import { resolveProjectIdentity } from "@coding-lights/platform/project-identity";
import { normalizedProjectPath, readCodexUnreadBinding, sameCodexUnreadBinding, sameNodeFileSnapshot, type CodexUnreadBinding } from "./watcher-runtime.js";
const CODEX_GLOBAL_STATE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const CODEX_GLOBAL_STATE_SQLITE_MAX_FILE_BYTES = 64 * 1024 * 1024;
const CODEX_GLOBAL_STATE_SQLITE_KEYS = [
  "local-projects",
  "thread-project-assignments",
  "projectless-thread-ids",
  "electron-thread-read-state-v1",
] as const;
const CODEX_GLOBAL_STATE_PROJECT_LIMIT = 128;
const CODEX_GLOBAL_STATE_THREAD_LIMIT = 256;
const CODEX_GLOBAL_STATE_UNREAD_LIMIT = 128;
const CODEX_GLOBAL_STATE_UNREAD_SCAN_LIMIT = 4096;
const CODEX_GLOBAL_STATE_PATH_MAX_CHARS = 4096;
const CODEX_GLOBAL_STATE_JSON_MAX_DEPTH = 64;
const CODEX_GLOBAL_STATE_KEY_MAX_BYTES = 1024;
const CODEX_GLOBAL_STATE_PATH_TOKEN_MAX_BYTES = 32 * 1024;
const CODEX_GLOBAL_STATE_THREAD_ID_TOKEN_MAX_BYTES = 1024;
// Codex has used both a prefixed 128-bit id and a canonical UUID for local projects.
const CODEX_LOCAL_PROJECT_ID = /^(?:local-[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export interface CodexDesktopState {
  projectNamesByPath: Map<string, string>;
  threadProjectPathsById: Map<string, string>;
  projectlessThreadIds?: Set<string>;
  unreadThreadIds: Set<string>;
  unreadStateLoaded: boolean;
  localProjectsLoaded: boolean;
  threadProjectAssignmentsLoaded: boolean;
  threadProjectMappingsComplete: boolean;
  loaded: boolean;
}

interface CodexDesktopStateCache {
  statePath: string;
  identityKey: string | null;
  hostKey: string | null;
  device: number;
  inode: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  walSignature?: string;
  state: CodexDesktopState;
}

export function codexUnreadCompletionId(threadId: string, completedAtMs?: number): string {
  return createHash("sha256")
    .update("coding-lights:codex-unread:v1\0", "utf8")
    .update(threadId.trim().toLowerCase(), "utf8")
    .update(completedAtMs === undefined ? "" : `\0${completedAtMs}`, "utf8")
    .digest("hex");
}

let desktopStateCache: CodexDesktopStateCache | null = null;
function codexDesktopMappingsAreUsable(state: CodexDesktopState): boolean {
  return state.loaded && state.localProjectsLoaded && state.threadProjectAssignmentsLoaded
    && state.threadProjectMappingsComplete;
}

export type CodexSqliteSnapshotInspector = <Result>(
  databasePath: string,
  inspect: (database: { prepare(sql: string): { all(...params: Array<string | number>): unknown[] } }) => Result,
) => Result;

function safeGlobalStateStats(stats: fs.Stats, maxBytes: number): boolean {
  return stats.isFile()
    && !stats.isSymbolicLink()
    && stats.nlink === 1
    && (typeof process.getuid !== "function" || stats.uid === process.getuid())
    && stats.size >= 0
    && stats.size <= maxBytes;
}

function cachedDesktopState(
  statePath: string,
  binding: CodexUnreadBinding | null,
  stats: fs.Stats,
  walSignature?: string,
): CodexDesktopState | null {
  if (
    desktopStateCache
    && desktopStateCache.statePath === statePath
    && desktopStateCache.identityKey === (binding?.identityKey ?? null)
    && desktopStateCache.hostKey === (binding?.hostKey ?? null)
    && desktopStateCache.device === stats.dev
    && desktopStateCache.inode === stats.ino
    && desktopStateCache.mtimeMs === stats.mtimeMs
    && desktopStateCache.ctimeMs === stats.ctimeMs
    && desktopStateCache.size === stats.size
    && (walSignature === undefined || desktopStateCache.walSignature === walSignature)
  ) {
    return desktopStateCache.state;
  }
  return null;
}

function codexSqliteCompanionSignature(statePath: string): string | null {
  const parts: string[] = [];
  for (const suffix of ["-wal", "-shm"]) {
    try {
      const info = fs.lstatSync(`${statePath}${suffix}`);
      if (!safeGlobalStateStats(info, CODEX_GLOBAL_STATE_SQLITE_MAX_FILE_BYTES)) return null;
      parts.push(`${suffix}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        parts.push(`${suffix}:missing`);
      } else {
        return null;
      }
    }
  }
  return parts.join("|");
}

function readCodexDesktopSqliteState(
  statePath: string,
  decodeStringToken: CodexJsonStringDecoder,
  binding: CodexUnreadBinding | null,
  inspectSqlite: CodexSqliteSnapshotInspector,
): CodexDesktopState {
  try {
    if (!path.isAbsolute(statePath) || path.normalize(statePath) !== statePath) {
      return emptyCodexDesktopState();
    }
    const before = fs.lstatSync(statePath);
    if (!safeGlobalStateStats(before, CODEX_GLOBAL_STATE_SQLITE_MAX_FILE_BYTES)) return emptyCodexDesktopState();
    const walBefore = codexSqliteCompanionSignature(statePath);
    if (walBefore === null) return emptyCodexDesktopState();
    const cached = cachedDesktopState(statePath, binding, before, walBefore);
    if (cached) return cached;

    const buffer = inspectSqlite(statePath, (database) => {
      const schema = database.prepare("PRAGMA table_info(settings)").all() as Array<{ name?: unknown }>;
      const columns = new Set(schema.map((row) => row.name));
      if (!columns.has("scope") || !columns.has("key") || !columns.has("value")) {
        throw new Error("Codex global state sqlite schema is unexpected");
      }
      const budget = database.prepare(
        "SELECT COUNT(*) AS row_count, COALESCE(SUM(CASE WHEN typeof(value) = 'text' THEN length(CAST(value AS BLOB)) ELSE ? END), 0) AS total_bytes FROM settings WHERE scope = 'global' AND key IN ('local-projects', 'thread-project-assignments', 'projectless-thread-ids', 'electron-thread-read-state-v1')",
      ).all(CODEX_GLOBAL_STATE_MAX_FILE_BYTES + 1) as Array<{ row_count?: unknown; total_bytes?: unknown }>;
      const rowCount = typeof budget[0]?.row_count === "bigint" ? Number(budget[0].row_count) : budget[0]?.row_count;
      const totalSelectedBytes = typeof budget[0]?.total_bytes === "bigint"
        ? Number(budget[0].total_bytes)
        : budget[0]?.total_bytes;
      if (
        typeof rowCount !== "number"
        || !Number.isSafeInteger(rowCount)
        || rowCount < 0
        || rowCount > CODEX_GLOBAL_STATE_SQLITE_KEYS.length
        || typeof totalSelectedBytes !== "number"
        || !Number.isSafeInteger(totalSelectedBytes)
        || totalSelectedBytes < 0
        || totalSelectedBytes > CODEX_GLOBAL_STATE_MAX_FILE_BYTES
      ) {
        throw new Error("Codex global state sqlite selection exceeds pre-read bound");
      }
      const rows = database.prepare(
        "SELECT key, CASE WHEN typeof(value) = 'text' AND length(CAST(value AS BLOB)) <= ? THEN value END AS value, length(CAST(value AS BLOB)) AS byte_len FROM settings WHERE scope = 'global' AND key IN ('local-projects', 'thread-project-assignments', 'projectless-thread-ids', 'electron-thread-read-state-v1') LIMIT 5",
      ).all(CODEX_GLOBAL_STATE_MAX_FILE_BYTES) as Array<{ key?: unknown; value?: unknown; byte_len?: unknown }>;
      if (rows.length > CODEX_GLOBAL_STATE_SQLITE_KEYS.length) {
        throw new Error("Codex global state sqlite selection exceeded row bound");
      }
      const allowed = new Set<string>(CODEX_GLOBAL_STATE_SQLITE_KEYS);
      const seen = new Set<string>();
      const entries: string[] = [];
      let totalBytes = 2;
      for (const row of rows) {
        const byteLen = typeof row?.byte_len === "bigint" ? Number(row.byte_len) : row?.byte_len;
        if (
          typeof row?.key !== "string"
          || typeof row?.value !== "string"
          || !allowed.has(row.key)
          || typeof byteLen !== "number"
          || !Number.isSafeInteger(byteLen)
          || byteLen < 0
          || byteLen > CODEX_GLOBAL_STATE_MAX_FILE_BYTES
        ) {
          throw new Error("Codex global state sqlite row is invalid or exceeds bound");
        }
        if (seen.has(row.key)) {
          throw new Error(`duplicate selected Codex global state key: ${row.key}`);
        }
        seen.add(row.key);
        const valueBuffer = Buffer.from(row.value, "utf8");
        const valueCursor = createCodexJsonCursor(valueBuffer, decodeStringToken);
        valueCursor.skipValue(0);
        valueCursor.expectEnd();
        const pair = `${JSON.stringify(row.key)}:${row.value}`;
        totalBytes += Buffer.byteLength(pair, "utf8") + (entries.length > 0 ? 1 : 0);
        if (totalBytes > CODEX_GLOBAL_STATE_MAX_FILE_BYTES) {
          throw new Error("Codex global state sqlite selection exceeds byte bound");
        }
        entries.push(pair);
      }
      return Buffer.from(`{${entries.join(",")}}`, "utf8");
    });

    const after = fs.lstatSync(statePath);
    const walAfter = codexSqliteCompanionSignature(statePath);
    if (
      !safeGlobalStateStats(after, CODEX_GLOBAL_STATE_SQLITE_MAX_FILE_BYTES)
      || !sameNodeFileSnapshot(before, after)
      || walAfter !== walBefore
    ) {
      return emptyCodexDesktopState();
    }

    const state = parseCodexDesktopStateBuffer(buffer, decodeStringToken, binding);
    desktopStateCache = {
      statePath,
      identityKey: binding?.identityKey ?? null,
      hostKey: binding?.hostKey ?? null,
      device: after.dev,
      inode: after.ino,
      mtimeMs: after.mtimeMs,
      ctimeMs: after.ctimeMs,
      size: after.size,
      walSignature: walAfter,
      state,
    };
    return state;
  } catch {
    return emptyCodexDesktopState();
  }
}

function defaultCodexSqliteSnapshotInspector<Result>(
  databasePath: string,
  inspect: (database: { prepare(sql: string): { all(...params: Array<string | number>): unknown[] } }) => Result,
): Result {
  return withStableReadonlySqliteSnapshot(databasePath, inspect, {
    maxFamilyBytes: CODEX_GLOBAL_STATE_SQLITE_MAX_FILE_BYTES,
  });
}

export function readCodexDesktopState(
  statePath = findCodexGlobalStatePath(),
  decodeStringToken: CodexJsonStringDecoder = decodeCodexJsonStringToken,
  binding: CodexUnreadBinding | null = null,
  inspectSqlite: CodexSqliteSnapshotInspector = defaultCodexSqliteSnapshotInspector,
): CodexDesktopState {
  if (statePath.endsWith(".sqlite")) {
    return readCodexDesktopSqliteState(statePath, decodeStringToken, binding, inspectSqlite);
  }
  let descriptor: number | null = null;
  try {
    const before = fs.lstatSync(statePath);
    if (!safeGlobalStateStats(before, CODEX_GLOBAL_STATE_MAX_FILE_BYTES)) return emptyCodexDesktopState();
    const cached = cachedDesktopState(statePath, binding, before);
    if (cached) return cached;

    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    descriptor = fs.openSync(statePath, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(descriptor);
    if (!safeGlobalStateStats(opened, CODEX_GLOBAL_STATE_MAX_FILE_BYTES) || !sameNodeFileSnapshot(before, opened)) {
      return emptyCodexDesktopState();
    }
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== buffer.length) return emptyCodexDesktopState();
    const after = fs.fstatSync(descriptor);
    const live = fs.lstatSync(statePath);
    if (
      !safeGlobalStateStats(after, CODEX_GLOBAL_STATE_MAX_FILE_BYTES)
      || !safeGlobalStateStats(live, CODEX_GLOBAL_STATE_MAX_FILE_BYTES)
      || !sameNodeFileSnapshot(opened, after)
      || !sameNodeFileSnapshot(after, live)
    ) {
      return emptyCodexDesktopState();
    }

    const state = parseCodexDesktopStateBuffer(buffer, decodeStringToken, binding);
    desktopStateCache = {
      statePath,
      identityKey: binding?.identityKey ?? null,
      hostKey: binding?.hostKey ?? null,
      device: opened.dev,
      inode: opened.ino,
      mtimeMs: opened.mtimeMs,
      ctimeMs: opened.ctimeMs,
      size: opened.size,
      state,
    };
    return state;
  } catch {
    // Codex can run before the global state file exists, or rewrite it momentarily.
    return emptyCodexDesktopState();
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // A failed close cannot make untrusted desktop state authoritative.
      }
    }
  }
}

export function readCodexCurrentDesktopState(
  statePath = findCodexGlobalStatePath(),
  readBinding: () => CodexUnreadBinding | null = readCodexUnreadBinding,
): CodexDesktopState {
  const before = readBinding();
  const state = readCodexDesktopState(statePath, decodeCodexJsonStringToken, before);
  return sameCodexUnreadBinding(before, readBinding()) ? state : emptyCodexDesktopState();
}

export type CodexJsonStringDecoder = (token: string) => string;

function createCodexJsonCursor(buffer: Buffer, decodeStringToken: CodexJsonStringDecoder): SelectiveJsonCursor {
  return new SelectiveJsonCursor(buffer, decodeStringToken, {
    maxDepth: CODEX_GLOBAL_STATE_JSON_MAX_DEPTH,
    maxKeyBytes: CODEX_GLOBAL_STATE_KEY_MAX_BYTES,
  });
}

function parseCodexDesktopStateBuffer(
  buffer: Buffer,
  decodeStringToken: CodexJsonStringDecoder = decodeCodexJsonStringToken,
  binding: CodexUnreadBinding | null = null,
): CodexDesktopState {
  if (!isUtf8(buffer)) throw new Error("Codex global state contains invalid UTF-8");
  const cursor = createCodexJsonCursor(buffer, decodeStringToken);
  const localProjectRootsById = new Map<string, string[]>();
  const threadLocalProjectIds = new Map<string, string>();
  const rawProjectlessThreadIds = new Set<string>();
  const selectedTopLevelKeys = new Set<string>();

  cursor.readObject((key, depth) => {
    const selectedKey = selectedGlobalStateKey(cursor, key);
    if (!selectedKey) {
      cursor.skipValue(depth);
      return;
    }
    if (selectedTopLevelKeys.has(selectedKey)) {
      throw new Error(`duplicate selected Codex global state key: ${selectedKey}`);
    }
    selectedTopLevelKeys.add(selectedKey);
    if (selectedKey === "local-projects") {
      for (const [projectId, roots] of readSelectedLocalProjects(cursor, depth)) {
        localProjectRootsById.set(projectId, roots);
      }
    } else if (selectedKey === "thread-project-assignments") {
      for (const [threadId, projectId] of readSelectedThreadProjectAssignments(cursor, depth)) {
        threadLocalProjectIds.set(threadId, projectId);
      }
    } else {
      for (const threadId of readSelectedProjectlessThreadIds(cursor, depth)) {
        rawProjectlessThreadIds.add(threadId);
      }
    }
  });
  cursor.expectEnd();

  const projectlessThreadIds = new Set<string>();
  for (const threadId of rawProjectlessThreadIds) {
    if (!threadLocalProjectIds.has(threadId)) projectlessThreadIds.add(threadId);
  }
  if (threadLocalProjectIds.size + projectlessThreadIds.size > CODEX_GLOBAL_STATE_THREAD_LIMIT) {
    throw new Error("Codex global state thread count exceeds its bound");
  }

  const {
    ids: unreadThreadIds,
    loaded: unreadStateLoaded,
  } = readMappedUnreadState(
    buffer,
    new Set([...threadLocalProjectIds.keys(), ...projectlessThreadIds]),
    decodeStringToken,
    binding,
  );

  const projectNamesByPath = new Map<string, string>();
  const threadProjectPathsById = new Map<string, string>();
  for (const roots of localProjectRootsById.values()) {
    for (const value of roots) {
      const projectPath = boundedPathValue(value);
      if (!projectPath) continue;
      const identity = resolveProjectIdentity(projectPath);
      if (!identity) continue;
      const normalizedPath = identity.projectPath;
      if (
        !projectNamesByPath.has(normalizedPath)
        && projectNamesByPath.size >= CODEX_GLOBAL_STATE_PROJECT_LIMIT
      ) {
        throw new Error("Codex project state exceeds its bound");
      }
      projectNamesByPath.set(normalizedPath, identity.projectName);
    }
  }
  for (const [threadId, projectId] of threadLocalProjectIds) {
    const roots = localProjectRootsById.get(projectId) ?? [];
    for (const candidate of roots) {
      const projectPath = boundedPathValue(candidate);
      if (!projectPath) continue;
      const normalizedPath = normalizedProjectPath(projectPath);
      if (!normalizedPath || !projectNamesByPath.has(normalizedPath)) continue;
      threadProjectPathsById.set(threadId, normalizedPath);
      break;
    }
  }

  const onlyProjectlessLoaded = selectedTopLevelKeys.has("projectless-thread-ids")
    && !selectedTopLevelKeys.has("local-projects")
    && !selectedTopLevelKeys.has("thread-project-assignments");
  return {
    projectNamesByPath,
    threadProjectPathsById,
    projectlessThreadIds,
    unreadThreadIds,
    unreadStateLoaded,
    localProjectsLoaded: selectedTopLevelKeys.has("local-projects") || onlyProjectlessLoaded,
    threadProjectAssignmentsLoaded:
      selectedTopLevelKeys.has("thread-project-assignments") || onlyProjectlessLoaded,
    threadProjectMappingsComplete:
      threadProjectPathsById.size === threadLocalProjectIds.size,
    loaded: true,
  };
}

function selectedGlobalStateKey(
  cursor: SelectiveJsonCursor,
  token: JsonStringToken,
): "local-projects" | "thread-project-assignments" | "projectless-thread-ids" | null {
  for (const key of [
    "local-projects",
    "thread-project-assignments",
    "projectless-thread-ids",
  ] as const) {
    if (cursor.tokenEqualsAscii(token, key)) return key;
  }
  return null;
}

function readSelectedProjectlessThreadIds(
  cursor: SelectiveJsonCursor,
  depth: number,
): Set<string> {
  if (!cursor.nextValueIs(0x5b)) {
    throw new Error("Codex projectless thread ids are not an array");
  }
  const ids = new Set<string>();
  let scanned = 0;
  cursor.readArray(() => {
    scanned += 1;
    if (scanned > CODEX_GLOBAL_STATE_THREAD_LIMIT) {
      throw new Error("Codex projectless thread ids exceed their bound");
    }
    if (!cursor.nextValueIs(0x22)) {
      throw new Error("Codex projectless thread ids contain a non-string value");
    }
    const threadId = cursor.readDecodedString(CODEX_GLOBAL_STATE_THREAD_ID_TOKEN_MAX_BYTES).trim();
    if (!CODEX_THREAD_ID.test(threadId)) {
      throw new Error("Codex projectless thread id is invalid");
    }
    ids.add(threadId);
  }, depth);
  return ids;
}

function readSelectedLocalProjects(
  cursor: SelectiveJsonCursor,
  depth: number,
): Map<string, string[]> {
  const projects = new Map<string, string[]>();
  if (!cursor.nextValueIs(0x7b)) {
    throw new Error("Codex local project state is not an object");
  }
  let entryCount = 0;
  cursor.readObject((key, childDepth) => {
    entryCount += 1;
    if (entryCount > CODEX_GLOBAL_STATE_PROJECT_LIMIT) {
      throw new Error("Codex local project state exceeds its bound");
    }
    const projectId = cursor.decodeKey(key, CODEX_GLOBAL_STATE_KEY_MAX_BYTES).trim();
    if (!CODEX_LOCAL_PROJECT_ID.test(projectId)) {
      throw new Error("Codex local project has an invalid id");
    }
    if (projects.has(projectId)) {
      throw new Error("duplicate Codex local project");
    }
    projects.set(projectId, readSelectedLocalProject(cursor, childDepth, projectId));
  }, depth);
  return projects;
}

function readSelectedLocalProject(
  cursor: SelectiveJsonCursor,
  depth: number,
  expectedProjectId: string,
): string[] {
  if (!cursor.nextValueIs(0x7b)) {
    throw new Error("Codex local project is not an object");
  }
  let projectId: string | null = null;
  let rootPaths: string[] | null = null;
  cursor.readObject((key, childDepth) => {
    if (cursor.tokenEqualsAscii(key, "id")) {
      if (projectId !== null) throw new Error("duplicate Codex local project id");
      projectId = cursor.readSelectedStringValue(
        childDepth,
        CODEX_GLOBAL_STATE_KEY_MAX_BYTES,
      );
      return;
    }
    if (cursor.tokenEqualsAscii(key, "rootPaths")) {
      if (rootPaths !== null) throw new Error("duplicate Codex local project roots");
      rootPaths = readSelectedStringArray(
        cursor,
        childDepth,
        16,
        CODEX_GLOBAL_STATE_PATH_TOKEN_MAX_BYTES,
      );
      return;
    }
    cursor.skipValue(childDepth);
  }, depth);
  const selectedRootPaths = rootPaths as string[] | null;
  if (
    projectId !== expectedProjectId
    || selectedRootPaths === null
    || selectedRootPaths.length === 0
  ) {
    throw new Error("Codex local project is incomplete");
  }
  return selectedRootPaths;
}

function readSelectedThreadProjectAssignments(
  cursor: SelectiveJsonCursor,
  depth: number,
): Map<string, string> {
  const assignments = new Map<string, string>();
  if (!cursor.nextValueIs(0x7b)) {
    throw new Error("Codex thread project assignments are not an object");
  }
  let entryCount = 0;
  cursor.readObject((key, childDepth) => {
    entryCount += 1;
    if (entryCount > CODEX_GLOBAL_STATE_THREAD_LIMIT) {
      throw new Error("Codex thread project assignments exceed their bound");
    }
    const threadId = cursor.decodeKey(
      key,
      CODEX_GLOBAL_STATE_THREAD_ID_TOKEN_MAX_BYTES,
    ).trim();
    if (!CODEX_THREAD_ID.test(threadId)) {
      throw new Error("Codex thread project assignment has an invalid thread id");
    }
    if (assignments.has(threadId)) {
      throw new Error("duplicate Codex thread project assignment");
    }
    const assignment = readSelectedThreadProjectAssignment(cursor, childDepth);
    if (assignment) assignments.set(threadId, assignment);
  }, depth);
  return assignments;
}

function readSelectedThreadProjectAssignment(
  cursor: SelectiveJsonCursor,
  depth: number,
): string | null {
  if (!cursor.nextValueIs(0x7b)) {
    throw new Error("Codex thread project assignment is not an object");
  }
  let projectId: string | null = null;
  let projectKind: string | null = null;
  cursor.readObject((key, childDepth) => {
    if (cursor.tokenEqualsAscii(key, "projectId")) {
      if (projectId !== null) throw new Error("duplicate Codex assignment project id");
      projectId = cursor.readSelectedStringValue(
        childDepth,
        CODEX_GLOBAL_STATE_KEY_MAX_BYTES,
      );
      return;
    }
    if (cursor.tokenEqualsAscii(key, "projectKind")) {
      if (projectKind !== null) throw new Error("duplicate Codex assignment project kind");
      projectKind = cursor.readSelectedStringValue(childDepth, 128);
      return;
    }
    cursor.skipValue(childDepth);
  }, depth);
  if (projectKind === null || projectId === null) {
    throw new Error("Codex thread project assignment is incomplete");
  }
  if (projectKind !== "local") return null;
  if (!CODEX_LOCAL_PROJECT_ID.test(projectId)) {
    throw new Error("Codex thread project assignment has an invalid local project id");
  }
  return projectId;
}

function readMappedUnreadState(
  buffer: Buffer,
  relevantThreadIds: Set<string>,
  decodeStringToken: CodexJsonStringDecoder,
  binding: CodexUnreadBinding | null,
): { ids: Set<string>; loaded: boolean } {
  if (
    !binding
    || !/^[0-9a-f]{64}$/u.test(binding.identityKey)
    || !/^local:[0-9a-f]{64}$/u.test(binding.hostKey)
  ) return { ids: new Set(), loaded: false };
  const cursor = createCodexJsonCursor(buffer, decodeStringToken);
  let readStateSeen = false;
  let result = { ids: new Set<string>(), loaded: false };
  cursor.readObject((key, depth) => {
    if (!cursor.tokenEqualsAscii(key, "electron-thread-read-state-v1")) {
      cursor.skipValue(depth);
      return;
    }
    if (readStateSeen) {
      throw new Error("duplicate selected Codex global state key: electron-thread-read-state-v1");
    }
    readStateSeen = true;
    result = readSelectedMappedUnreadState(cursor, depth, relevantThreadIds, binding);
  });
  cursor.expectEnd();
  return result;
}

function readSelectedMappedUnreadState(
  cursor: SelectiveJsonCursor,
  depth: number,
  relevantThreadIds: Set<string>,
  binding: CodexUnreadBinding,
): { ids: Set<string>; loaded: boolean } {
  if (!cursor.nextValueIs(0x7b)) {
    cursor.skipValue(depth);
    return { ids: new Set(), loaded: false };
  }
  let versionSeen = false;
  let versionValid = false;
  let unreadSeen = false;
  let result = { ids: new Set<string>(), loaded: false };
  cursor.readObject((key, childDepth) => {
    if (cursor.tokenEqualsAscii(key, "version")) {
      if (versionSeen) throw new Error("duplicate Codex unread version");
      versionSeen = true;
      versionValid = cursor.readSelectedPrimitive() === "1";
      return;
    }
    if (!cursor.tokenEqualsAscii(key, "unreadByIdentity")) {
      cursor.skipValue(childDepth);
      return;
    }
    if (unreadSeen) throw new Error("duplicate Codex unread state");
    unreadSeen = true;
    result = readSelectedMappedUnreadIdentityState(cursor, childDepth, relevantThreadIds, binding);
  }, depth);
  return versionSeen && versionValid && unreadSeen ? result : { ids: new Set(), loaded: false };
}

function readSelectedMappedUnreadIdentityState(
  cursor: SelectiveJsonCursor,
  depth: number,
  relevantThreadIds: Set<string>,
  binding: CodexUnreadBinding,
): { ids: Set<string>; loaded: boolean } {
  if (!cursor.nextValueIs(0x7b)) {
    cursor.skipValue(depth);
    return { ids: new Set(), loaded: false };
  }
  let selectedIdentitySeen = false;
  let identityCount = 0;
  let result = { ids: new Set<string>(), loaded: true };
  cursor.readObject((key, childDepth) => {
    if (++identityCount > 32) throw new Error("Codex unread identity count exceeds its bound");
    if (!cursor.tokenEqualsAscii(key, binding.identityKey)) {
      cursor.skipValue(childDepth);
      return;
    }
    if (selectedIdentitySeen) throw new Error("duplicate selected Codex unread identity");
    selectedIdentitySeen = true;
    result = readSelectedMappedUnreadHostState(cursor, childDepth, relevantThreadIds, binding.hostKey);
  }, depth);
  return result;
}

function readSelectedMappedUnreadHostState(
  cursor: SelectiveJsonCursor,
  depth: number,
  relevantThreadIds: Set<string>,
  hostKey: string,
): { ids: Set<string>; loaded: boolean } {
  if (!cursor.nextValueIs(0x7b)) {
    cursor.skipValue(depth);
    return { ids: new Set(), loaded: false };
  }
  let selectedHostSeen = false;
  let hostCount = 0;
  let result = { ids: new Set<string>(), loaded: true };
  cursor.readObject((key, childDepth) => {
    if (++hostCount > 32) throw new Error("Codex unread host count exceeds its bound");
    if (!cursor.tokenEqualsAscii(key, hostKey)) {
      cursor.skipValue(childDepth);
      return;
    }
    if (selectedHostSeen) throw new Error("duplicate selected Codex unread host");
    selectedHostSeen = true;
    if (!cursor.nextValueIs(0x5b)) {
      cursor.skipValue(childDepth);
      return;
    }
    const ids = new Set<string>();
    let scanned = 0;
    cursor.readArray(() => {
      if (++scanned > CODEX_GLOBAL_STATE_UNREAD_SCAN_LIMIT) {
        throw new Error("Codex unread state exceeds its scan bound");
      }
      if (!cursor.nextValueIs(0x22)) {
        throw new Error("selected Codex unread array contains a non-string value");
      }
      const threadId = cursor.readDecodedString(CODEX_GLOBAL_STATE_THREAD_ID_TOKEN_MAX_BYTES);
      if (!CODEX_THREAD_ID.test(threadId) || !relevantThreadIds.has(threadId)) return;
      ids.add(threadId);
      if (ids.size > CODEX_GLOBAL_STATE_UNREAD_LIMIT) {
        throw new Error("loaded Codex unread state exceeds its bound");
      }
    }, childDepth);
    result = { ids, loaded: true };
  }, depth);
  return result;
}

function readSelectedStringArray(
  cursor: SelectiveJsonCursor,
  depth: number,
  limit: number,
  maxTokenBytes: number,
): string[] {
  const values: string[] = [];
  if (!cursor.nextValueIs(0x5b)) {
    cursor.skipValue(depth);
    return values;
  }
  cursor.readArray(() => {
    if (!cursor.nextValueIs(0x22)) {
      throw new Error("selected Codex global state array contains a non-string value");
    }
    if (values.length >= limit) {
      throw new Error("selected Codex global state array exceeds its bound");
    }
    values.push(cursor.readDecodedString(maxTokenBytes));
  }, depth);
  return values;
}

function decodeCodexJsonStringToken(token: string): string {
  const value = JSON.parse(token) as unknown;
  if (typeof value !== "string") throw new Error("Codex global state key is not a string");
  return value;
}

export function emptyCodexDesktopState(): CodexDesktopState {
  return {
    projectNamesByPath: new Map(),
    threadProjectPathsById: new Map(),
    projectlessThreadIds: new Set(),
    unreadThreadIds: new Set(),
    unreadStateLoaded: false,
    localProjectsLoaded: false,
    threadProjectAssignmentsLoaded: false,
    threadProjectMappingsComplete: false,
    loaded: false,
  };
}

export function findCodexGlobalStatePath(
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
): string {
  const sqlitePath = path.join(codexHome, ".codex-global-state.sqlite");
  try {
    fs.lstatSync(sqlitePath);
    return sqlitePath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return path.join(codexHome, ".codex-global-state.json");
    }
    return sqlitePath;
  }
}

function boundedPathValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= CODEX_GLOBAL_STATE_PATH_MAX_CHARS ? normalized : null;
}

function projectDisplayName(projectPath: string, desktopState: CodexDesktopState): string {
  const identity = resolveProjectIdentity(projectPath);
  if (!identity) return projectPath;
  return desktopState.projectNamesByPath.get(identity.projectPath) || identity.projectName;
}

export async function inspectCodexDesktopStateHealth(
  desktopState?: CodexDesktopState,
): Promise<{ok: boolean; message?: string}> {
  const state = desktopState ?? readCodexCurrentDesktopState();
  if (!state.loaded) {
    return { ok: false, message: "Cannot read Codex global state" };
  }
  if (!state.localProjectsLoaded || !state.threadProjectAssignmentsLoaded) {
    return { ok: false, message: "Codex project mapping is unavailable" };
  }
  if (!state.threadProjectMappingsComplete) {
    return { ok: false, message: "Current Codex thread has no project mapping" };
  }
  if (!state.unreadStateLoaded) {
    return { ok: false, message: CODEX_UNREAD_UNAVAILABLE };
  }
  for (const threadId of state.unreadThreadIds) {
    if (!state.threadProjectPathsById.has(threadId) && state.projectlessThreadIds?.has(threadId)) {
      continue;
    }
    const projectPath = state.threadProjectPathsById.get(threadId);
    const normalizedPath = projectPath ? normalizedProjectPath(projectPath) : "";
    if (!normalizedPath || !state.projectNamesByPath.has(normalizedPath)) {
      return { ok: false, message: "Unread Codex thread has no project mapping" };
    }
  }
  return { ok: true };
}

export function resetDesktopState() { desktopStateCache = null; }

export function desktopReadScope(state: CodexDesktopState, hosts: string[]): string | undefined {
  if (desktopStateCache?.state !== state || !state.unreadStateLoaded
    || !desktopStateCache.identityKey || !desktopStateCache.hostKey) return;
  return JSON.stringify([desktopStateCache.identityKey, desktopStateCache.hostKey, hosts.sort()]);
}

export function codexCurrentDesktopSignals(state: CodexDesktopState) {
  if (!codexDesktopMappingsAreUsable(state) || !state.unreadStateLoaded) return [];
  return [...state.unreadThreadIds].flatMap(taskId => {
    const projectPath = state.threadProjectPathsById.get(taskId) ?? "";
    if (!CODEX_THREAD_ID.test(taskId) || (projectPath
      ? !state.projectNamesByPath.has(projectPath) : !state.projectlessThreadIds?.has(taskId))) return [];
    return [{
      taskId, projectPath, projectName: projectPath ? projectDisplayName(projectPath, state) : "Unlinked project",
      ...(projectPath ? {} : {projectIdOverride: CODEX_DESKTOP_UNLINKED_PROJECT_ID}),
      status: "waiting_confirm", message: "New reply", source: "codex_desktop_unread",
      completionId: codexUnreadCompletionId(taskId),
    }];
  });
}

export function createColdBootUnreadEnhancer() {
  let hostScope: string | undefined;
  let startupUnread = new Set<string>();
  return (state: CodexDesktopState, scope?: string) => {
    if (scope !== hostScope) {
      hostScope = scope;
      startupUnread = new Set(scope ? state.unreadThreadIds : []);
    }
    for (const id of startupUnread) if (!state.unreadThreadIds.has(id)) startupUnread.delete(id);
    return scope ? codexCurrentDesktopSignals(state).filter(report => startupUnread.has(report.taskId)) : [];
  };
}
