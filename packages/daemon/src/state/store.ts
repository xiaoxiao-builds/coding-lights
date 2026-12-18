import { randomBytes } from "node:crypto";
import {
  projectSignals, resolveToolDescriptor, statusToColor,
  type ConversationPresentation, type PlatformQuota, type Project, type SignalColor, type ToolGroupState,
} from "@coding-lights/shared";
import type { PresenceRecord } from "./presence-table.js";
import { SessionTable, taskKey, type HostIdentity } from "./session-table.js";
import { TurnTable, type Acknowledgement, type BackgroundState, type PendingTurn, type TurnRecord } from "./turn-table.js";
import { DelegationTable } from "./delegation-table.js";
import { PresentationTable } from "./presentation-table.js";

export { taskKey };

export interface ProjectRecord {
  project_id: string;
  project_name: string;
  repo_path?: string;
}

/** Ephemeral join for transition decisions and projections. Never retained in a table. */
export interface TaskView extends HostIdentity, Omit<TurnRecord, "backgroundState"> {
  backgroundState?: TurnRecord["backgroundState"];
  dormantSinceMs?: number;
  orchestratorAgent?: string;
  delegationOrigin?: "agent_executor";
  delegationReleased?: boolean;
}

interface ObservationFacts {
  presenceOnly: boolean;
  presentationHost?: string;
  isExecutor: boolean;
  canParent: boolean;
  visibility: "visible" | "hidden" | "requires_open_tool";
  opensTool: boolean;
  newTurn?: boolean;
  projectName?: string;
  independentPresence?: boolean;
}

export type StateChange =
  | {kind: "observe"; row: TaskView; facts: ObservationFacts}
  | {kind: "retire"; key: string}
  | {kind: "presentation"; key: string; sessionGeneration: string; value?: ConversationPresentation | null; sidebarProjectId?: string | null}
  | {kind: "pending_turn"; key: string; generation: string; turn: PendingTurn}
  | {kind: "acknowledgement"; key: string; value: Acknowledgement | null}
  | {kind: "background"; key: string; value: BackgroundState};

export class DaemonStateStore<Lease extends string = string> {
  readonly presence = new Map<string, PresenceRecord>();
  readonly sessions = new SessionTable();
  readonly turns = new TurnTable();
  readonly delegations = new DelegationTable(this);
  readonly presentations = new PresentationTable();
  readonly projects = new Map<string, ProjectRecord>();
  readonly watcherLeases = new Map<Lease, number>();

  constructor(readonly capacity = 256) {}

  get size(): number {
    let count = this.sessions.size;
    for (const key of this.presence.keys()) if (!this.sessions.has(key)) count++;
    return count;
  }

  get(key: string): TaskView | undefined {
    const session = this.sessions.get(key);
    const turn = this.turns.get(key);
    const host = this.presence.get(key);
    const row = session && turn ? {...session, ...turn}
      : host?.kind === "executor" && turn ? {...host, ...turn}
      : host?.kind === "host" ? {...host, current_color: statusToColor(host.current_status)} : undefined;
    if (!row) return undefined;
    const edge = this.delegations.get(key);
    return {...row, orchestratorAgent: edge?.released ? undefined : edge?.parentAgent,
      delegationOrigin: edge && !edge.released ? "agent_executor" : undefined,
      delegationReleased: edge?.released};
  }

  *[Symbol.iterator](): IterableIterator<[string, TaskView]> {
    for (const key of this.sessions.keys()) yield [key, this.get(key)!];
    for (const key of this.presence.keys()) {
      if (!this.sessions.has(key)) yield [key, this.get(key)!];
    }
  }

  *values(): IterableIterator<TaskView> {
    for (const [, row] of this) yield row;
  }

  /** Apply a normalized change synchronously. Capacity and ownership checks precede publication. */
  commit(change: StateChange): boolean {
    switch (change.kind) {
      case "observe": return this.observe(change.row, change.facts);
      case "retire": return this.retire(change.key);
      case "pending_turn": return this.turns.rememberPending(change.key, change.generation, change.turn);
      case "acknowledgement": {
        if (!change.value) return this.turns.acknowledgements.delete(change.key);
        if (!this.turns.acceptsAcknowledgement(change.key)) return false;
        this.turns.acknowledgements.set(change.key, change.value);
        return true;
      }
      case "background": return this.turns.setBackground(change.key, change.value);
      case "presentation": {
        const session = this.sessions.get(change.key);
        if (session?.sessionGeneration !== change.sessionGeneration) return false;
        if (change.value !== undefined && !this.presentations.attach(change.key, session, change.value)) return false;
        if (change.sidebarProjectId !== undefined) {
          session.sidebarProjectId = change.sidebarProjectId ?? undefined;
        }
        return true;
      }
    }
  }

