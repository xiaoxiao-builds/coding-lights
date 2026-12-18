import type { SessionRecord } from "../state/session-table.js";
import {
  GENERATION_PATTERN,
  eventDecision,
  type ProcessEventPayload,
  STALE_WATCHER_RECONCILIATION_ERROR,
} from "../event-contract.js";
import { type ObservedState, type HandledObservation } from "../observation.js";
import { type TaskView, taskKey } from "../state/store.js";
import { CLAUDE_HOST_ID, CONVERSATION_METADATA_SOURCES } from "./sources.js";
import {
  ANTIGRAVITY_METADATA_SOURCE,
  CODEX_HOOK_SOURCES,
  type ConversationPresentation,
  isAntigravityConversationId,
} from "@coding-lights/shared";

export const CONVERSATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const GROK_BUILD_HOOK_PREFIX = "grok-build-hook-";


export function isConversationPresentation(value: unknown, host: unknown, titleOnly = false): value is ConversationPresentation | null {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => !["id", "title", "parent_id", "parent_title", "relation"].includes(key))) return false;
  if (typeof data.id !== "string" || data.id !== host
    || (titleOnly ? !isAntigravityConversationId(data.id) || Object.keys(data).some(key => key !== "id" && key !== "title")
      : !CLAUDE_HOST_ID.test(data.id) && !CONVERSATION_UUID.test(data.id))
    || (!("title" in data) && !("parent_id" in data))) return false;
  for (const key of ["title", "parent_title"]) {
    const text = data[key];
    if (key in data && (typeof text !== "string" || !text.length || text.length > 128
      || text.trim() !== text || text.normalize("NFC") !== text || /[\x00-\x1f\x7f]/u.test(text))) return false;
  }
  const parent = data.parent_id;
  if (("parent_id" in data) !== ("relation" in data)) return false;
  if ("parent_title" in data && !("parent_id" in data)) return false;
  if ("parent_id" in data && (typeof parent !== "string" || !(data.id.startsWith("local_") ? CLAUDE_HOST_ID : CONVERSATION_UUID).test(parent) || parent === host
    || typeof data.relation !== "string" || !["side_session", "fork", "handoff", "branch"].includes(data.relation))) return false;
  return true;
}

export function conversationIdentityForTask(task: TaskView, previous?: SessionRecord): string | undefined {
  if (task.platform !== "macos" || task.terminal_tty) return undefined;
  if (task.agent === "claude-code") return task.clientSurface === "desktop" ? task.desktopHostId : undefined;
  if (task.agent === "codex-desktop" && CONVERSATION_UUID.test(task.task_id)
    && !task.terminal_tty && task.clientSurface !== "unknown"
    && [...CODEX_HOOK_SOURCES, "codex-desktop-adapter", "codex_desktop_unread", "codex_desktop_view_ack", "ui_user_ack"].includes(task.ownerSource)) return task.task_id;
  if (task.agent === "grok-build" && (task.ownerSource.startsWith("grok_build_hook_") || task.ownerSource === "ui_user_ack")) {
    const id = task.task_id.startsWith(GROK_BUILD_HOOK_PREFIX) ? task.task_id.slice(GROK_BUILD_HOOK_PREFIX.length) : "";
    return CONVERSATION_UUID.test(id) && task.task_id === `${GROK_BUILD_HOOK_PREFIX}${id}` ? id : undefined;
  }
  // A passive watcher may refresh an already authenticated desktop session.
  if (previous?.project_id === task.project_id && previous.platform === task.platform && task.clientSurface !== "unknown"
    && task.clientSurface !== "terminal" && (task.agent === "grok-build"
      || task.agent === "codex-desktop" && task.ownerSource !== "codex-cli-adapter")) return previous.presentationHost;
  if (task.agent === "antigravity" && task.clientSurface === "desktop" && isAntigravityConversationId(task.task_id)) return task.task_id;
  return undefined;
}

