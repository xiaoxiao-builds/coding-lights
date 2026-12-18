import type { HostIdentity } from "./session-table.js";

interface ObservedHost extends HostIdentity {
  isExecutor: boolean;
  dormantSinceMs?: number;
}

/** A host-only observation has a watcher identity even before a user starts a session. */
export type PresenceRecord = ObservedHost & (
  | {kind: "host"; ownerSource: string; current_status: string; last_message?: string; generation: string; changedAtMs: number}
  | {kind: "executor"}
);
