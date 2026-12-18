// Public daemon service boundary for HTTP, WebSocket and local observers.
export {
  CURRENT_GROK_BUILD_WORKSPACE_LIVENESS_TIMEOUT_MS,
  CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS,
  CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR,
  CURRENT_TASK_CAPACITY_ERROR,
  CURRENT_ACKNOWLEDGEMENT_CAPACITY_ERROR,
  STALE_WATCHER_RECONCILIATION_ERROR,
  STALE_ACKNOWLEDGEMENT_ERROR,
  STALE_AUTHORITATIVE_TERMINATION_ERROR,
  eventConflictCode,
  type CurrentStateWatcherLease,
  type CurrentAcknowledgementSnapshot,
  type ProjectsSnapshotResponse,
  type ProjectsSnapshotOptions,
  type EventResult,
  type HealthResult,
  isSupportedEventAgent,
  isSupportedEventStatus,
  isSupportedEventPlatform,
  isSupportedEventSource,
  isSupportedEventSourceContext,
  isAcknowledgementEventSource,
  isSupportedCurrentStateWatcherLease,
} from "./event-contract.js";
export type { GrokBuildHookTransportPhase } from "./adapters/grok-build.js";
export type { UiSnapshot } from "./projections.js";
export { globalColorForProjects } from "./state/store.js";
export { createDaemonRuntime, type DaemonRuntime } from "./runtime.js";
