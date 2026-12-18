import {
  createDaemonAccessTokenCache,
  directLoopbackFetch,
  createWatcherClient,
  isStaleGenerationConflict,
} from "../shared/daemon-loopback.mjs";

const MAX_ROWS = 256;
const MAX_KEYS = 512;
const MAX_EVENT_BYTES = 16 * 1024;
const DEFAULT_EVENT_URL = "http://127.0.0.1:18765/event";
const CLAUDE_AGENTS = new Set(["claude", "claude-code", "claude-desktop"]);
const CLAUDE_PROCESS_PREFIX = /^claude-(?:cli|desktop)-process-/u;
const CLAUDE_PROCESS_ID = /^claude-(cli|desktop)-process-[1-9][0-9]*-[0-9a-f]{32}$/u;
const GENERATION = /^[0-9a-f]{32}$/u;
const COMPLETION_ID = /^[0-9a-f]{64}$/u;
const DIRECT_SOURCES = new Set([
  "claude_code_attention_hook",
  "claude_code_watcher",
  "claude_desktop_watcher",
  "claude_code_cwd_changed_hook",
  "claude_code_notification_hook",
  "claude_code_post_tool_use_hook",
  "claude_code_post_tool_use_failure_hook",
  "claude_code_session_start_hook",
  "claude_code_session_end_hook",
  "claude_code_stop_hook",
  "claude_code_stop_failure_hook",
  "claude_code_user_prompt_submit_hook",
]);
const EVENT_FIELDS = [
  "project_id", "project_name", "agent", "task_id", "status", "message", "cwd",
  "terminal_tty", "client_surface", "claude_desktop_session_id", "platform",
  "source", "expected_generation", "timestamp",
  "completion_id", "orchestrator_agent", "delegation_origin",
];
const PRESENTATION_FIELDS = ["id", "title", "parent_id", "parent_title", "relation"];

export function taskKey({ agent, project_id, task_id }) {
  if (task_id === "unknown") return `${agent}:${project_id}:unknown`;
  return `${agent}:${task_id}`;
}

export function createMacosClaudeTransport({
  env = process.env,
  eventUrl = env.CODING_LIGHT_DAEMON_URL ?? env.CODING_LIGHT_DAEMON_EVENT_URL ?? DEFAULT_EVENT_URL,
  refreshLease = true,
  tokenCache = createDaemonAccessTokenCache(),
  fetchImpl = directLoopbackFetch,
} = {}) {
  let client;
  try {
    client = createWatcherClient({
      daemonEventUrl: eventUrl, env, platform: "darwin", tokenCache, fetchImpl,
    });
  } catch {
    // The invalid endpoint cannot trigger any credential or network access.
  }

  async function deliverEvent(event, { signal } = {}) {
    if (!client || signal?.aborted || !record(event)) return "failed";
    try {
      const sanitized = Object.fromEntries(EVENT_FIELDS.flatMap((key) => {
        const value = event[key];
        return scalar(value) ? [[key, value]] : [];
      }));
      if (event.source === "claude_desktop_metadata" && Object.hasOwn(event, "conversation")) {
        if (event.conversation === null) {
          sanitized.conversation = null;
        } else if (record(event.conversation)) {
          sanitized.conversation = Object.fromEntries(PRESENTATION_FIELDS.flatMap((key) =>
            typeof event.conversation[key] === "string" ? [[key, event.conversation[key]]] : [],
          ));
        } else {
          return "failed";
        }
      }
      const body = JSON.stringify(sanitized);
      if (Buffer.byteLength(body) > MAX_EVENT_BYTES) return "failed";
      const response = await client.post(body, signal);
      if (signal?.aborted) return "failed";
      let data = null;
      if (typeof response.json === "function") {
        try {
          data = await response.json();
        } catch {
          // Malformed JSON cannot verify delivery or a stale CAS conflict.
        }
      }
      if (response.ok && (typeof response.json !== "function" || data?.ok === true)) return "delivered";
      if (isStaleGenerationConflict(response.status, data)) return "conflict";
      return "failed";
    } catch {
      return "failed";
    }
  }

  return {
    async readTasks({ signal } = {}) {
      if (!client || signal?.aborted) return null;
      try {
        const response = await client.projects(refreshLease ? "claude-macos" : null, signal);
        if (!response.ok || signal?.aborted) return null;
        const payload = await response.json();
        return signal?.aborted ? null : normalizeClaudeCurrentTasks(payload);
      } catch {
        return null;
      }
    },
    deliverEvent,
    async postEvent(event, options = {}) {
      return (await deliverEvent(event, options)) === "delivered";
    },
  };
}

