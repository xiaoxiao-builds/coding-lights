import { isRunningStatus, resolveToolDescriptor } from "@coding-lights/shared";
import { taskKey } from "./session-table.js";
import type { DaemonStateStore, TaskView } from "./store.js";
import { DelegatedModels } from "./delegated-models.js";

export interface DelegationRecord {
  childKey: string;
  childAgent: string;
  parentAgent: string;
  parentKey?: string;
  parentGeneration?: string;
  released?: boolean;
  ambiguous?: boolean;
}

export function canDelegateStatus(status: string): boolean {
  return isRunningStatus(status) || ["idle", "recent", "presence"].includes(status.toLowerCase());
}

export class DelegationTable extends Map<string, DelegationRecord> {
  readonly models: DelegatedModels;
  constructor(private readonly store: DaemonStateStore) {
    super();
    this.models = new DelegatedModels(store);
  }

  override clear() {
    this.models.clear();
    super.clear();
  }

  active(childKey: string): DelegationRecord | undefined {
    const edge = this.get(childKey);
    return edge?.parentKey && !edge.ambiguous ? edge : undefined;
  }

  badges(parent: TaskView) {
    if (!isRunningStatus(parent.current_status)) return undefined;
    const key = taskKey(parent.project_id, parent.task_id, parent.agent);
    const agents = new Set<string>();
    for (const edge of this.values()) {
      if (!edge.ambiguous && edge.parentKey === key && edge.parentGeneration === parent.generation) agents.add(edge.childAgent);
    }
    const models = this.models.forParent(parent, agents);
    return agents.size ? {delegated_agents: [...agents].sort(),
      ...(models.length ? {delegated_models: models} : {})} : undefined;
  }

  uniqueParent(agent: string, projectId: string): TaskView | undefined {
    let parent: TaskView | undefined;
    for (const row of this.store.sessions.values()) {
      if (row.project_id !== projectId || !row.canParent || resolveToolDescriptor(row.agent)?.id !== agent) continue;
      const key = taskKey(row.project_id, row.task_id, row.agent);
      if (!isRunningStatus(this.store.turns.get(key)!.current_status)) continue;
      if (parent) return undefined;
      parent = this.store.get(key);
    }
    return parent;
  }

  /** A released child cannot migrate to a different parent or user turn. */
  refresh(key: string, previous: TaskView | undefined, row?: TaskView, newTurn = false): void {
    if (!row || newTurn || previous?.project_id !== row.project_id || !isRunningStatus(row.current_status)) {
      this.models.release(key);
    }
    for (const edge of this.values()) {
      if (edge.released) continue;
      const worker = this.store.get(edge.childKey);
      if (!worker) continue;
      if (edge.parentKey === key && (!row || newTurn || previous?.project_id !== row.project_id || !isRunningStatus(row.current_status))
        || edge.childKey === key && edge.parentKey && (!canDelegateStatus(worker.current_status)
          || previous?.project_id !== worker.project_id || previous.platform !== worker.platform)) {
        edge.released = true;
        edge.parentKey = undefined;
        edge.parentGeneration = undefined;
        continue;
      }
      if (!canDelegateStatus(worker.current_status) || (edge.childKey !== key
        && worker.project_id !== row?.project_id && worker.project_id !== previous?.project_id)) continue;
      const parent = this.uniqueParent(edge.parentAgent, worker.project_id);
      if (!parent) {
        // Preserve a known owner's identity while a second candidate makes its badge ambiguous.
        edge.ambiguous = true;
        continue;
      }
      const parentKey = taskKey(parent.project_id, parent.task_id, parent.agent);
      if (edge.parentKey && edge.parentKey !== parentKey) {
        edge.released = true;
        edge.parentKey = undefined;
        edge.parentGeneration = undefined;
        continue;
      }
      edge.ambiguous = false;
      edge.parentKey = parentKey;
      edge.parentGeneration = parent.generation;
    }
  }

  signature(): string {
    const badges = new Map<string, Set<string>>();
    for (const edge of this.values()) {
      if (!edge.parentKey || edge.ambiguous) continue;
      const agents = badges.get(edge.parentKey) ?? new Set();
      agents.add(edge.childAgent);
      badges.set(edge.parentKey, agents);
    }
    return JSON.stringify([...badges].sort(([a], [b]) => a.localeCompare(b))
      .map(([key, agents]) => [key, [...agents].sort()]));
  }
}
