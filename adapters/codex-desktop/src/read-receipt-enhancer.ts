import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";
import { sameNodeFileSnapshot } from "./watcher-runtime.js";
const CODEX_GLOBAL_STATE_THREAD_LIMIT = 256;
const CODEX_VIEW_LOG_TAIL_MAX_BYTES = 256 * 1024;
const CODEX_VIEW_LOG_INITIAL_SCAN_MAX_BYTES = 16 * 1024 * 1024;
const CODEX_VIEW_LOG_FILE_MAX_BYTES = 128 * 1024 * 1024;
const CODEX_VIEW_LOG_DIRECTORY_ENTRY_LIMIT = 256;
const CODEX_VIEW_LOG_MATCH_LIMIT = 64;
const CODEX_VIEW_LOG_CACHE_LIMIT = 4;
const CODEX_VIEW_LOG_LINE_MAX_BYTES = 2 * 1024;
const CODEX_VIEW_FUTURE_SKEW_MS = 5_000;
const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CODEX_DESKTOP_LOG_NAME = /^codex-desktop-[0-9a-f-]{36}-(\d+)-t\d{1,2}-i1-\d{6}-\d+\.log$/u;
const CODEX_VIEW_EVENT_PREFIX = "info [electron-message-handler] thread_stream_view_activity_changed ";
const CODEX_VIEW_EVENT_PREFIX_BYTES = Buffer.from(CODEX_VIEW_EVENT_PREFIX, "ascii");
const CODEX_VIEW_EVENT_FIELDS = new Set([
  "active",
  "conversationId",
  "rendererWebContentsId",
  "rendererWindowAppearance",
  "rendererWindowFocused",
  "rendererWindowId",
  "rendererWindowVisible",
  "resumeState",
  "streamRole",
]);
export interface CodexDesktopViewActivity {
  threadId: string;
  observedAtMs: number;
}

export interface CodexDesktopLogObservations {
  authoritative: boolean;
  failureReason?: "directory_enumeration_overflow" | "current_pid_candidate_overflow"
    | "candidate_identity_race" | "candidate_read_failure";
  viewActivities: CodexDesktopViewActivity[];
}

class CodexLogObservationError extends Error {
  constructor(readonly reason: NonNullable<CodexDesktopLogObservations["failureReason"]>) {
    super(reason);
  }
}

export interface ReadCodexDesktopLogObservationsOptions {
  desktopPids: ReadonlySet<number>;
  relevantThreadIds: ReadonlySet<string>;
  nowMs?: number;
  logRoot?: string;
}

