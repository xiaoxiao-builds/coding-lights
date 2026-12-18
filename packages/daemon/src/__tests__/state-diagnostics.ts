import type { DaemonRuntime } from "../runtime.js";
import { taskKey } from "../state/store.js";
import { createTransitions } from "../transitions.js";

export function stateDiagnostics(runtime: () => DaemonRuntime) {
  function setTaskObservedAtForTests(
    projectId: string,
    taskId: string,
    agent: string,
    observedAtMs: number,
  ): boolean {
    const { state } = runtime();
    const task = state.get(taskKey(projectId, taskId, agent));
    if (!task || task.project_id !== projectId) return false;
    return createTransitions(state).setCurrentTaskWithoutEviction(taskKey(projectId, taskId, agent), {...task, observedAtMs});
  }

  function setClaudeProcessBindingObservedAtForTests(
    processTaskId: string,
    observedAtMs: number,
  ): boolean {
    const { state } = runtime();
    const binding = state.sessions.processFences.get(processTaskId);
    if (!binding) return false;
    binding.observedAtMs = observedAtMs;
    return true;
  }

  function taskTimingForTests(
    projectId: string,
    taskId: string,
    agent: string,
  ): { changedAtMs: number; observedAtMs: number } | undefined {
    const { state } = runtime();
    const task = state.get(taskKey(projectId, taskId, agent));
    if (!task || task.project_id !== projectId) return undefined;
    return {
      changedAtMs: task.changedAtMs,
      observedAtMs: task.observedAtMs,
    };
  }

  function stateStoreMetricsForTests(): {
    projects: number;
    tasks: number;
    acknowledgements: number;
    claudeProcessBindings: number;
    claudeRetiredSessions: number;
    claudeAutonomousActivities: number;
    claudeAutonomousIncompleteSessions: number;
    claudeAutonomousEvidenceCapacityReached: boolean;
    quotas: number;
    watcherLeases: number;
  } {
    const { state, platformQuotas } = runtime();
    return {
      projects: state.projects.size,
      tasks: state.size,
      acknowledgements: state.turns.acknowledgements.size,
      claudeProcessBindings: state.sessions.processFences.size,
      claudeRetiredSessions: [...state.sessions.retiredOwners.values()]
        .reduce((total, retired) => total + retired.length, 0),
      claudeAutonomousActivities: state.turns.activities.size,
      claudeAutonomousIncompleteSessions: state.turns.incompleteSessions.size,
      claudeAutonomousEvidenceCapacityReached: state.turns.evidenceCapacityReached,
      quotas: platformQuotas.size,
      watcherLeases: state.watcherLeases.size,
    };
  }

  return {
    setTaskObservedAtForTests, setClaudeProcessBindingObservedAtForTests,
    taskTimingForTests, stateStoreMetricsForTests,
  };
}
