import { createReadMarkers } from "../shared/read-markers.mjs";
import { isCompletionStatus, viewedReply } from "@coding-lights/shared";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { taskKey } from "./claude-watcher-transport.mjs";
import { readCurrentRuntimeConfig } from "./current-private-file.mjs";
import { JSON_INTEGER, selectCurrentJson } from "@coding-lights/shared/selective-json";

const SESSION_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SCOPE = /^[a-z0-9_-]{20,80}$/u;
const GENERATION = /^[0-9a-f]{32}$/u;
const MAX_ENTRIES = 512;
const MAX_DIRECTORIES = 64;
const MAX_SESSIONS = 32;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_POSTS = 8;
const METADATA_BUDGET_MS = 2_500;
const PRESENTATION_FIELDS = ["id", "title", "parent_id", "parent_title", "relation"];
const SCHEMA = {
  sessionId: true,
  title: true,
  forkedFromSessionId: true,
  lineageDetached: true,
  spawnedFrom: { sessionId: true, sideSession: true, userFork: true, handOff: true },
  lastFocusedAt: JSON_INTEGER,
  lastTurnEdgeAt: JSON_INTEGER,
};
const { lastFocusedAt, lastTurnEdgeAt, ...PRESENTATION_SCHEMA } = SCHEMA;
const VIEW_SCHEMA = { sessionId: SCHEMA.sessionId, lastFocusedAt, lastTurnEdgeAt };