export function normalizeClaudeCurrentTasks(payload) {
  const acknowledgements = record(payload) && Object.hasOwn(payload, "acknowledged_completions")
    ? payload.acknowledged_completions : [];
  if (!record(payload) || payload.ok !== true || !boundedRows(payload.data) || !boundedRows(acknowledgements)) return null;

  const current = new Map();
  let directRows = 0;
  for (const project of payload.data) {
    if (!record(project) || !boundedRows(project.tasks)) return null;
    for (const row of project.tasks) {
      if (!record(row)) return null;
      if (!looksDirect(row)) continue;
      if (row.agent !== "claude-code") return null;
      if (row.platform === "windows") continue;
      directRows += 1;
      if (directRows > MAX_ROWS) return null;
      const task = directTask(project, row);
      if (task?.status.toLowerCase() === "inactive") continue;
      if (!task || !addUnique(current, task)) return null;
    }
  }

  const seenAcknowledgements = new Set();
  for (const row of acknowledgements) {
    if (!record(row)) return null;
    if (!looksDirect(row)) continue;
    if (row.agent !== "claude-code") return null;
    if (row.platform === "windows") continue;
    const acknowledgement = directAcknowledgement(row);
    if (!acknowledgement) return null;
    const key = taskKey(acknowledgement);
    if (seenAcknowledgements.has(key)) return null;
    seenAcknowledgements.add(key);
    const existing = current.get(key);
    if (existing) {
      if (
        existing.project_id !== acknowledgement.project_id
        || existing.task_id !== acknowledgement.task_id
        || existing.agent !== acknowledgement.agent
        || existing.platform !== acknowledgement.platform
        || CLAUDE_PROCESS_PREFIX.test(existing.task_id)
        || (existing.source !== "ui_user_ack" && !DIRECT_SOURCES.has(existing.source))
      ) {
        return null;
      }
      const ackUpdatedAtMs = parseTimestamp(row.updated_at);
      current.set(key, {
        ...existing,
        _acknowledgement_generation: acknowledgement._generation,
        ...(ackUpdatedAtMs !== null
          ? { _task_updated_at_ms: Math.max(existing._task_updated_at_ms ?? 0, ackUpdatedAtMs) }
          : {}),
      });
      continue;
    }
    if (!addUnique(current, { ...acknowledgement, _acknowledgement: true })) return null;
  }
  return current;
}

function directTask(project, row) {
  const projectId = boundedText(project.project_id, 256);
  const projectName = boundedText(project.project_name, 512);
  const taskId = boundedText(row.task_id, 256);
  if (row.platform !== "macos" || !projectId || !projectName || !taskId
    || boundedText(row.project_id, 256) !== projectId || !generation(row.generation)) return null;
  if (!DIRECT_SOURCES.has(row.source)
    && !(row.source === "ui_user_ack" && row.current_status === "confirmed")) return null;
  const family = CLAUDE_PROCESS_ID.exec(taskId)?.[1];
  if (row.source === "claude_code_watcher" ? family !== "cli"
    : row.source === "claude_desktop_watcher" ? family !== "desktop" || projectId !== "claude-desktop"
      : CLAUDE_PROCESS_PREFIX.test(taskId)) return null;

  const linkedProcess = typeof row.linked_process_task_id === "string"
    && CLAUDE_PROCESS_ID.exec(row.linked_process_task_id)?.[1] === "cli"
    && (!row.client_surface || row.client_surface === "terminal")
    ? { _linked_process_task_id: row.linked_process_task_id } : {};
  return {
    project_id: projectId, project_name: projectName, agent: "claude-code",
    task_id: taskId, status: typeof row.current_status === "string" ? row.current_status.trim() : "",
    message: typeof row.last_message === "string" ? row.last_message.trim().slice(0, 180) : "",
    cwd: boundedText(row.cwd, 4096), terminal_tty: sanitizeTty(row.terminal_tty),
    source: row.source, platform: "macos", _task_updated_at_ms: parseTimestamp(row.updated_at),
    _generation: row.generation, _client_surface: row.client_surface,
    _host_session_id: row.claude_desktop_session_id, _conversation: row.conversation,
    ...(typeof row.completion_id === "string" && COMPLETION_ID.test(row.completion_id)
      ? { completion_id: row.completion_id } : {}),
    ...linkedProcess,
  };
}

function directAcknowledgement(row) {
  const projectId = boundedText(row.project_id, 256);
  const taskId = boundedText(row.task_id, 256);
  if (row.platform !== "macos" || row.source !== "ui_user_ack"
    || !projectId || !taskId || CLAUDE_PROCESS_PREFIX.test(taskId) || !generation(row.generation)) return null;
  return {
    project_id: projectId, project_name: projectId, agent: "claude-code", task_id: taskId,
    status: "confirmed", message: "", cwd: "", terminal_tty: "",
    platform: "macos", source: "claude_code_watcher", _task_updated_at_ms: 0, _generation: row.generation,
  };
}

function looksDirect(row) {
  return (typeof row.agent === "string" && CLAUDE_AGENTS.has(row.agent.toLowerCase()))
    || DIRECT_SOURCES.has(row.source)
    || (typeof row.task_id === "string" && CLAUDE_PROCESS_PREFIX.test(row.task_id));
}

function addUnique(current, task) {
  const key = taskKey(task);
  if (current.has(key) || current.size >= MAX_KEYS) return false;
  current.set(key, task);
  return true;
}

function boundedText(value, max) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length <= max ? text : "";
}

function sanitizeTty(value) {
  return typeof value === "string"
    ? value.trim().replace(/^\/dev\//u, "").replace(/[^\p{L}\p{N}_/-]/gu, "") : "";
}

function parseTimestamp(value) {
  if (typeof value !== "string") return null;
  const iso = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/u.test(iso)) return null;
  const timestamp = Date.parse(/[Z+-]\d{0,2}(?::\d{2})?$/u.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function boundedRows(value) {
  return Array.isArray(value) && value.length <= MAX_ROWS;
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function generation(value) {
  return typeof value === "string" && GENERATION.test(value);
}

function scalar(value) {
  return typeof value === "string" || Number.isFinite(value) || typeof value === "boolean";
}
