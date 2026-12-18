import {
  ANTIGRAVITY_HOOK_SOURCE_SET, ANTIGRAVITY_STOP, ANTIGRAVITY_WATCHER, CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES,
  CLAUDE_HOOK_SOURCES,
  CONVERSATION_METADATA_SOURCES, GROK_BUILD_HOOK_SOURCES, RECONCILIATION_WATCHER_SOURCES,
} from "./sources.js";
import { GENERIC_EVENT_SOURCE, isValidDelegation, defaultPlatform, GENERATION_PATTERN,
  isAcknowledgementEventSource, isSupportedEventAgent, isSupportedEventPlatform, isSupportedEventSource,
  isSupportedEventSourceContext, isSupportedEventStatus, type ProcessEventPayload } from "../event-contract.js";
import { CODEX_HOOK_SOURCES, ANTIGRAVITY_DESKTOP_UNREAD_SOURCE, isGenericLifecycleStatus } from "@coding-lights/shared";
import { isConversationMetadataEnvelope } from "./presentation.js";
import { isCodexHookEnvelope } from "./codex.js";
import { isAntigravityEventEnvelope } from "./antigravity.js";
import { claudeIdentityError } from "./claude.js";

const REQUIRED_EVENT_TEXT_LIMITS = {
  project_id: 256,
  task_id: 256,
  agent: 64,
  status: 64,
  source: 128,
} as const;
const OPTIONAL_EVENT_TEXT_LIMITS = {
  project_name: 512,
  message: 512,
  cwd: 4096,
  terminal_tty: 256,
  client_surface: 16,
  claude_desktop_session_id: 42,
  linked_process_task_id: 256,
  claude_session_start_source: 16,
  autonomous_id: 64,
  timestamp: 128,
  completion_id: 64,
  codex_turn_id: 64,
  codex_process_instance: 32,
  expected_generation: 32,
  orchestrator_agent: 32,
  delegation_origin: 32,
} as const;

const COMMON_EVENT_FIELDS = new Set([
  ...Object.keys(REQUIRED_EVENT_TEXT_LIMITS),
  "project_name", "message", "cwd", "terminal_tty", "platform", "timestamp",
]);
const EVENT_FIELDS = new Set([
  ...COMMON_EVENT_FIELDS, ...Object.keys(OPTIONAL_EVENT_TEXT_LIMITS), "autonomous_count", "autonomous_active", "conversation",
  "antigravity_execution_num", "antigravity_continuation_active", "antigravity_user_initiated", "antigravity_project_id",
]);
const COMPLETION_ID_SOURCES = new Set([
  "ui_user_ack", "codex_desktop_view_ack", "codex_desktop_unread",
  ANTIGRAVITY_DESKTOP_UNREAD_SOURCE,
  "codex-desktop-adapter", "codex-cli-adapter",
]);

const DELEGATION_SOURCES = new Set([
  ...CLAUDE_HOOK_SOURCES, ...CODEX_HOOK_SOURCES, ...ANTIGRAVITY_HOOK_SOURCE_SET, ...GROK_BUILD_HOOK_SOURCES,
  "claude_code_watcher", "codex-cli-adapter", "grok_build_macos_watcher",
]);

