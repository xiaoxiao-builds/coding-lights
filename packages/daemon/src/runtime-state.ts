import type { CurrentStateWatcherLease } from "./event-contract.js";
import { DaemonStateStore } from "./state/store.js";
import { MissedTasks, MonitorHealth } from "./state-diagnostics.js";
import { PlatformQuotaStore } from "./platform-quota.js";
import { ToolGroupLifecycleStore } from "./tool-group-lifecycle.js";

export function createRuntimeState() {
  const toolGroupLifecycle = new ToolGroupLifecycleStore();
  const platformQuotas = new PlatformQuotaStore(undefined, undefined,
    platform => toolGroupLifecycle.clearPlatformQuotaTracking(platform));
  return {
    state: new DaemonStateStore<CurrentStateWatcherLease>(),
    missedTasks: new MissedTasks(),
    monitorHealth: new MonitorHealth(),
    toolGroupLifecycle,
    platformQuotas,
  };
}

export type RuntimeState = ReturnType<typeof createRuntimeState>;