interface CodexViewLogIdentity {
  device: number;
  inode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CodexViewLogCandidate extends CodexViewLogIdentity {
  filePath: string;
}

interface CodexViewLogCacheEntry extends CodexViewLogIdentity {
  processedSize: number;
  relevantThreadIds: ReadonlySet<string>;
  viewActivities: readonly CodexDesktopViewActivity[];
}

const codexViewLogCache = new Map<string, CodexViewLogCacheEntry>();
export function codexViewedUnreadThreads(
  relevantThreadIds: ReadonlySet<string>,
  viewActivities: readonly CodexDesktopViewActivity[],
  nowMs: number,
): ReadonlyMap<string, number> {
  return new Map(viewActivities
    .filter((view) => (
      relevantThreadIds.has(view.threadId)
      && Number.isFinite(view.observedAtMs)
      && view.observedAtMs <= nowMs + CODEX_VIEW_FUTURE_SKEW_MS
    ))
    .map((view) => [view.threadId, view.observedAtMs] as const));
}

export function parseCodexDesktopViewActivityLine(
  line: string,
): CodexDesktopViewActivity | null {
  const parsed = parseAllowlistedCodexLogFields(
    line,
    CODEX_VIEW_EVENT_PREFIX,
    CODEX_VIEW_EVENT_FIELDS,
  );
  if (!parsed) return null;
  const { fields, observedAtMs } = parsed;
  const threadId = fields.get("conversationId") ?? "";
  if (
    !CODEX_THREAD_ID.test(threadId)
    || fields.get("active") !== "true"
    || fields.get("rendererWindowFocused") !== "true"
    || fields.get("rendererWindowVisible") !== "true"
    || !new Set(["resumed", "needs_resume"]).has(fields.get("resumeState") ?? "")
  ) {
    return null;
  }
  return { threadId, observedAtMs };
}

function parseAllowlistedCodexLogFields(
  line: string,
  prefix: string,
  allowedFields: ReadonlySet<string>,
): { fields: Map<string, string>; observedAtMs: number } | null {
  if (!line || Buffer.byteLength(line, "utf8") > CODEX_VIEW_LOG_LINE_MAX_BYTES) return null;
  const separator = line.indexOf(" ");
  if (separator < 1) return null;
  const observedAtMs = Date.parse(line.slice(0, separator));
  if (!Number.isFinite(observedAtMs)) return null;
  const body = line.slice(separator + 1);
  if (!body.startsWith(prefix)) return null;

  const fields = new Map<string, string>();
  for (const token of body.slice(prefix.length).trim().split(" ")) {
    const equals = token.indexOf("=");
    if (equals < 1 || equals === token.length - 1) return null;
    const key = token.slice(0, equals);
    const value = token.slice(equals + 1);
    if (!allowedFields.has(key) || fields.has(key) || value.length > 128) return null;
    fields.set(key, value);
  }
  return { fields, observedAtMs };
}

export function readCodexDesktopLogObservations({
  desktopPids,
  relevantThreadIds,
  nowMs = Date.now(),
  logRoot = path.join(os.homedir(), "Library", "Logs", "com.openai.codex"),
}: ReadCodexDesktopLogObservationsOptions): CodexDesktopLogObservations {
  if (relevantThreadIds.size === 0) {
    clearCodexViewLogCache();
    return { authoritative: true, viewActivities: [] };
  }
  if (
    desktopPids.size === 0
    || relevantThreadIds.size > CODEX_GLOBAL_STATE_THREAD_LIMIT
    || [...relevantThreadIds].some((threadId) => !CODEX_THREAD_ID.test(threadId))
    || !Number.isFinite(nowMs)
    || !path.isAbsolute(logRoot)
    || path.normalize(logRoot) !== logRoot
  ) {
    clearCodexViewLogCache();
    return { authoritative: false, viewActivities: [] };
  }
  // Release metadata outside the current scope immediately, including when a
  // subsequent file read fails. Keep the intersection so adding another thread
  // cannot erase a still-current lifecycle beyond the bounded initial tail.
  for (const cached of codexViewLogCache.values()) {
    cached.viewActivities = cached.viewActivities.filter(
      (activity) => relevantThreadIds.has(activity.threadId),
    );
    cached.relevantThreadIds = new Set(
      [...cached.relevantThreadIds].filter((threadId) => relevantThreadIds.has(threadId)),
    );
  }
  try {
    const candidates = currentCodexViewLogCandidates(logRoot, desktopPids, nowMs);
    if (candidates.length === 0) {
      return { authoritative: false, viewActivities: [] };
    }
    const latestByThread = new Map<string, CodexDesktopViewActivity>();
    for (const candidate of candidates) {
      const observations = cachedCodexDesktopLogObservations(candidate, relevantThreadIds);
      if (observations === null) {
        throw new CodexLogObservationError("candidate_read_failure");
      }
      for (const activity of observations.viewActivities) {
        if (
          activity.observedAtMs > nowMs + CODEX_VIEW_FUTURE_SKEW_MS
        ) {
          continue;
        }
        const previous = latestByThread.get(activity.threadId);
        if (!previous || previous.observedAtMs < activity.observedAtMs) {
          latestByThread.set(activity.threadId, activity);
        }
      }
    }
    return {
      authoritative: true,
      viewActivities: [...latestByThread.values()],
    };
  } catch (error) {
    return {
      authoritative: false, viewActivities: [],
      failureReason: error instanceof CodexLogObservationError ? error.reason : "candidate_read_failure",
    };
  }
}

function currentCodexViewLogCandidates(
  logRoot: string,
  desktopPids: ReadonlySet<number>,
  nowMs: number,
): CodexViewLogCandidate[] {
  // Attempt-local names only: no metadata or content is accessed before both
  // enumerations are complete. An overflow can never yield a partial snapshot.
  const candidatePaths: string[] = [];
  for (const dayOffset of [0, -1]) {
    const date = new Date(nowMs);
    date.setDate(date.getDate() + dayOffset);
    const directory = path.join(
      logRoot,
      String(date.getFullYear()).padStart(4, "0"),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    );
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(directory, { bufferSize: 32 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      for (let inspected = 0; inspected <= CODEX_VIEW_LOG_DIRECTORY_ENTRY_LIMIT; inspected += 1) {
        const entry = handle.readSync();
        if (entry === null) break;
        if (inspected === CODEX_VIEW_LOG_DIRECTORY_ENTRY_LIMIT) {
          throw new CodexLogObservationError("directory_enumeration_overflow");
        }
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        const match = entry.name.match(CODEX_DESKTOP_LOG_NAME);
        const pid = match ? Number(match[1]) : Number.NaN;
        if (!Number.isSafeInteger(pid) || !desktopPids.has(pid)) continue;
        if (candidatePaths.length === CODEX_VIEW_LOG_MATCH_LIMIT) {
          throw new CodexLogObservationError("current_pid_candidate_overflow");
        }
        candidatePaths.push(path.join(directory, entry.name));
      }
    } finally {
      // A failed close is also a failed attempt, not proof of completeness.
      handle.closeSync();
    }
  }
  const candidates: CodexViewLogCandidate[] = [];
  for (const candidate of candidatePaths) {
    let info: fs.Stats;
    try {
      info = fs.lstatSync(candidate);
    } catch {
      throw new CodexLogObservationError("candidate_identity_race");
    }
    if (!codexViewLogStatsAreSafe(info)) {
      throw new CodexLogObservationError("candidate_identity_race");
    }
    candidates.push({
      filePath: candidate,
      device: info.dev,
      inode: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
    });
  }
  // Codex normally rotates several task-index logs for one desktop PID. The
  // two bounded day directories cap this metadata scan; only the newest files
  // are opened, so older rotations must not turn a healthy signal source red.
  return candidates
    .sort((left, right) => (right.size > 0 ? 1 : 0) - (left.size > 0 ? 1 : 0)
      || right.mtimeMs - left.mtimeMs
      || right.ctimeMs - left.ctimeMs
      || Buffer.compare(Buffer.from(left.filePath), Buffer.from(right.filePath)))
    .slice(0, CODEX_VIEW_LOG_CACHE_LIMIT);
}

function cachedCodexDesktopLogObservations(
  candidate: CodexViewLogCandidate,
  relevantThreadIds: ReadonlySet<string>,
): CodexDesktopLogObservations | null {
  const cached = codexViewLogCache.get(candidate.filePath);
  const unchanged = Boolean(cached && sameCodexViewLogIdentity(cached, candidate));
  const scopeExpanded = Boolean(cached && [...relevantThreadIds].some(
    (threadId) => !cached.relevantThreadIds.has(threadId),
  ));
  if (cached && unchanged && !scopeExpanded) {
    // Reuse decoded metadata, not an unchecked pathname. The zero-byte slice
    // verifies the same descriptor/path identity without rereading log content.
    if (readSafeCodexLogSlice(candidate, candidate.size, false, relevantThreadIds) === null) return null;
    codexViewLogCache.delete(candidate.filePath);
    codexViewLogCache.set(candidate.filePath, cached);
    return {
      authoritative: true,
      viewActivities: [...cached.viewActivities],
    };
  }

  const canContinue = Boolean(
    cached
    && cached.device === candidate.device
    && cached.inode === candidate.inode
    && candidate.size > cached.size
    && candidate.size - cached.processedSize <= CODEX_VIEW_LOG_TAIL_MAX_BYTES,
  );
  const retainCurrent = Boolean(cached && (unchanged || canContinue));
  // A newly relevant thread may have a lifecycle in the already-read tail.
  // Rescan within the same initial budget, but retain the current intersection
  // only while the previous file snapshot or incremental continuity is valid.
  const offset = canContinue && !scopeExpanded
    ? cached!.processedSize
    : Math.max(0, candidate.size - CODEX_VIEW_LOG_INITIAL_SCAN_MAX_BYTES);
  if (!retainCurrent) codexViewLogCache.delete(candidate.filePath);
  const decoded = readSafeCodexLogSlice(
    candidate,
    offset,
    offset > 0 && (!canContinue || scopeExpanded),
    relevantThreadIds,
  );
  if (decoded === null) return null;

  const viewActivities = new Map<string, CodexDesktopViewActivity>();
  if (retainCurrent) {
    for (const activity of cached!.viewActivities) viewActivities.set(activity.threadId, activity);
  }
  for (const activity of decoded.viewActivities) {
    const previous = viewActivities.get(activity.threadId);
    if (!previous || previous.observedAtMs < activity.observedAtMs) {
      viewActivities.set(activity.threadId, activity);
    }
  }
  codexViewLogCache.set(candidate.filePath, {
    device: candidate.device,
    inode: candidate.inode,
    size: candidate.size,
    mtimeMs: candidate.mtimeMs,
    ctimeMs: candidate.ctimeMs,
    processedSize: offset + decoded.processedBytes,
    relevantThreadIds: new Set(relevantThreadIds),
    viewActivities: [...viewActivities.values()],
  });
  while (codexViewLogCache.size > CODEX_VIEW_LOG_CACHE_LIMIT) {
    const oldestPath = codexViewLogCache.keys().next().value as string | undefined;
    if (oldestPath === undefined) break;
    codexViewLogCache.delete(oldestPath);
  }
  return {
    authoritative: true,
    viewActivities: [...viewActivities.values()],
  };
}

export function clearCodexViewLogCache(): void {
  codexViewLogCache.clear();
}

function sameCodexViewLogIdentity(
  left: CodexViewLogIdentity,
  right: CodexViewLogIdentity,
): boolean {
  return left.device === right.device
    && left.inode === right.inode
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

function readSafeCodexLogSlice(
  candidate: CodexViewLogCandidate,
  offset: number,
  beginsMidLine: boolean,
  relevantThreadIds: ReadonlySet<string>,
): (CodexDesktopLogObservations & { processedBytes: number }) | null {
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(candidate.filePath, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(descriptor);
    if (!codexViewLogStatsAreSafe(opened) || !sameCodexViewLogIdentity(candidate, {
      device: opened.dev,
      inode: opened.ino,
      size: opened.size,
      mtimeMs: opened.mtimeMs,
      ctimeMs: opened.ctimeMs,
    })) throw new CodexLogObservationError("candidate_identity_race");
    if (
      !Number.isSafeInteger(offset)
      || offset < 0
      || offset > opened.size
      || opened.size - offset > CODEX_VIEW_LOG_INITIAL_SCAN_MAX_BYTES
    ) {
      return null;
    }
    const buffer = Buffer.allocUnsafe(opened.size - offset);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = fs.readSync(
        descriptor,
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        offset + bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    const after = fs.fstatSync(descriptor);
    const live = fs.lstatSync(candidate.filePath);
    if (
      bytesRead !== buffer.length
      || !codexViewLogStatsAreSafe(after)
      || !codexViewLogStatsAreSafe(live)
      || !sameNodeFileSnapshot(opened, after)
      || !sameNodeFileSnapshot(after, live)
    ) {
      throw new CodexLogObservationError("candidate_identity_race");
    }
    const decoded = decodeAllowlistedCodexLogObservations(buffer, beginsMidLine, relevantThreadIds);
    const openDescriptor = descriptor;
    descriptor = null;
    try {
      fs.closeSync(openDescriptor);
    } catch {
      // A decoded view cannot become an acknowledgement after cleanup failed.
      throw new CodexLogObservationError("candidate_read_failure");
    }
    return decoded;
  } catch (error) {
    if (error instanceof CodexLogObservationError) throw error;
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Best-effort cleanup on an already-failed observation path.
      }
    }
  }
}

function decodeAllowlistedCodexLogObservations(
  buffer: Buffer,
  beginsMidLine: boolean,
  relevantThreadIds: ReadonlySet<string>,
): CodexDesktopLogObservations & { processedBytes: number } {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const latestViewByThread = new Map<string, CodexDesktopViewActivity>();
  let lineStart = 0;
  if (beginsMidLine) {
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline < 0) {
      return {
        authoritative: true,
        processedBytes: 0,
        viewActivities: [],
      };
    }
    lineStart = firstNewline + 1;
  }
  while (lineStart < buffer.length) {
    const lineEnd = buffer.indexOf(0x0a, lineStart);
    if (lineEnd < 0) break;
    const byteLength = lineEnd - lineStart;
    if (byteLength > 0 && byteLength <= CODEX_VIEW_LOG_LINE_MAX_BYTES) {
      const hasView = bufferContainsWithinLine(
        buffer,
        CODEX_VIEW_EVENT_PREFIX_BYTES,
        lineStart,
        lineEnd,
      );
      if (hasView) {
        const line = decoder.decode(buffer.subarray(lineStart, lineEnd));
        const view = parseCodexDesktopViewActivityLine(line);
        if (view && relevantThreadIds.has(view.threadId)) {
          const previous = latestViewByThread.get(view.threadId);
          if (!previous || previous.observedAtMs < view.observedAtMs) {
            latestViewByThread.set(view.threadId, view);
          }
        }
      }
    }
    lineStart = lineEnd + 1;
  }
  return {
    authoritative: true,
    processedBytes: lineStart,
    viewActivities: [...latestViewByThread.values()],
  };
}

function bufferContainsWithinLine(
  buffer: Buffer,
  needle: Buffer,
  lineStart: number,
  lineEnd: number,
): boolean {
  return buffer.subarray(lineStart, lineEnd).indexOf(needle) >= 0;
}

function codexViewLogStatsAreSafe(info: fs.Stats): boolean {
  if (
    !info.isFile()
    || info.isSymbolicLink()
    || info.nlink !== 1
    || info.size < 0
    || info.size > CODEX_VIEW_LOG_FILE_MAX_BYTES
  ) {
    return false;
  }
  return typeof process.getuid !== "function" || info.uid === process.getuid();
}



export function exactViewReceipt(task: {task_id: string; generation?: string; completion_id?: string;
  current_status: string; terminal_tty?: string; client_surface?: string}, updatedAtMs: number,
  evidence: {readScope?: string; mapped: ReadonlySet<string>; unread: ReadonlySet<string>;
    views: ReadonlyMap<string, number>; observedUnread: ReadonlyMap<string, string>},
  nextUnread: Map<string, string>): number | undefined {
  if (task.current_status !== "waiting_confirm" || !task.completion_id || !task.generation
    || task.terminal_tty || task.client_surface === "unknown") return;
  if (evidence.readScope && evidence.mapped.has(task.task_id)) {
    const observation = JSON.stringify([evidence.readScope, task.generation, task.completion_id]);
    if (evidence.unread.has(task.task_id)) nextUnread.set(task.task_id, observation);
    else if (evidence.observedUnread.get(task.task_id) === observation) return Date.now();
  }
  const view = evidence.views.get(task.task_id);
  return view !== undefined && view >= updatedAtMs ? view : undefined;
}