  private observe(row: TaskView, facts: ObservationFacts): boolean {
    const key = taskKey(row.project_id, row.task_id, row.agent);
    const {presenceOnly, presentationHost, isExecutor, canParent, visibility, opensTool} = facts;
    const prior = this.get(key);
    const previous = this.sessions.get(key);
    if (!previous && !this.presence.has(key) && this.size >= this.capacity) return false;
    const {task_id, project_id, agent, platform, cwd, terminal_tty, clientSurface, desktopHostId, sidebarProjectId,
      linkedProcessTaskId, observedAtMs, dormantSinceMs, ownerSource, current_status, current_color,
      last_message, generation, changedAtMs, completionId, replyStamp, backgroundState, turnOrder, executionOrder} = row;
    const host = {task_id, project_id, agent, platform, cwd, terminal_tty, clientSurface, desktopHostId, sidebarProjectId,
      linkedProcessTaskId, observedAtMs, visibility, opensTool: !isExecutor && opensTool};
    const sameSession = previous && previous.project_id === project_id && previous.platform === platform
      && previous.presentationHost === presentationHost;
    const previousHost = this.presence.get(key);
    if (facts.independentPresence && presenceOnly && previousHost?.kind === "executor" && this.turns.has(key)
      && prior?.project_id === project_id && prior.platform === platform) {
      this.presence.set(key, {...previousHost, observedAtMs});
      return true;
    }
    const retainHost = facts.independentPresence && previousHost?.project_id === project_id && previousHost.platform === platform
      && previousHost.isExecutor === isExecutor;
    const retainSession = facts.independentPresence && presenceOnly && previous?.project_id === project_id && previous.platform === platform;
    if (!retainSession) {
      if (!sameSession || presenceOnly || isExecutor) this.presentations.delete(key);
      this.sessions.delete(key);
    }
    if (!retainHost) this.presence.delete(key);
    if (presenceOnly) {
      if (!retainSession) this.turns.delete(key);
      this.presence.set(key, {...host, kind: "host", ownerSource, current_status, last_message, generation, changedAtMs,
        dormantSinceMs, isExecutor});
    } else {
      if (isExecutor) {
        this.presence.set(key, {...host, kind: "executor", isExecutor, dormantSinceMs});
      } else {
        this.sessions.set(key, {...host, sessionGeneration: sameSession ? previous.sessionGeneration : randomBytes(16).toString("hex"),
          presentationHost, dormantSinceMs, canParent});
      }
      this.turns.set(key, {ownerSource, current_status, current_color, last_message, generation, changedAtMs,
        completionId, replyStamp, backgroundState: backgroundState ?? "clean_empty", turnOrder, executionOrder});
    }
    if (row.orchestratorAgent && !this.delegations.has(key)) {
      this.delegations.set(key, {childKey: key, childAgent: resolveToolDescriptor(agent)?.id ?? agent,
        parentAgent: row.orchestratorAgent});
    }
    if (facts.projectName !== undefined || !this.projects.has(project_id)) {
      this.updateProject(project_id, facts.projectName ?? project_id, cwd ?? "");
    }
    if (prior && prior.project_id !== project_id) this.pruneProject(prior.project_id);
    if (!retainSession) this.delegations.refresh(key, prior, row, facts.newTurn);
    return true;
  }

  private retire(key: string): boolean {
    const previous = this.get(key);
    if (!previous) return false;
    this.sessions.delete(key);
    this.presence.delete(key);
    this.turns.delete(key);
    this.presentations.delete(key);
    this.delegations.delete(key);
    this.pruneProject(previous.project_id);
    this.delegations.refresh(key, previous);
    return true;
  }

  private pruneProject(projectId: string): void {
    for (const table of [this.sessions, this.presence]) {
      for (const host of table.values()) if (host.project_id === projectId) return;
    }
    this.projects.delete(projectId);
  }

  private updateProject(projectId: string, projectName: string, cwd: string): boolean {
    const existing = this.projects.get(projectId);
    const repoPath = cwd || existing?.repo_path || "";
    if (
      existing
      && existing.project_name === projectName
      && (existing.repo_path || "") === repoPath
    ) {
      return false;
    }
    this.projects.set(projectId, {
      project_id: projectId,
      project_name: projectName,
      repo_path: repoPath || undefined,
    });
    return true;
  }

  private openTools() {
    const open = new Set<string>();
    for (const table of [this.sessions, this.presence]) {
      for (const host of table.values()) if (host.opensTool) open.add(host.agent);
    }
    return open;
  }

  private isVisible(key: string, row: TaskView, open?: ReadonlySet<string>) {
    return !this.delegations.active(key) && row.visibility !== "hidden"
      && (row.visibility !== "requires_open_tool" || (open ?? this.openTools()).has(row.agent));
  }

  visibleRow(projectId: string, taskId: string, agent: string): TaskView | undefined {
    const key = taskKey(projectId, taskId, agent);
    const row = this.get(key);
    return row?.project_id === projectId && this.isVisible(key, row) ? row : undefined;
  }

  *projectRows(watcher = false, projectId?: string): IterableIterator<TaskView> {
    const open = watcher ? undefined : this.openTools();
    for (const [key, row] of this) {
      if (projectId !== undefined && row.project_id !== projectId) continue;
      if (watcher || this.isVisible(key, row, open)) yield row;
    }
  }
}

export function globalColorForProjects(
  projects: Project[],
  quotas: PlatformQuota[] = [],
  toolStates: readonly ToolGroupState[] = [],
): SignalColor {
  return projectSignals(projects, quotas, toolStates).globalColor;
}
