import { createWatcherClient, positiveInteger } from "./daemon-loopback.mjs";

const MAX_ROWS = 256;
const MAX_REPORTED = 256;
export const TASK_GENERATION_PATTERN = /^[0-9a-f]{32}$/u;

export function eventKey(event) {
  return `${event.platform}:${event.agent}:${event.project_id}:${event.task_id}`;
}

function signature(event) {
  const { project_id, project_name, agent, task_id, status, message, cwd, source, client_surface, platform } = event;
  return JSON.stringify({ project_id, project_name, agent, task_id, status, message, cwd, source, client_surface, platform });
}

export function uniqueEvents(events) {
  const byKey = new Map();
  for (const event of events) byKey.set(eventKey(event), event);
  return [...byKey.values()];
}

// A missing snapshot cannot prove that the daemon forgot an event.
export function shouldReport(states, event, currentKeys) {
  const key = eventKey(event);
  if (event.status === "inactive") return currentKeys === null || currentKeys.has(key);
  if (currentKeys && !currentKeys.has(key)) return true;
  const previous = states.get(key);
  return previous ? previous !== signature(event) : currentKeys === null;
}

export function rememberReported(states, event) {
  const key = eventKey(event);
  states.delete(key);
  if (event.status === "inactive") return;
  states.set(key, signature(event));
  if (states.size > MAX_REPORTED) states.delete(states.keys().next().value);
}

export function pollInterval(active, present, { activeIntervalMs, idleIntervalMs, absentIntervalMs }, override) {
  const minimum = active ? 5_000 : present ? 15_000 : 60_000;
  const requested = active ? activeIntervalMs : present ? idleIntervalMs : absentIntervalMs;
  return Math.max(minimum, positiveInteger(override ?? requested, minimum));
}

export function failureBackoff(count, baseMs, maxMs) {
  const base = Math.max(15_000, positiveInteger(baseMs, 15_000));
  const cap = Math.max(120_000, positiveInteger(maxMs, 120_000));
  const doublings = Math.max(0, Math.trunc(Number(count) || 1) - 1);
  return Math.min(cap, base * 2 ** doublings);
}

function bounded(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) {
    throw new Error("Daemon snapshot is invalid or exceeded its safety bound");
  }
  return rows;
}

function validateIdentity(row) {
  if (typeof row.project_id !== "string" || !row.project_id
    || typeof row.task_id !== "string" || !row.task_id
    || typeof row.generation !== "string" || !TASK_GENERATION_PATTERN.test(row.generation)) {
    throw new Error("Invalid daemon task identity or generation");
  }
}

// Only return a plan after checking every owned row, including those past the
// delivery cap. Never retire part of a snapshot that later proves inconsistent.
export async function reconcileProcesses(options, policy) {
  const { signal, nowIso } = options;
  const observedAt = Date.parse(nowIso);
  if (!Number.isFinite(observedAt)) throw new Error("Invalid watcher observation time");
  const response = await createWatcherClient(options).projects(policy.lease, signal);
  if (!response.ok) throw new Error(`Watcher snapshot failed with HTTP ${response.status}`);
  const payload = await response.json();
  if (payload?.ok !== true) throw new Error("Unsuccessful daemon snapshot");
  const projects = bounded(payload.data);
  const acknowledgements = bounded(payload.acknowledged_completions === undefined ? [] : payload.acknowledged_completions);
  const events = [];
  const activeTaskKeys = new Set();
  let owned = 0;

  function retire(row, project) {
    if (events.length >= MAX_ROWS) return;
    const { project_id, task_id, agent, generation } = row;
    events.push({
      project_id, project_name: String(project?.project_name || project_id),
      agent, task_id, status: "inactive", message: policy.endedMessage(agent),
      cwd: project ? String(row.cwd || "") : "",
      source: policy.source, platform: policy.platform, timestamp: nowIso,
      expected_generation: generation,
    });
  }

  for (const project of projects) {
    for (const row of bounded(project?.tasks === undefined ? [] : project.tasks)) {
      if (!policy.looksOwned(row)) continue;
      const kind = policy.taskKind(row);
      if (!kind || typeof row.project_id !== "string" || !row.project_id || row.project_id !== project.project_id) {
        throw new Error("Invalid watcher task ownership or enclosing project");
      }
      // A workspace window is owned by its own reporter, even when no process is visible.
      if (kind === "workspace") {
        validateIdentity(row);
        continue;
      }
      const inactive = String(row.current_status || "").toLowerCase() === "inactive";
      if (inactive && policy.ignoreInactive) continue;
      validateIdentity(row);
      if (++owned > MAX_ROWS) throw new Error("Daemon task reconciliation exceeded its safety bound");
      if (inactive) continue;
      const key = eventKey(row);
      activeTaskKeys.add(key);
      if (Date.parse(row.updated_at) >= observedAt) continue;
      if (!policy.keep(row, kind, key)) retire(row, project);
    }
  }
  for (const row of acknowledgements) {
    if (!policy.ownsAcknowledgement(row)) continue;
    validateIdentity(row);
    if (row.source !== "ui_user_ack") throw new Error("Invalid daemon acknowledgement source");
    // A reply may be old even when the user has only just acknowledged it.
    if (!(Date.parse(row.updated_at) < observedAt) || row.completion_observed_at_ms >= observedAt
      || policy.keep(row, "acknowledgement")) continue;
    if (policy.trackAcknowledgements) activeTaskKeys.add(eventKey(row));
    retire(row);
  }
  return { events, activeTaskKeys, projects };
}
