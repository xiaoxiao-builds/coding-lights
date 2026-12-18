import type { SignalColor } from "@coding-lights/shared";

export interface PendingTurn {
  turnId: string;
  timestamp: string;
  source: string;
  status: string;
}

export interface TurnOrder {
  timestamp: string;
  turnId?: string;
  resumedAt?: string;
  retiredTurns: readonly string[];
  pendingTurns: readonly PendingTurn[];
  processInstance?: string;
}

export interface ExecutionOrder {
  timestamp: string;
  executionNum?: number;
  unfinishedStop: boolean;
}

export type BackgroundState = "clean_empty" | "active" | "incomplete_evidence";

export interface TurnRecord {
  ownerSource: string;
  current_status: string;
  current_color: SignalColor;
  last_message?: string;
  completionId?: string;
  replyStamp?: string;
  backgroundState: BackgroundState;
  turnOrder?: TurnOrder;
  executionOrder?: ExecutionOrder;
  generation: string;
  changedAtMs: number;
}

export interface Acknowledgement {
  projectId: string;
  taskId: string;
  agent: string;
  ownerSource: string;
  changedAtMs: number;
  acknowledgedCompletionId?: string;
  replyStamp?: string;
  completionObservedAtMs?: number;
  hookCompletion?: true;
  platform?: string;
  generation: string;
}

export interface BackgroundActivity {
  sessionTaskId: string;
  activityId: string;
  agent: string;
  platform: string;
  kind: "subagent" | "teammate";
  active: boolean;
}

export class TurnTable extends Map<string, TurnRecord> {
  readonly acknowledgements = new Map<string, Acknowledgement>();
  readonly activities = new Map<string, BackgroundActivity>();
  readonly incompleteSessions = new Set<string>();
  evidenceCapacityReached = false;

  acceptsAcknowledgement(key: string): boolean {
    return this.acknowledgements.has(key) || this.acknowledgements.size < 256;
  }

  rememberPending(key: string, generation: string, candidate: PendingTurn): boolean {
    const turn = this.get(key);
    const order = turn?.turnOrder;
    if (!turn || turn.generation !== generation || !order) return false;
    const previous = order.pendingTurns.find(item => item.turnId === candidate.turnId);
    if (previous && previous.timestamp >= candidate.timestamp) return true;
    if (!previous && order.pendingTurns.length >= 16) return false;
    const pendingTurns = [...order.pendingTurns.filter(item => item !== previous), candidate];
    this.set(key, {...turn, turnOrder: {...order, pendingTurns}});
    return true;
  }

  setBackground(key: string, backgroundState: BackgroundState): boolean {
    const turn = this.get(key);
    if (!turn) return false;
    if (turn.backgroundState !== backgroundState) this.set(key, {...turn, backgroundState});
    return true;
  }
}