function sourceAllowsEventField(field: string, source: string, event: Record<string, unknown>): boolean {
  const { status } = event;
  if (COMMON_EVENT_FIELDS.has(field)) return true;
  switch (field) {
    case "orchestrator_agent":
    case "delegation_origin":
      return source === GENERIC_EVENT_SOURCE || DELEGATION_SOURCES.has(source);
    case "codex_turn_id":
    case "codex_process_instance":
      return CODEX_HOOK_SOURCES.includes(source);
    case "client_surface":
      return source === GENERIC_EVENT_SOURCE || CLAUDE_HOOK_SOURCES.has(source) || CODEX_HOOK_SOURCES.includes(source)
        || (GROK_BUILD_HOOK_SOURCES.has(source) && event.client_surface === "unknown" && !event.terminal_tty
          && event.delegation_origin === "agent_executor" && event.orchestrator_agent !== undefined)
        || source === "grok_build_macos_watcher" || source === ANTIGRAVITY_WATCHER
        || source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE
        || ANTIGRAVITY_HOOK_SOURCE_SET.has(source);
    case "antigravity_execution_num":
    case "antigravity_continuation_active":
      return source === ANTIGRAVITY_STOP;
    case "antigravity_user_initiated":
      return ANTIGRAVITY_HOOK_SOURCE_SET.has(source);
    case "antigravity_project_id":
      return (source === ANTIGRAVITY_WATCHER
        && ["idle", "running", "waiting_approval", "waiting_input"].includes(String(status)))
        || (source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE && status === "waiting_confirm");
    case "linked_process_task_id":
    case "claude_desktop_session_id":
      return CLAUDE_HOOK_SOURCES.has(source);
    case "claude_session_start_source":
      return source === "claude_code_session_start_hook";
    case "autonomous_id":
      return CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES.has(source);
    case "autonomous_count":
      return source === "claude_code_stop_hook" && status === "completed";
    case "autonomous_active":
      return source === "claude_code_stop_hook" && status === "waiting_confirm";
    case "completion_id":
      return source === GENERIC_EVENT_SOURCE || COMPLETION_ID_SOURCES.has(source);
    case "expected_generation":
      return (source === GENERIC_EVENT_SOURCE && status === "inactive") || isAcknowledgementEventSource(source)
        || (["codex-desktop-adapter", "codex_desktop_unread"].includes(source) && status !== "inactive")
        || (source === ANTIGRAVITY_WATCHER
          && ["idle", "running", "waiting_approval", "waiting_input"].includes(String(status)))
        || (source === ANTIGRAVITY_DESKTOP_UNREAD_SOURCE && status === "waiting_confirm")
        || (source === "grok_build_macos_watcher" && status === "rate_limit_blocked")
        || (RECONCILIATION_WATCHER_SOURCES.has(source) && status === "inactive");
    default:
      return false;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function eventPayloadError(value: unknown): string | undefined {
  if (!isRecord(value)) return "Invalid event payload";
  // Unknown fields never reach semantic state; source-specific checks follow
  // the existing source/context validation to retain its bounded diagnostics.
  if (Object.keys(value).some((field) => !EVENT_FIELDS.has(field))) return "Invalid event field";
  if (
    value.client_surface !== undefined
    && (
      typeof value.client_surface !== "string"
      || !["terminal", "desktop", "unknown"].includes(value.client_surface)
    )
  ) return "Invalid client surface";
  if (
    typeof value.project_id !== "string" || value.project_id.length === 0
    || typeof value.task_id !== "string" || value.task_id.length === 0
    || typeof value.agent !== "string" || value.agent.length === 0
    || typeof value.status !== "string" || value.status.length === 0
    || typeof value.source !== "string" || value.source.length === 0
  ) {
    return "Missing required fields: project_id, agent, task_id, status, source";
  }
  if (Object.entries(REQUIRED_EVENT_TEXT_LIMITS).some(
    ([field, limit]) => (value[field] as string).length > limit,
  )) {
    return "Event identity field is too long";
  }
  if (!isSupportedEventAgent(value.agent)) return "Unsupported event agent";
  if (value.source === GENERIC_EVENT_SOURCE && !isGenericLifecycleStatus(value.status)) return "Invalid generic lifecycle status";
  if (!isSupportedEventStatus(value.status)) return "Unsupported event status";
  if (!isSupportedEventSource(value.source)) return "Unsupported event source";
  if (
    value.status === "rate_limit_blocked"
    && !(
      (value.source === "claude_code_stop_failure_hook" && value.agent === "claude-code")
      || (value.source === "grok_build_macos_watcher" && value.agent === "grok-build")
    )
  ) return "Invalid rate limit source";
  const metadata = CONVERSATION_METADATA_SOURCES.has(value.source);
  if (metadata !== (value.status === "metadata") || (metadata && !isConversationMetadataEnvelope(value))) {
    return "Invalid conversation metadata";
  }
  if (value.source === "codex_desktop_view_ack" && value.agent !== "codex-desktop") {
    return "Invalid acknowledgement source agent";
  }
  if (value.status === "confirmed" && !isAcknowledgementEventSource(value.source)) {
    return "Invalid acknowledgement source";
  }
  if (isAcknowledgementEventSource(value.source) && value.status !== "confirmed") {
    return "Invalid user acknowledgement status";
  }
  if (value.platform !== undefined && !isSupportedEventPlatform(value.platform)) {
    return "Unsupported event platform";
  }
  const effectivePlatform = value.platform ?? defaultPlatform();
  if (!isSupportedEventSourceContext(value.source, value.agent, effectivePlatform)) {
    return "Invalid event source context";
  }
  // Metadata already passed its own closed envelope above.
  if (!metadata && Object.keys(value).some((field) => (
    !sourceAllowsEventField(field, value.source as string, value)
  ))) return "Invalid event field";
  for (const [field, limit] of Object.entries(OPTIONAL_EVENT_TEXT_LIMITS)) {
    const candidate = value[field];
    if (candidate !== undefined && typeof candidate !== "string") {
      return "Invalid event text field";
    }
    if (typeof candidate === "string" && candidate.length > limit) {
      return "Event text field is too long";
    }
  }
  if (value.completion_id !== undefined && !/^[0-9a-f]{64}$/u.test(value.completion_id as string)) {
    return "Invalid completion identity";
  }
  if (value.expected_generation !== undefined && !GENERATION_PATTERN.test(value.expected_generation as string)) {
    return "Invalid expected generation";
  }
  if (value.autonomous_id !== undefined && !/^[0-9a-f]{64}$/u.test(value.autonomous_id as string)) {
    return "Invalid autonomous identity";
  }
  const count = value.autonomous_count;
  if (count !== undefined && (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 256)) {
    return "Invalid autonomous count";
  }
  if (value.autonomous_active !== undefined && value.autonomous_active !== true) {
    return "Invalid Claude autonomous activity";
  }
  // Field permissions already bind a count to a completed stop. A pending
  // stop must independently establish that background work is still active.
  if (CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES.has(value.source) !== (value.autonomous_id !== undefined)
    || (value.source === "claude_code_stop_hook" && value.status === "waiting_confirm" && value.autonomous_active !== true)) {
    return "Invalid Claude autonomous lifecycle metadata";
  }
  return hostEnvelopeError(value as unknown as ProcessEventPayload, value.source);
}

// Both raw HTTP requests and in-process observations must respect host ownership.
export function hostEnvelopeError(payload: ProcessEventPayload, source: string) {
  const error = claudeIdentityError(payload, source);
  if (error) return error;
  if (!isCodexHookEnvelope(payload, source)) return "Invalid Codex hook";
  if (!isAntigravityEventEnvelope(payload, source)) return "Invalid Antigravity event";
  if (!isValidDelegation(payload)) return "Invalid delegation metadata";
}
