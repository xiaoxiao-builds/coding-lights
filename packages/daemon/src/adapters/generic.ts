import { isGenericLifecycleStatus, isExtensionTool, resolveToolDescriptor } from "@coding-lights/shared";
import {
  GENERIC_EVENT_SOURCE, STALE_WATCHER_RECONCILIATION_ERROR, defaultPlatform, normalizeCompletionId,
  isValidDelegation, type ProcessEventPayload,
} from "../event-contract.js";
import { taskKey } from "../state/store.js";
import type { ObservedState, ObservationResult } from "../observation.js";

const fields = new Set(["project_id", "project_name", "agent", "task_id", "status", "source", "platform",
  "client_surface", "terminal_tty", "cwd", "message", "timestamp", "completion_id", "expected_generation",
  "orchestrator_agent", "delegation_origin"]);
/** Extensions supply normalized observations to the same commit and projection used by native adapters. */
export function observeConnector(state: ObservedState, payload: ProcessEventPayload): ObservationResult {
  if (!isExtensionTool(payload.agent) || resolveToolDescriptor(payload.agent)?.id !== payload.agent
    || Object.keys(payload).some(field => !fields.has(field))) return {ok: false, error: "Invalid generic event"};
  const ack = payload.source === "ui_user_ack";
  if (ack ? payload.status !== "confirmed" : payload.source !== GENERIC_EVENT_SOURCE || !isGenericLifecycleStatus(payload.status)) {
    return {ok: false, error: "Invalid generic lifecycle status"};
  }
  const platform = payload.platform ?? defaultPlatform();
  const parent = payload.orchestrator_agent;
  if (!isValidDelegation(payload)) return {ok: false, error: "Invalid delegation metadata"};
  const key = taskKey(payload.project_id, payload.task_id, payload.agent);
  const previous = state.get(key);
  const matchingOwner = previous?.project_id === payload.project_id && previous.platform === platform;
  const completionId = normalizeCompletionId(payload.completion_id);
  if (payload.completion_id !== undefined && !completionId) return {ok: false, error: "Invalid completion identity"};
  if (!ack && payload.expected_generation !== undefined
    && (payload.status !== "inactive" || !matchingOwner || previous.generation !== payload.expected_generation)) {
    return {ok: false, error: STALE_WATCHER_RECONCILIATION_ERROR};
  }
  if (payload.status === "inactive" && previous && !matchingOwner) return {ok: false, error: STALE_WATCHER_RECONCILIATION_ERROR};
  const hostOnly = payload.status === "presence" && state.turns.has(key);
  const knownHost = state.presence.get(key);
  if (hostOnly && (!matchingOwner || Boolean(parent) !== Boolean(previous?.delegationOrigin || previous?.delegationReleased))) {
    return {ok: false, error: STALE_WATCHER_RECONCILIATION_ERROR};
  }
  // A connector must bind the device and surface together on this turn.
  // Never turn a malformed name into the identity of a real terminal.
  const terminalTty = payload.client_surface === "terminal"
    ? /^(?:\/dev\/)?(tty[A-Za-z0-9]+)$/u.exec(payload.terminal_tty ?? "")?.[1] ?? "" : "";
  return {
    normalizedPayload: { ...payload, platform, terminal_tty: terminalTty || undefined, source: ack ? "ui_user_ack" : GENERIC_EVENT_SOURCE },
    previousTask: previous, completionId, terminalTty,
    projectName: payload.project_name ?? state.projects.get(payload.project_id)?.project_name ?? payload.project_id,
    keepViewed: true, presenceOnly: hostOnly, knownPresence: Boolean(knownHost),
  };
}