export function createClaudePresentationPublisher({
  env = process.env,
  transport,
  root,
  readRuntimeConfig = readCurrentRuntimeConfig,
  decode = JSON.parse,
  metadataBudgetMs = METADATA_BUDGET_MS,
} = {}) {
  const turnEdges = createReadMarkers(5_000);
  let nextOffset = 0;
  return async ({ tasks, retiring, signal, onReceiptDeliveryFailed }) => {
    if (signal?.aborted) return false;
    const eligible = [...tasks.values()].filter((task) =>
      task.agent === "claude-code" && task.platform === "macos"
      && (task.host === undefined || task.host === "direct") && !task._acknowledgement
      && !retiring?.has(taskKey(task)) && task._client_surface === "desktop"
      && !task.terminal_tty && typeof task._host_session_id === "string" && SESSION_ID.test(task._host_session_id)
      && typeof task._generation === "string" && GENERATION.test(task._generation),
    );
    if (!eligible.length) return false;

    const pendingAll = eligible.filter(task => isCompletionStatus(String(task.status))
      && Number.isFinite(task._task_updated_at_ms));
    const confirmedAll = eligible.filter(task => String(task.status).toLowerCase() === "confirmed");
    // Prioritize unread completions needing read receipts, then rotate bounded batches of MAX_SESSIONS distinct session IDs so >32 sessions never stall.
    const uniqueSessionIds = [];
    const seenSessionIds = new Set();
    for (const task of [...pendingAll, ...confirmedAll, ...eligible]) {
      if (seenSessionIds.has(task._host_session_id)) continue;
      seenSessionIds.add(task._host_session_id);
      uniqueSessionIds.push(task._host_session_id);
    }
    const offset = uniqueSessionIds.length > MAX_SESSIONS ? nextOffset % uniqueSessionIds.length : 0;
    const sessionBatch = uniqueSessionIds.slice(offset, offset + MAX_SESSIONS);
    if (offset && sessionBatch.length < MAX_SESSIONS) {
      sessionBatch.push(...uniqueSessionIds.slice(0, MAX_SESSIONS - sessionBatch.length));
    }
    nextOffset = uniqueSessionIds.length > MAX_SESSIONS ? (offset + sessionBatch.length) % uniqueSessionIds.length : 0;
    const batchSessionIds = new Set(sessionBatch);
    const eligibleBySession = new Map();
    for (const task of eligible) {
      if (!batchSessionIds.has(task._host_session_id)) continue;
      let group = eligibleBySession.get(task._host_session_id);
      if (!group) {
        group = [];
        eligibleBySession.set(task._host_session_id, group);
      }
      group.push(task);
    }
    const batch = sessionBatch.flatMap(sessionId => eligibleBySession.get(sessionId) ?? []);
    const pending = pendingAll.filter(task => batchSessionIds.has(task._host_session_id));
    const confirmed = confirmedAll.filter(task => batchSessionIds.has(task._host_session_id));
    let enabled = false;
    let observations;
    try {
      enabled = (await readRuntimeConfig({ env, signal }))?.claudeConversationMetadataAccessEnabled === true;
      if (signal?.aborted) return false;
      if (!enabled) {
        turnEdges.clear();
      } else {
        const sourceRoot = root ?? path.join(
          env.HOME || os.homedir(), "Library", "Application Support", "Claude", "claude-code-sessions",
        );
        observations = await readCurrentClaudeSessionObservations(
          batchSessionIds, {
            root: sourceRoot, signal, decode,
            viewSessionIds: new Set([...pending, ...confirmed].map(task => task._host_session_id)),
          },
        );
      }
    } catch {
      // Missing presentation data revokes presentation only.
    }

    const markerKey = (task) => `${taskKey(task)}\0${task._host_session_id}`;
    for (const task of confirmed) {
      const view = observations?.get(task._host_session_id);
      if (view && view.lastTurnEdgeAtMs !== null) {
        turnEdges.remember(markerKey(task), view.lastTurnEdgeAtMs);
      }
    }

    const deliver = (event) => (typeof transport.deliverEvent === "function"
      ? transport.deliverEvent(event, { signal })
      : transport.postEvent(event, { signal }).then(ok => (ok ? "delivered" : "failed")));

    let remainingPending = enabled ? pendingAll.length : 0;
    for (const task of pending) {
      if (signal?.aborted) return false;
      const view = observations?.get(task._host_session_id);
      const taskMarkerKey = markerKey(task);
      if (!view || !turnEdges.isCurrent(taskMarkerKey, task._task_updated_at_ms, view.lastFocusedAtMs, view.lastTurnEdgeAtMs)
        || (view.lastTurnEdgeAtMs !== null && view.lastFocusedAtMs < view.lastTurnEdgeAtMs)) continue;
      let outcome = "failed";
      try {
        outcome = await deliver({
          project_id: task.project_id, task_id: task.task_id, agent: "claude-code", platform: "macos",
          ...viewedReply(task._generation, task.completion_id),
        });
      } catch {
        outcome = "failed";
      }
      if (outcome === "delivered") {
        remainingPending = Math.max(0, remainingPending - 1);
        if (view.lastTurnEdgeAtMs !== null) {
          turnEdges.remember(taskMarkerKey, view.lastTurnEdgeAtMs);
        }
      } else if (outcome === "failed") {
        onReceiptDeliveryFailed?.();
      }
    }

    // Give optional display metadata posts an independent budget so slow metadata never exhausts the core poll timeout.
    const metadataDeadline = AbortSignal.timeout(metadataBudgetMs);
    const metadataSignal = signal ? AbortSignal.any([signal, metadataDeadline]) : metadataDeadline;
    let attempts = 0;
    for (const task of batch) {
      if (signal?.aborted || metadataSignal.aborted || attempts >= MAX_POSTS) return enabled && remainingPending > 0;
      const presentation = observations?.get(task._host_session_id)?.presentation ?? null;
      if (samePresentation(presentation, task._conversation)) continue;
      attempts += 1;
      try {
        await transport.postEvent({
          agent: "claude-code", platform: "macos", client_surface: "desktop",
          project_id: task.project_id, task_id: task.task_id,
          claude_desktop_session_id: task._host_session_id, expected_generation: task._generation,
          status: "metadata", source: "claude_desktop_metadata", conversation: presentation,
        }, { signal: metadataSignal });
      } catch {
        if (signal?.aborted) return false;
      }
    }
    return enabled && remainingPending > 0;
  };
}

