import { acceptsNativeSource, NATIVE_EVENT_SOURCES, RECONCILIATION_WATCHER_SOURCES } from "./adapters/sources.js";
import { type GrokBuildHookTransportPhase } from "./adapters/grok-build.js";
import {
  type ApiResponse,
  CURRENT_ACKNOWLEDGEMENT_CAPACITY_CONFLICT_CODE,
  CURRENT_CONVERSATION_METADATA_CAPACITY_CONFLICT_CODE,
  CURRENT_TASK_CAPACITY_CONFLICT_CODE,
  type PlatformQuota,
  type PostEventPayload,
  type ReconcileProject,
  RUNNING_STATUSES,
  STALE_ACKNOWLEDGEMENT_CONFLICT_CODE,
  STALE_AUTHORITATIVE_TERMINATION_CONFLICT_CODE,
  STALE_GENERATION_CONFLICT_CODE,
  type SignalColor,
  type Task,
  type ToolGroupState,
  isExtensionTool,
  isRunningStatus,
  resolveToolDescriptor,
} from "@coding-lights/shared";
import { randomBytes } from "node:crypto";

export const GENERIC_EVENT_SOURCE = "tool_lifecycle";
export type ProcessEventPayload = Omit<PostEventPayload, "source"> & { source?: string };

export const CURRENT_STATE_LIVENESS_TIMEOUT_MS = 30 * 60 * 1000;
export const DESKTOP_DORMANT_RETENTION_MS = 2 * 60 * 60 * 1000;
export const CURRENT_GROK_BUILD_WORKSPACE_LIVENESS_TIMEOUT_MS = 3 * 60 * 1000;
export const CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS = 3 * 60 * 1000;
export const CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR = "Current conversation metadata capacity reached";
export const CURRENT_TASK_CAPACITY_ERROR = "Current task capacity reached";
export const CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR =
  "Current acknowledgement capacity reached";
export const STALE_WATCHER_RECONCILIATION_ERROR =
  "Stale watcher reconciliation";
export const STALE_ACKNOWLEDGEMENT_ERROR =
  "Stale acknowledgement";
export const STALE_AUTHORITATIVE_TERMINATION_ERROR =
  "Stale authoritative termination";

const EVENT_CONFLICT_CODES: Readonly<Record<string, string>> = {
  [STALE_WATCHER_RECONCILIATION_ERROR]: STALE_GENERATION_CONFLICT_CODE,
  [STALE_ACKNOWLEDGEMENT_ERROR]: STALE_ACKNOWLEDGEMENT_CONFLICT_CODE,
  [STALE_AUTHORITATIVE_TERMINATION_ERROR]: STALE_AUTHORITATIVE_TERMINATION_CONFLICT_CODE,
  [CURRENT_TASK_CAPACITY_ERROR]: CURRENT_TASK_CAPACITY_CONFLICT_CODE,
  [CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR]: CURRENT_ACKNOWLEDGEMENT_CAPACITY_CONFLICT_CODE,
  [CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR]: CURRENT_CONVERSATION_METADATA_CAPACITY_CONFLICT_CODE,
};

export function eventConflictCode(error: string | undefined): string | undefined {
  return error ? EVENT_CONFLICT_CODES[error] : undefined;
}
export const COMPLETION_TRANSITION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const CURRENT_TASK_LIMIT = 256;

export const CLAUDE_UNLINKED_PROJECT_ID = "claude-code-unlinked";
export const GENERATION_PATTERN = /^[0-9a-f]{32}$/u;

const ACKNOWLEDGEMENT_SOURCES = new Set(["ui_user_ack", "codex_desktop_view_ack"]);

export const SUPPORTED_EVENT_STATUSES = new Set([
  "metadata",
  ...RUNNING_STATUSES,
  "adapter_failed",
  "blocked",
  "build_failed",
  "completed",
  "confirmed",
  "connection_failed",
  "done",
  "error",
  "failed",
  "hook_failed",
  "idle",
  "inactive",
  "needs_attention",
  "paused_by_user",
  "presence",
  "permission_required",
  "quota_limited",
  "quota_blocked",
  "rate_limit_blocked",
  "rate_limited",
  "recent",
  "success",
  "test_failed",
  "waiting_approval",
  "waiting_confirm",
  "waiting_input",
]);
const SUPPORTED_EVENT_PLATFORMS = new Set(["macos", "windows"]);
const CURRENT_STATE_WATCHER_LEASES = [
  "antigravity-macos",
  "claude-macos",
  "codex-macos",
  "grok-build-macos",
  "windows",
] as const;
export const GROK_BUILD_WORKSPACE_WATCHER_LEASE_PATTERN =
  /^grok-build-workspace-[0-9a-f]{64}$/u;
export type CurrentStateWatcherLease =
  | typeof CURRENT_STATE_WATCHER_LEASES[number]
  | `grok-build-workspace-${string}`;
const SUPPORTED_CURRENT_STATE_WATCHER_LEASES = new Set<string>(
  CURRENT_STATE_WATCHER_LEASES,
);

export interface CurrentAcknowledgementSnapshot {
  project_id: string;
  task_id: string;
  agent: string;
  source: string;
  completion_id?: string;
  updated_at: string;
  completion_observed_at_ms?: number;
  codex_hook_completion?: true;
  platform?: string;
  generation: string;
}

export interface ProjectsSnapshotResponse extends ApiResponse<ReconcileProject[]> {
  quotas: PlatformQuota[];
  tool_states?: ToolGroupState[];
  acknowledged_completions: CurrentAcknowledgementSnapshot[];
  watcher_leases: CurrentStateWatcherLease[];
  grok_build_hook_transport?: GrokBuildHookTransportPhase;
}

