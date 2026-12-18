import type { DesktopSnapshot, Project, SnapshotVersion, WsMessage } from "./types.js";
import { isModelId } from "./types.js";
import { isToolDescriptorList } from "./tool-descriptor.js";
import { nextPageField, type ProjectsPageBoundary } from "./projects-pagination.js";
import { isPlatformQuotaList, isToolGroupStateList, type PlatformQuota } from "./platform-quota.js";

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isIdentity = (value: unknown): value is string => isText(value) && value.length > 0;
const isColor = (value: unknown) => value === "green" || value === "yellow" || value === "red";
const keysAllowed = (value: JsonObject, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const optional = (value: JsonObject, key: string, accepts: (field: unknown) => boolean) => !(key in value) || accepts(value[key]);

function isTask(value: unknown, projectId: string, ids: ReadonlySet<string>, names: ReadonlySet<string>): boolean {
  if (!isObject(value) || !keysAllowed(value, [
    "task_id", "project_id", "agent", "source", "platform", "current_status", "current_color",
    "last_message", "cwd", "terminal_tty", "client_surface", "row_kind", "group_label", "opaque_jump_handle", "linked_process_task_id",
    "completion_id", "generation", "delegated_agents", "delegated_models", "updated_at", "conversation",
  ])) return false;
  return value.project_id === projectId && isIdentity(value.task_id) && typeof value.agent === "string" && names.has(value.agent)
    && (value.row_kind === "host_presence" || value.row_kind === "project_presence" || value.row_kind === "session")
    && isText(value.opaque_jump_handle) && /^[0-9a-f]{64}$/u.test(value.opaque_jump_handle)
    && optional(value, "group_label", label)
    && isIdentity(value.current_status) && isColor(value.current_color)
    && ["source", "platform", "last_message", "cwd", "terminal_tty", "linked_process_task_id", "completion_id", "updated_at"].every((key) => optional(value, key, isText))
    && optional(value, "delegated_agents", field => Array.isArray(field) && field.length > 0
      && new Set(field).size === field.length && field.every(id => ids.has(id)))
    && optional(value, "delegated_models", field => Array.isArray(field) && field.length > 0
      && field.every(item => isObject(item) && keysAllowed(item, ["agent", "model"])
        && Array.isArray(value.delegated_agents) && value.delegated_agents.includes(item.agent) && isModelId(item.model)))
    && isText(value.generation) && /^[0-9a-f]{32}$/u.test(value.generation)
    && optional(value, "completion_id", field => isText(field) && /^[0-9a-f]{64}$/u.test(field))
    && optional(value, "client_surface", field => field === "terminal" || field === "desktop" || field === "unknown")
    && optional(value, "conversation", field => value.row_kind === "session" && !value.terminal_tty && isConversation(field));
}

const label = (v: unknown) => isText(v) && v.length > 0 && v.length <= 128
  && v === v.trim() && v === v.normalize("NFC") && !/\p{Cc}/u.test(v);
const conversationId = (v: unknown) => isText(v) && v.length > 0 && v.length <= 256
  && v === v.trim() && !/\p{Cc}/u.test(v);

function isConversation(field: unknown): boolean {
  if (!isObject(field) || !keysAllowed(field, ["id", "title", "parent_id", "parent_title", "relation"])
    || !conversationId(field.id)) return false;
  if (!optional(field, "title", label) || !optional(field, "parent_title", label)) return false;
  if (!("title" in field) && !("parent_id" in field)) return false;
  if (("parent_id" in field) !== ("relation" in field)
    || ("parent_title" in field && !("parent_id" in field))) return false;
  return !("parent_id" in field) || (conversationId(field.parent_id)
    && field.parent_id !== field.id && typeof field.relation === "string"
    && ["side_session", "fork", "handoff", "branch"].includes(field.relation));
}

function isProject(value: unknown, ids: ReadonlySet<string>, names: ReadonlySet<string>): boolean {
  return isObject(value) && isIdentity(value.project_id) && isIdentity(value.project_name)
    && keysAllowed(value, ["project_id", "project_name", "repo_path", "current_status", "current_color", "last_message", "updated_at", "tasks"])
    && isIdentity(value.current_status) && isColor(value.current_color)
    && ["repo_path", "last_message", "updated_at"].every(key => optional(value, key, isText))
    && Array.isArray(value.tasks) && value.tasks.every(task => isTask(task, value.project_id as string, ids, names));
}

const isEpoch = (v: unknown) => typeof v === "string" && /^[0-9a-f]{32}$/u.test(v);
const isRevision = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isMonitoringReasons = (v: unknown, names: ReadonlySet<string>) => Array.isArray(v) && v.length > 0 && v.length <= 16
  && new Set(v).size === v.length && v.every(item => typeof item === "string" && (item === "capacity" || item === "monitor" || names.has(item)));
const snapshotFields = ["monitoring_incomplete", "monitoring_reasons", "tools", "quotas", "tool_states", "global_color", "daemon_epoch", "revision"];

function validSnapshot(value: JsonObject, projects: unknown): boolean {
  const tools = value.tools;
  if (!isToolDescriptorList(tools)) return false;
  const ids = new Set(tools.map(tool => tool.id));
  const names = new Set(tools.flatMap(tool => [tool.id, ...tool.aliases]));
  return Array.isArray(projects) && projects.every(project => isProject(project, ids, names))
    && optional(value, "quotas", isPlatformQuotaList)
    && optional(value, "tool_states", field => isToolGroupStateList(field, tools))
    && isColor(value.global_color)
    && optional(value, "monitoring_incomplete", field => field === true && value.global_color === "red")
    && optional(value, "monitoring_reasons", field => value.monitoring_incomplete === true && isMonitoringReasons(field, names))
    && optional(value, "daemon_epoch", isEpoch)
    && optional(value, "revision", isRevision);
}

export interface DesktopProjectsResponse extends SnapshotVersion, ProjectsPageBoundary, Omit<DesktopSnapshot, keyof SnapshotVersion | "projects"> {
  ok: true;
  data: Project[];
  quotas: PlatformQuota[];
}

export function decodeDesktopProjectsResponse(payload: unknown): DesktopProjectsResponse | null {
  if (!isObject(payload) || !keysAllowed(payload, ["ok", "data", ...snapshotFields, nextPageField])
    || payload.ok !== true || !validSnapshot(payload, payload.data)
    || !isEpoch(payload.daemon_epoch) || !isRevision(payload.revision)
    || !("quotas" in payload) || !isColor(payload.global_color)
    || !optional(payload, nextPageField, v => typeof v === "number" && isRevision(v) && v > 0)) return null;
  return payload as unknown as DesktopProjectsResponse;
}

/** Decode the existing wire union once; invalid content never reaches state setters. */
export function decodeDaemonWebSocketMessage(data: unknown): WsMessage | null {
  if (typeof data !== "string") return null;
  let value: unknown;
  try { value = JSON.parse(data); } catch { return null; }
  if (!isObject(value)) return null;
  switch (value.type) {
    case "projects_snapshot":
      return keysAllowed(value, ["type", "projects", ...snapshotFields])
        && validSnapshot(value, value.projects)
        && (("revision" in value) === ("daemon_epoch" in value)) ? value as WsMessage : null;
    case "snapshot_stale":
      return keysAllowed(value, ["type", "daemon_epoch", "revision"])
        && isEpoch(value.daemon_epoch) && isRevision(value.revision) ? value as WsMessage : null;
    case "project_status_updated":
      return keysAllowed(value, ["type", "project"]) && isObject(value.project)
        && keysAllowed(value.project, ["project_id", "project_name", "status", "color", "message", "completed"])
        && isIdentity(value.project.project_id) && isIdentity(value.project.project_name)
        && isIdentity(value.project.status) && isColor(value.project.color) && value.project.completed === true
        && optional(value.project, "message", isText) ? value as WsMessage : null;
    case "global_status_updated":
      return keysAllowed(value, ["type", "global_color"]) && isColor(value.global_color) ? value as WsMessage : null;
    case "health_updated":
      return keysAllowed(value, ["type", "status", "state_store"]) && value.state_store === "memory"
        && (value.status === "running" || value.status === "degraded") ? value as WsMessage : null;
    default: return null;
  }
}