export async function readCurrentPresentations(sessionIds, options) {
  const observations = await readCurrentClaudeSessionObservations(sessionIds, { ...options, viewSessionIds: new Set() });
  return new Map([...observations].map(([id, observation]) => [id, observation?.presentation ?? null]));
}

export async function readCurrentClaudeSessionObservations(sessionIds, {
  root,
  signal,
  decode = JSON.parse,
  openFile = open,
  openDirectory = opendir,
  viewSessionIds = sessionIds,
} = {}) {
  if (!sessionIds.size || sessionIds.size > MAX_SESSIONS
    || [...sessionIds].some((id) => typeof id !== "string" || !SESSION_ID.test(id))) return new Map();
  const missing = new Map([...sessionIds].map((id) => [id, null]));
  if (typeof root !== "string" || !path.isAbsolute(root) || path.normalize(root) !== root
    || typeof process.getuid !== "function" || typeof constants.O_NOFOLLOW !== "number") return missing;

  const uid = BigInt(process.getuid());
  const handles = [];
  const matches = new Map();
  let entries = 0;
  let bytesReserved = 0;
  try {
    signal?.throwIfAborted();
    if (await realpath(root) !== root) return missing;
    const rootPin = await pinDirectory(root, handles, uid, signal);
    const queue = [{ pins: [rootPin], depth: 0 }];
    for (const { pins, depth } of queue) {
      const directory = pins.at(-1).name;
      await verifyDirectories(pins, signal);
      const handle = await openDirectory(directory, { bufferSize: 16 });
      try {
        await verifyDirectories(pins, signal);
      } catch (error) {
        await handle.close();
        throw error;
      }
      for await (const entry of handle) {
        signal?.throwIfAborted();
        if (++entries > MAX_ENTRIES) return missing;
        if (entry.isFile() && entry.name.endsWith(".json")) {
          const id = entry.name.slice(0, -5);
          if (!sessionIds.has(id)) continue;
          if (matches.has(id)) return missing;
          matches.set(id, pins);
        } else if (depth < 2 && entry.isDirectory() && SCOPE.test(entry.name)) {
          if (handles.length >= MAX_DIRECTORIES) return missing;
          const pin = await pinDirectory(path.join(directory, entry.name), handles, uid, signal);
          await verifyDirectories(pins, signal);
          queue.push({ pins: [...pins, pin], depth: depth + 1 });
        }
      }
      await verifyDirectories(pins, signal);
    }

    async function read(pins, id, includeView = false) {
      await verifyDirectories(pins, signal);
      const filename = path.join(pins.at(-1).name, `${id}.json`);
      let handle;
      try {
        const before = await lstat(filename, { bigint: true });
        if (!before.isFile() || before.uid !== uid || before.nlink !== 1n
          || before.size <= 0n || before.size > BigInt(MAX_FILE_BYTES)) return null;
        if (bytesReserved + Number(before.size) > MAX_TOTAL_BYTES) throw new RangeError("presentation read limit");
        bytesReserved += Number(before.size);
        signal?.throwIfAborted();
        handle = await openFile(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        if (identity(await handle.stat({ bigint: true })) !== identity(before)) return null;
        await verifyDirectories(pins, signal);
        if (identity(await lstat(filename, { bigint: true })) !== identity(before)) return null;

        const bytes = Buffer.alloc(Number(before.size));
        let offset = 0;
        while (offset < bytes.length) {
          signal?.throwIfAborted();
          const next = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!next.bytesRead) return null;
          offset += next.bytesRead;
        }
        await verifyDirectories(pins, signal);
        if (identity(await handle.stat({ bigint: true })) !== identity(before)
          || identity(await lstat(filename, { bigint: true })) !== identity(before)) return null;
        signal?.throwIfAborted();
        const metadata = selectCurrentJson(bytes, PRESENTATION_SCHEMA, { decode, discardInvalidShapes: true });
        const view = includeView ? selectCurrentJson(bytes, VIEW_SCHEMA, { decode }) : null;
        return {
          metadata: metadata?.sessionId === id ? metadata : null,
          view: view?.sessionId === id ? view : null,
        };
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ELOOP") return null;
        throw error;
      } finally {
        await handle?.close();
      }
    }

    const observations = new Map(missing);
    for (const [id, pins] of matches) {
      const record = await read(pins, id, viewSessionIds.has(id));
      if (!record?.metadata && !record?.view) continue;
      const { metadata, view } = record;
      const presentation = {};
      const title = displayTitle(metadata?.title);
      if (title) presentation.title = title;
      const parent = metadata && parentIdentity(metadata);
      if (parent) {
        const parentMetadata = (await read(pins, parent.id))?.metadata;
        if (parentMetadata) {
          presentation.parent_id = parent.id;
          presentation.relation = parent.relation;
          const parentTitle = displayTitle(parentMetadata.title);
          if (parentTitle) presentation.parent_title = parentTitle;
        }
      }
      const validTurnEdge = view?.lastTurnEdgeAt == null || Number.isSafeInteger(view.lastTurnEdgeAt);
      observations.set(id, {
        presentation: Object.keys(presentation).length ? { id, ...presentation } : null,
        lastFocusedAtMs: validTurnEdge && Number.isSafeInteger(view?.lastFocusedAt) ? view.lastFocusedAt : null,
        lastTurnEdgeAtMs: validTurnEdge ? view?.lastTurnEdgeAt ?? null : null,
      });
    }
    for (const pin of handles) await verifyDirectories([pin], signal);
    return observations;
  } catch {
    return missing;
  } finally {
    await Promise.allSettled(handles.map(({ handle }) => handle.close()));
  }
}