export function isConversationMetadataEnvelope(payload: Record<string, unknown>): boolean {
  const isAntigravity = payload.source === ANTIGRAVITY_METADATA_SOURCE;
  const allowedKeys = isAntigravity
    ? ["project_id", "project_name", "task_id", "agent", "status", "source", "platform", "client_surface", "expected_generation", "conversation", "antigravity_project_id", "timestamp"]
    : ["project_id", "project_name", "task_id", "agent", "status", "source", "platform", "client_surface", "claude_desktop_session_id", "expected_generation", "conversation", "timestamp"];
  if (Object.keys(payload).some(key => !allowedKeys.includes(key))
    || typeof payload.project_id !== "string" || !payload.project_id || payload.project_id.length > 256
    || typeof payload.task_id !== "string" || !payload.task_id || payload.task_id.length > 256
    || typeof payload.source !== "string" || !CONVERSATION_METADATA_SOURCES.has(payload.source || "")
    || payload.status !== "metadata" || payload.platform !== "macos" || payload.client_surface !== "desktop"
    || typeof payload.expected_generation !== "string" || !GENERATION_PATTERN.test(payload.expected_generation)) return false;
  let id: string;
  if (payload.source === "claude_desktop_metadata") {
    if (payload.agent !== "claude-code" || typeof payload.claude_desktop_session_id !== "string" || !CLAUDE_HOST_ID.test(payload.claude_desktop_session_id)) return false;
    id = payload.claude_desktop_session_id;
  } else {
    if ("claude_desktop_session_id" in payload) return false;
    if (payload.source === "codex_desktop_metadata" && payload.agent === "codex-desktop" && CONVERSATION_UUID.test(payload.task_id)) id = payload.task_id;
    else if (payload.source === "grok_build_metadata" && payload.agent === "grok-build" && payload.task_id.startsWith(GROK_BUILD_HOOK_PREFIX) && CONVERSATION_UUID.test(payload.task_id.slice(GROK_BUILD_HOOK_PREFIX.length))) id = payload.task_id.slice(GROK_BUILD_HOOK_PREFIX.length);
    else if (isAntigravity && payload.agent === "antigravity" && isAntigravityConversationId(payload.task_id)) id = payload.task_id;
    else return false;
  }
  if (isAntigravity) {
    const hasConversation = "conversation" in payload;
    const hasSidebarProject = "antigravity_project_id" in payload;
    if (!hasConversation && !hasSidebarProject) return false;
    if (hasConversation && !isConversationPresentation(payload.conversation, id, true)) return false;
    if (hasSidebarProject && payload.antigravity_project_id !== null
      && (typeof payload.antigravity_project_id !== "string" || !CONVERSATION_UUID.test(payload.antigravity_project_id))) return false;
    return true;
  }
  return isConversationPresentation(payload.conversation, id, false);
}

export function observeConversationPresentation(state: ObservedState, payload: ProcessEventPayload): HandledObservation {
  if (!isConversationMetadataEnvelope(payload as unknown as Record<string, unknown>)) return {ok: false, error: "Invalid conversation metadata"};
  const key = taskKey(payload.project_id, payload.task_id, payload.agent);
  const task = state.get(key);
  const session = state.sessions.get(key);
  const id = payload.source === "claude_desktop_metadata" ? payload.claude_desktop_session_id
    : payload.source === "grok_build_metadata" ? payload.task_id.slice(GROK_BUILD_HOOK_PREFIX.length) : payload.task_id;
  if (!task || task.project_id !== payload.project_id || task.generation !== payload.expected_generation
    || !session || session.presentationHost !== id) return {ok: false, error: STALE_WATCHER_RECONCILIATION_ERROR};
  const hasConversation = "conversation" in payload;
  const hasSidebarProject = "antigravity_project_id" in payload;
  let value: ConversationPresentation | null | undefined;
  let changed = false;
  if (hasConversation) {
    const old = state.presentations.get(key)?.value;
    const raw = payload.conversation;
    value = raw === null ? null : {
      id: raw!.id,
      ...(raw?.title !== undefined ? {title: raw.title} : {}),
      ...(raw?.parent_id !== undefined ? {parent_id: raw.parent_id} : {}),
      ...(raw?.parent_title !== undefined ? {parent_title: raw.parent_title} : {}),
      ...(raw?.relation !== undefined ? {relation: raw.relation} : {}),
    };
    changed = JSON.stringify(old ?? null) !== JSON.stringify(value);
  }
  const sidebarProjectId = hasSidebarProject ? (payload.antigravity_project_id ?? null) : undefined;
  return {
    ...eventDecision(payload, state.projects.get(task.project_id)?.project_name || task.project_id,
      task.last_message || "", {status: task.current_status, stateChanged: changed}),
    evidence: {
      kind: "presentation", key, sessionGeneration: session.sessionGeneration,
      ...(value !== undefined ? { value } : {}),
      ...(sidebarProjectId !== undefined ? { sidebarProjectId } : {}),
    },
  };
}

export function hasUnexpectedPresentation(payload: ProcessEventPayload): boolean {
  return "claude_conversation" in payload || "conversation" in payload;
}
