import { isModelId, isRunningStatus, resolveToolDescriptor, type DelegatedModel } from "@coding-lights/shared";
import { taskKey } from "./session-table.js";
import type { DaemonStateStore, TaskView } from "./store.js";

interface Observation {
  agent: string;
  orchestrator_agent: string;
  worker: string;
  timestamp: string;
  finished: boolean;
  project_id?: string;
  parent_task_id?: string;
  model?: string;
}

const fields = new Set(["agent", "orchestrator_agent", "worker", "timestamp", "finished", "project_id", "parent_task_id", "model"]);
const identity = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 256 && !/\p{Cc}/u.test(v);

export function isInvocation(value: unknown): value is Observation {
  if (!value || typeof value !== "object" || Object.keys(value).some(k => !fields.has(k))) return false;
  const v = value as Partial<Observation>;
  return typeof v.agent === "string" && resolveToolDescriptor(v.agent)?.id === v.agent
    && typeof v.orchestrator_agent === "string" && resolveToolDescriptor(v.orchestrator_agent)?.id === v.orchestrator_agent
    && v.agent !== v.orchestrator_agent && typeof v.finished === "boolean"
    && typeof v.worker === "string" && /^[1-9]\d{0,9}:[1-9]\d{12}$/u.test(v.worker)
    && Number(v.worker.split(":")[0]) <= 0x7fffffff
    && typeof v.timestamp === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{9}Z$/u.test(v.timestamp)
    && Date.parse(v.timestamp) >= Number(v.worker.split(":")[1]) && Date.parse(v.timestamp) <= Date.now() + 5000
    && (v.project_id === undefined || identity(v.project_id))
    && (v.parent_task_id === undefined || identity(v.parent_task_id))
    && (v.finished || !!v.project_id || !!v.parent_task_id)
    && (v.model === undefined || (!v.finished && isModelId(v.model)));
}

interface Worker {
  pid: number;
  timestamp: string;
  owner: string;
  exact: boolean;
  active: boolean;
  model?: string;
  agent: string;
}

// Model changes are annotations on a running parent. They never create tasks,
// advance the parent's generation, or acknowledge a completion.
export class DelegatedModels extends Map<string, Worker> {
  constructor(private readonly store: DaemonStateStore) { super(); }

  observe(event: Observation): boolean {
    const key = event.worker;
    const prior = this.get(key);
    if (prior && (prior.timestamp >= event.timestamp || prior.agent !== event.agent || !prior.owner)) return false;
    if (!prior && this.size >= this.store.capacity) return false;
    const agent = event.orchestrator_agent;
    const parent = event.parent_task_id
      ? this.store.get(taskKey("", event.parent_task_id, agent))
      : event.project_id && this.store.delegations.uniqueParent(agent, event.project_id);
    const owner = parent && parent.agent === agent && isRunningStatus(parent.current_status)
      ? taskKey(parent.project_id, parent.task_id, parent.agent) : undefined;
    if (!event.finished && (!owner || !this.store.sessions.has(owner) || (prior && prior.owner !== owner))) return false;
    const active = !event.finished;
    this.set(key, {
      pid: Number(key.split(":")[0]), agent: event.agent, timestamp: event.timestamp,
      owner: prior?.owner ?? owner ?? "", exact: prior?.exact ?? !!event.parent_task_id,
      active, model: event.model,
    });
    return active !== !!prior?.active || prior?.model !== event.model;
  }

  release(parentKey: string) {
    for (const worker of this.values()) {
      // Never reassign a surviving CLI to a new turn of the same conversation.
      if (worker.owner === parentKey) {
        worker.owner = "";
        worker.active = false;
        worker.model = undefined;
      }
    }
  }

  prune(exists: (pid: number) => boolean): boolean {
    let changed = false;
    for (const [key, worker] of this) {
      if (exists(worker.pid)) continue;
      changed ||= worker.active;
      this.delete(key);
    }
    return changed;
  }

  forParent(parent: TaskView, agents: Set<string>): DelegatedModel[] {
    const key = taskKey(parent.project_id, parent.task_id, parent.agent);
    const result = new Map<string, DelegatedModel>();
    for (const worker of this.values()) {
      if (!worker.active || worker.owner !== key) continue;
      if (!worker.exact && this.store.delegations.uniqueParent(parent.agent, parent.project_id)?.task_id !== parent.task_id) continue;
      const {agent, model} = worker;
      agents.add(agent);
      if (model) result.set(agent + "\0" + model, {agent, model});
    }
    return [...result.values()];
  }
}