async function pinDirectory(name, handles, uid, signal) {
  signal?.throwIfAborted();
  const before = await lstat(name, { bigint: true });
  if (!before.isDirectory() || before.uid !== uid) throw new Error("untrusted presentation directory");
  const handle = await open(name, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const pin = { name, handle, identity: identity(before) };
  handles.push(pin);
  await verifyDirectories([pin], signal);
  return pin;
}

async function verifyDirectories(pins, signal) {
  for (const pin of pins) {
    signal?.throwIfAborted();
    if (identity(await pin.handle.stat({ bigint: true })) !== pin.identity
      || identity(await lstat(pin.name, { bigint: true })) !== pin.identity) {
      throw new Error("presentation directory changed");
    }
  }
}

function identity(value) {
  return [value.dev, value.ino, value.mode, value.uid, value.nlink, value.size, value.mtimeNs, value.ctimeNs].join(":");
}

function displayTitle(value) {
  if (typeof value !== "string") return "";
  const normalized = value.trim().normalize("NFC");
  if (/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(normalized)) return "";
  let title = normalized.slice(0, 128);
  if (/[\ud800-\udbff]$/u.test(title)) title = title.slice(0, -1);
  return title.trimEnd();
}

function parentIdentity(metadata) {
  if (Object.hasOwn(metadata, "lineageDetached") && metadata.lineageDetached !== false) return null;
  if (Object.hasOwn(metadata, "spawnedFrom") && metadata.spawnedFrom === undefined) return null;
  const spawned = metadata.spawnedFrom ?? {};
  if (["sideSession", "userFork", "handOff"].some((key) => Object.hasOwn(spawned, key)
    && typeof spawned[key] !== "boolean")) return null;
  const side = spawned.sideSession === true && spawned.userFork !== true && !metadata.forkedFromSessionId;
  const raw = side ? spawned.sessionId : metadata.forkedFromSessionId;
  if (typeof raw !== "string") return null;
  const id = raw.startsWith("local_") ? raw : `local_${raw}`;
  if (id === metadata.sessionId || !SESSION_ID.test(id)) return null;
  return { id, relation: side ? spawned.handOff === true ? "handoff" : "side_session" : "fork" };
}

function samePresentation(left, right) {
  if (!left || !right) return (left ?? null) === (right ?? null);
  return PRESENTATION_FIELDS.every((key) => left[key] === right[key]);
}