export interface ProjectsSnapshotOptions {
  watcherLease?: CurrentStateWatcherLease;
  renewWatcherLease?: boolean;
}

export interface EventResult {
  state_changed: boolean;
  project_id: string;
  project_name: string;
  project_color: SignalColor;
  project_status: string;
  project_message: string;
  global_color: SignalColor;
  task_completed: boolean;
}

// A missing owner defaults to the incoming project. An explicit null forbids
// falling back to that project when a stale event no longer has a live owner.
export function eventDecision(
  payload: ProcessEventPayload,
  projectName: string,
  message: string,
  {
    status = payload.status, stateChanged = false, taskCompleted = false, ownerProjectId = payload.project_id,
  }: {status?: string; stateChanged?: boolean; taskCompleted?: boolean; ownerProjectId?: string | null} = {},
) {
  return {ok: true as const, projectId: payload.project_id, projectName, ownerProjectId, status, message, stateChanged, taskCompleted};
}

export type EventOutcome = ReturnType<typeof eventDecision> | {ok: false; error: string};

export interface HealthResult {
  status: "running" | "degraded";
  state_store: "memory";
}

const EVENT_AGENT_ALIASES = new Set(["claude", "claude-desktop", "codex", "codex-cli"]);

export function isSupportedEventAgent(value: unknown): value is string {
  return typeof value === "string" && (resolveToolDescriptor(value)?.id === value || EVENT_AGENT_ALIASES.has(value));
}

export function isValidDelegation(event: {agent?: unknown; orchestrator_agent?: unknown; delegation_origin?: unknown}): boolean {
  const parent = event.orchestrator_agent;
  if (parent === undefined) return event.delegation_origin === undefined;
  return event.delegation_origin === "agent_executor" && resolveToolDescriptor(parent)?.id === parent
    && resolveToolDescriptor(event.agent)?.id !== parent;
}

export function isSupportedEventStatus(value: unknown): value is string {
  return typeof value === "string" && SUPPORTED_EVENT_STATUSES.has(value);
}

export function isSupportedEventPlatform(value: unknown): value is "macos" | "windows" {
  return typeof value === "string" && SUPPORTED_EVENT_PLATFORMS.has(value);
}

export function isSupportedEventSource(value: unknown): value is string {
  return typeof value === "string" && (value === GENERIC_EVENT_SOURCE || value === "ui_user_ack" || NATIVE_EVENT_SOURCES.has(value));
}

export function isSupportedEventSourceContext(
  source: unknown,
  agent: unknown,
  platform: unknown,
): boolean {
  if (
    typeof source !== "string"
    || typeof agent !== "string"
    || !isSupportedEventPlatform(platform)
  ) {
    return false;
  }
  if (source === GENERIC_EVENT_SOURCE) return isExtensionTool(agent);
  if (source === "ui_user_ack") return isSupportedEventAgent(agent);
  return acceptsNativeSource(source, agent, platform);
}

export function isAcknowledgementEventSource(value: unknown): value is string {
  return typeof value === "string" && ACKNOWLEDGEMENT_SOURCES.has(value);
}

export function isSupportedCurrentStateWatcherLease(
  value: unknown,
): value is CurrentStateWatcherLease {
  return typeof value === "string"
    && (
      SUPPORTED_CURRENT_STATE_WATCHER_LEASES.has(value)
      || GROK_BUILD_WORKSPACE_WATCHER_LEASE_PATTERN.test(value)
    );
}

export function normalizeEventSource(source?: string): string {
  const normalized = String(source || "unknown").trim().toLowerCase();
  return isSupportedEventSource(normalized) ? normalized : "unknown";
}

export { isFailureStatus, isCompletionStatus, isActionableAttentionStatus } from "@coding-lights/shared";

export function isIdleStatus(status: string): boolean {
  return ["idle", "recent"].includes(status.toLowerCase());
}

export function isNotifiableActiveStatus(status: string): boolean {
  return isRunningStatus(status) || [
    "waiting_approval",
    "waiting_input",
    "needs_attention",
  ].includes(status.toLowerCase());
}

export { isQuotaStatus } from "@coding-lights/shared";

export function defaultPlatform(): "macos" | "windows" {
  return process.platform === "win32" ? "windows" : "macos";
}

export function sanitizeTty(value?: string): string {
  return (value || "").replace(/^\/dev\//, "").replace(/[^A-Za-z0-9_/-]/g, "");
}

export function normalizeCompletionId(value?: string): string | undefined {
  const normalized = (value || "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : undefined;
}

export function normalizeGeneration(value?: string): string | undefined {
  const normalized = value || "";
  return GENERATION_PATTERN.test(normalized) ? normalized : undefined;
}

export function newGeneration(): string {
  return randomBytes(16).toString("hex");
}

export function isWatcherReconciliationInactive(payload: ProcessEventPayload): boolean {
  return payload.status.toLowerCase() === "inactive"
    && RECONCILIATION_WATCHER_SOURCES.has((payload.source || "").toLowerCase());
}

export function parseTimestampMs(timestamp?: string): number {
  if (!timestamp) return 0;
  const normalized = timestamp.includes("T")
    ? timestamp
    : `${timestamp.replace(" ", "T")}Z`;
  const value = Date.parse(normalized);
  return Number.isNaN(value) ? 0 : value;
}

export function taskUpdatedAtMs(task: Task): number {
  return parseTimestampMs(task.updated_at);
}
export type NormalizedEvent = ProcessEventPayload & {source: string; platform: "macos" | "windows"};
