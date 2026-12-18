import { createHookTransport } from "./adapters/grok-build.js";
import { createHostAdapters } from "./adapters/observation.js";
import { createEventIngress } from "./event-ingress.js";
import { createEventPolicy } from "./event-policy.js";
import { createProjections } from "./projections.js";
import { createRuntimeState } from "./runtime-state.js";
import { createTransitions } from "./transitions.js";
import { createWebsocketHub } from "./websocket.js";

export type DaemonRuntime = ReturnType<typeof createDaemonRuntime>;

export function createDaemonRuntime() {
  const stores = createRuntimeState();
  const transitions = createTransitions(stores.state);
  const policy = createEventPolicy(stores);
  const adapters = createHostAdapters({
    state: stores.state,
    currentTaskForEvent: transitions.currentTaskForEvent,
    currentWatcherLeaseIsHealthy: transitions.currentWatcherLeaseIsHealthy,
    acknowledgementForTask: policy.acknowledgementForTask,
  });
  const transport = createHookTransport();
  const projections = createProjections(stores, transitions, adapters, transport);
  const processEvent = createEventIngress(stores, transitions, policy, adapters, projections);
  const websocket = createWebsocketHub();
  const cleanup = new Set<() => void>();
  let closed = false;

  return {
    ...stores, ...projections, processEvent, transport, websocket, planner: adapters.planner,
    onClose(stop: () => void) {
      if (closed) stop();
      else cleanup.add(stop);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const stop of cleanup) stop();
      cleanup.clear();
      stores.state.delegations.models.clear();
      adapters.close();
      websocket.close();
    },
  };
}
