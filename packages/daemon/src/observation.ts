import type { EventOutcome, NormalizedEvent, ProcessEventPayload } from "./event-contract.js";
import type { TaskView, StateChange } from "./state/store.js";

import type { ProcessFence, RetiredOwner } from "./state/session-table.js";
import type { BackgroundActivity } from "./state/turn-table.js";
import type { RuntimeState } from "./runtime-state.js";
import type { createTransitions } from "./transitions.js";
import type { createEventPolicy } from "./event-policy.js";

// Read capabilities available while interpreting an event. No table writers.
type Store = RuntimeState["state"];
export type ObservedState = Pick<Store, "get" | "values"> & {
  projects: Pick<Store["projects"], "get">;
  presence: Pick<Store["presence"], "get">;
  presentations: Pick<Store["presentations"], "get">;
  delegations: Pick<Store["delegations"], "active" | "uniqueParent" | "badges">;
  turns: Pick<Store["turns"], "get" | "has"> & {
    readonly activities: ReadonlyMap<string, Readonly<BackgroundActivity>>;
    readonly incompleteSessions: ReadonlySet<string>;
    readonly evidenceCapacityReached: boolean;
  };
  sessions: Pick<Store["sessions"], "get" | "rejectsOwner" | "switchLimitReached" | "acceptsProcessKey"> & {
    readonly processFences: ReadonlyMap<string, Readonly<ProcessFence>>;
    readonly retiredOwners: ReadonlyMap<string, readonly RetiredOwner[]>;
  };
};

export interface ObservationContext {
  state: ObservedState;
  currentTaskForEvent: ReturnType<typeof createTransitions>["currentTaskForEvent"];
  currentWatcherLeaseIsHealthy: ReturnType<typeof createTransitions>["currentWatcherLeaseIsHealthy"];
  acknowledgementForTask: ReturnType<typeof createEventPolicy>["acknowledgementForTask"];
}

export type SessionIdentity = Pick<NormalizedEvent, "project_id" | "task_id" | "agent"> & {platform: string};
export function backgroundSessionKey(sessionTaskId: string, agent: string, platform: string) {
  return JSON.stringify([sessionTaskId, agent, platform]);
}

// A handled event can carry independent evidence without starting a new turn.
// Failed validation discards all collected facts.
export type SessionFact =
  | Extract<StateChange, {kind: "background"}>
  | {kind: "activity"; session: SessionIdentity; activity: BackgroundActivity; ended: boolean; message: string}
  | {kind: "activity_reset"; session: SessionIdentity; closed: boolean}
  | {kind: "evidence_limit"; session: SessionIdentity; message: string; process?: string}
  | {kind: "recovery" | "superseded"; task: TaskView}
  | {kind: "process_ended"; process: string; agent: string}
  | {kind: "session_ended"; process: string; sessionId: string}
  | {kind: "process_unlinked"; process: string}
  | {kind: "process_seen"; process: string; binding: ProcessFence; task?: TaskView; displayedProcess?: string}
  | {kind: "process_linked"; process: string; binding: ProcessFence; session?: TaskView; presence?: TaskView; message?: string};

// The core alone commits a turn. An adapter may reject an observation, report a
// handled event, or supply a verified identity and only the evidence it has.
// Capacity-sensitive observations never accompany a turn write.
export type HandledObservation = EventOutcome & {evidence?: Extract<StateChange, {kind: "pending_turn" | "presentation"}>};
export type ObservationResult = HandledObservation | TurnObservation;
export interface TurnObservation {
  normalizedPayload: NormalizedEvent;
  previousTask?: TaskView;
  projectName: string;
  completionId?: string;
  replyStamp?: string;
  terminalTty: string;
  desktopHostId?: string;
  sidebarProjectId?: string;
  displayedLinkedProcessTaskId?: string;
  turnOrder?: TaskView["turnOrder"];
  executionOrder?: TaskView["executionOrder"];
  changedAtMs?: number;
  message?: string;
  replay?: ProcessEventPayload;
  presenceOnly?: boolean;
  knownPresence?: boolean;
  desktopSession?: boolean;
  desktopDormancyEvent?: boolean;
  preservePendingConfirmation?: boolean;
  preserveAttention?: boolean;
  preserveAutonomousRunning?: boolean;
  preserveSource?: boolean;
  canInferCompletion?: boolean;
  incomplete?: boolean;
  keepViewed?: boolean;
  dormantAfterView?: boolean;
  retainIdle?: boolean;
  passiveActivity?: boolean;
  repeatedCompletion?: boolean;
  onSuppressed?(key: string): void;
  onStored?(key: string, facts: SessionFact[]): void;
  onAccepted?(facts: SessionFact[]): void;
  settle?(task: TaskView, notify: (projectId: string) => void): boolean;
};
