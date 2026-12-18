import { statusToColor } from "@coding-lights/shared";
import {
  CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR, CURRENT_TASK_CAPACITY_ERROR, newGeneration, type EventOutcome,
} from "./event-contract.js";
import { acknowledgementKey } from "./event-policy.js";
import { backgroundSessionKey, type HandledObservation, type SessionFact, type SessionIdentity } from "./observation.js";
import type { RuntimeState } from "./runtime-state.js";
import { taskKey, type TaskView } from "./state/store.js";
import type { createTransitions } from "./transitions.js";

// The host can bind a project after the session starts. Background work
// follows its session across that move, like taskKey for identified sessions.
const MAX_ACTIVITIES = 256;
const MAX_INCOMPLETE_SESSIONS = 256;
const keyOf = (task: Pick<TaskView, "project_id" | "task_id" | "agent">) =>
  taskKey(task.project_id, task.task_id, task.agent);

export function createSessionFacts(state: RuntimeState["state"], transitions: ReturnType<typeof createTransitions>) {
  const { retireCurrentTask, setCurrentTaskWithoutEviction, upsertCurrentTask } = transitions;

  function clearActivities(taskId: string, agent: string, platform: string, closed: boolean) {
    const {activities, incompleteSessions} = state.turns;
    let changed = closed && incompleteSessions.delete(backgroundSessionKey(taskId, agent, platform));
    for (const [key, item] of activities) {
      if (item.sessionTaskId === taskId && item.agent === agent && item.platform === platform) {
        changed = activities.delete(key) || changed;
      }
    }
    return changed;
  }

  function evidenceLimit(session: SessionIdentity, message: string, process?: string) {
    const now = Date.now();
    const binding = process && state.sessions.processFences.get(process);
    let changed = false;
    if (process && binding) {
      changed = !binding.switchCapacityReached;
      state.sessions.processFences.set(process, {...binding, observedAtMs: now, switchCapacityReached: true});
    }
    const key = keyOf(session);
    const task = state.get(key);
    if (!task || task.project_id !== session.project_id || task.platform !== session.platform
      || (task.current_status === "error" && task.last_message === message)) return changed;
    return setCurrentTaskWithoutEviction(key, {
      ...task, current_status: "error", current_color: statusToColor("error"), last_message: message,
      backgroundState: process ? task.backgroundState : "incomplete_evidence",
      generation: newGeneration(), observedAtMs: now, changedAtMs: now,
    }) || changed;
  }

  function recordActivity({activity, session, ended, message}: Extract<SessionFact, {kind: "activity"}>) {
    const {sessionTaskId, agent, platform, activityId} = activity;
    const key = JSON.stringify([sessionTaskId, agent, platform, activityId]);
    const sessionKey = backgroundSessionKey(sessionTaskId, agent, platform);
    const {activities, incompleteSessions} = state.turns;
    if (ended) activities.delete(key);
    else if (activities.has(key) || activities.size < MAX_ACTIVITIES) activities.set(key, activity);
    else if (!incompleteSessions.has(sessionKey)) {
      // Never evict evidence belonging to a different session to make room.
      if (incompleteSessions.size < MAX_INCOMPLETE_SESSIONS) incompleteSessions.add(sessionKey);
      else {
        // Losing even a session fence makes a later "all clear" unverifiable.
        // The state store resets this only at a new monitoring boundary.
        state.turns.evidenceCapacityReached = true;
      }
    }
    if (state.turns.evidenceCapacityReached || incompleteSessions.has(sessionKey)) {
      return evidenceLimit(session, message);
    }
    const active = [...activities.values()].some(item => item.active && item.sessionTaskId === sessionTaskId
      && item.platform === platform && item.agent === agent);
    state.commit({kind: "background", key: keyOf(session), value: active ? "active" : "clean_empty"});
    return false;
  }

  function closeOwner(project: string, id: string, agent: string, platform: string) {
    const task = state.get(taskKey(project, id, agent));
    if (task && (task.project_id !== project || task.platform !== platform)) return false;
    state.commit({kind: "acknowledgement", key: acknowledgementKey(project, id, agent), value: null});
    clearActivities(id, agent, platform, true);
    return retireCurrentTask(project, id, agent);
  }

  function current(row?: TaskView) {
    if (!row) return;
    const task = state.get(keyOf(row));
    if (task?.project_id === row.project_id && task.generation === row.generation) return task;
  }

  function linkProcess({process, binding, session: linked, presence: host, message}: Extract<SessionFact, {kind: "process_linked"}>) {
    const session = current(linked);
    const presence = current(host);
    const sessions = state.sessions;
    const old = sessions.processFences.get(process);
    if (old && old.sessionTaskId !== binding.sessionTaskId) sessions.retireOwner(process, old.sessionTaskId);
    sessions.processFences.set(process, binding);
    const changed = !old || old.sessionTaskId !== binding.sessionTaskId || old.projectId !== binding.projectId
      || old.projectName !== binding.projectName || old.cwd !== binding.cwd
      || old.terminalTty !== binding.terminalTty || old.platform !== binding.platform;
    if (session) {
      setCurrentTaskWithoutEviction(keyOf(session), {...session, linkedProcessTaskId: process,
        generation: newGeneration(), changedAtMs: binding.observedAtMs});
    }
    if (!presence || !message) return changed;
    const result = upsertCurrentTask({
      previousTask: presence, projectId: binding.projectId, projectName: binding.projectName,
      taskId: presence.task_id, agent: presence.agent, source: presence.ownerSource,
      platform: presence.platform || binding.platform, status: presence.current_status,
      color: presence.current_color, message, cwd: binding.cwd, terminalTty: binding.terminalTty,
      clientSurface: presence.clientSurface, completionId: presence.completionId,
    });
    return changed || (result.accepted && result.changed);
  }

  function applyFact(fact: SessionFact): boolean {
    const sessions = state.sessions;
    switch (fact.kind) {
      case "activity": return recordActivity(fact);
      case "evidence_limit": return evidenceLimit(fact.session, fact.message, fact.process);
      case "background": state.commit(fact); return false;
      case "activity_reset": {
        const {task_id, agent, platform} = fact.session;
        return clearActivities(task_id, agent, platform, fact.closed) && fact.closed;
      }
      case "process_linked": return linkProcess(fact);
      case "process_seen": {
        const {process, binding} = fact;
        const task = current(fact.task);
        sessions.processFences.set(process, binding);
        if (task) setCurrentTaskWithoutEviction(keyOf(task), {
          ...task, observedAtMs: binding.observedAtMs, linkedProcessTaskId: fact.displayedProcess,
        });
        return false;
      }
      case "process_unlinked": return sessions.processFences.delete(fact.process);
      case "process_ended": {
        const binding = sessions.processFences.get(fact.process);
        const changed = binding && closeOwner(binding.projectId, binding.sessionTaskId, fact.agent, binding.platform);
        const removed = sessions.processFences.delete(fact.process);
        return sessions.retiredOwners.delete(fact.process) || removed || Boolean(changed);
      }
      case "session_ended": {
        if (sessions.processFences.get(fact.process)?.sessionTaskId !== fact.sessionId) return false;
        sessions.retireOwner(fact.process, fact.sessionId);
        return sessions.processFences.delete(fact.process);
      }
      case "recovery":
      case "superseded": {
        const task = fact.task;
        if (state.get(keyOf(task))?.generation !== task.generation) return false;
        return fact.kind === "superseded" && task.platform
          ? closeOwner(task.project_id, task.task_id, task.agent, task.platform)
          : retireCurrentTask(task.project_id, task.task_id, task.agent);
      }
    }
  }

  // A background counter or a liveness refresh alone has no visible change.
  function applySessionFacts(facts: readonly SessionFact[]): boolean {
    let changed = false;
    for (const fact of facts) changed = applyFact(fact) || changed;
    return changed;
  }

  function acceptHandled(result: HandledObservation, facts: readonly SessionFact[]): EventOutcome {
    if (!result.ok) return result;
    const {evidence, ...outcome} = result;
    if (evidence) {
      if (facts.length) return {ok: false, error: "Invalid mixed session observation"};
      if (!state.commit(evidence)) return {ok: false, error: evidence.kind === "pending_turn"
        ? CURRENT_TASK_CAPACITY_ERROR : CURRENT_CONVERSATION_METADATA_CAPACITY_ERROR};
      return outcome;
    }
    return applySessionFacts(facts) ? {...outcome, stateChanged: true} : outcome;
  }

  return { applySessionFacts, acceptHandled };
}
