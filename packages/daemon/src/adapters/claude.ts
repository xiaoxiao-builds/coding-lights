import type { JumpPlanner } from "../jump.js";
import { planTerminal } from "./terminal.js";
import {
  CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES, CLAUDE_HOOK_SOURCES, CLAUDE_HOST_ID, CLAUDE_PROCESS_TASK_ID_PATTERN,
  CLAUDE_SEMANTIC_TASK_SOURCES, isClaudeCodeAgent,
} from "./sources.js";
import {
  CLAUDE_UNLINKED_PROJECT_ID,
  CURRENT_TASK_CAPACITY_ERROR,
  type NormalizedEvent,
  eventDecision,
  type ProcessEventPayload,
  STALE_ACKNOWLEDGEMENT_ERROR,
  isAcknowledgementEventSource,
  parseTimestampMs,
  defaultPlatform,
  isActionableAttentionStatus,
  isCompletionStatus,
  isIdleStatus,
  isNotifiableActiveStatus,
} from "../event-contract.js";
import { setBoundedValue } from "../event-policy.js";
import { type ObservationContext, backgroundSessionKey, type SessionFact, type ObservationResult, type TurnObservation } from "../observation.js";
import { type ProcessFence } from "../state/session-table.js";
import { type TaskView, taskKey } from "../state/store.js";
import { type BackgroundActivity } from "../state/turn-table.js";
import {
  CLAUDE_SESSION_SWITCH_CAPACITY_MESSAGE, CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE,
  type ClaudeSessionStartSource, statusToColor,
} from "@coding-lights/shared";

export const CURRENT_CLAUDE_DESKTOP_RECOVERY_LIMIT = 256;

interface ClaudeProcessResolution {
  processTaskId?: string;
  ownerConflict?: boolean;
}

export function isClaudeDesktopProjectEvent(
  payload: ProcessEventPayload,
  platform: string,
  desktopSessionId?: string,
): boolean {
  return payload.agent === "claude-code"
    && platform === "macos"
    && payload.client_surface === "desktop"
    && Boolean(desktopSessionId)
    && payload.project_id !== CLAUDE_UNLINKED_PROJECT_ID
    && !payload.terminal_tty;
}

export function isClaudeDesktopProjectRecoveryEvent(
  payload: ProcessEventPayload,
  source: string,
  platform: string,
  desktopSessionId?: string,
): boolean {
  return source === "claude_code_user_prompt_submit_hook"
    && payload.status.toLowerCase() === "running"
    && isClaudeDesktopProjectEvent(payload, platform, desktopSessionId);
}

export function claudeIdentityError(payload: ProcessEventPayload, source: string) {
  const {linked_process_task_id: linked, claude_desktop_session_id: desktop,
    claude_session_start_source: start, client_surface: surface, terminal_tty: tty} = payload;
  const native = payload.agent === "claude-code" && (payload.platform ?? defaultPlatform()) === "macos";
  if (linked !== undefined && (!native || !CLAUDE_HOOK_SOURCES.has(source) || surface !== "terminal"
    || typeof tty !== "string" || !/^(?:\/dev\/)?[A-Za-z0-9_/-]+$/u.test(tty) || tty === "/dev/"
    || typeof linked !== "string" || !CLAUDE_PROCESS_TASK_ID_PATTERN.test(linked))) {
    return "Invalid linked Claude process identity";
  }
  if (desktop !== undefined && (!native || surface !== "desktop" || tty
    || typeof desktop !== "string" || !CLAUDE_HOST_ID.test(desktop)
    || (!CLAUDE_HOOK_SOURCES.has(source) && source !== "claude_desktop_metadata"))) {
    return "Invalid Claude desktop session identity";
  }
  if (start !== undefined && !["startup", "resume", "clear", "compact"].includes(start)) {
    return "Invalid Claude session start source";
  }
  if ((source === "claude_code_session_start_hook") !== (start !== undefined)) {
    return "Invalid Claude session start metadata";
  }
}

export const planClaudeJump: JumpPlanner = async (target, exact) => {
  if (target.clientSurface === "desktop") {
    const id = target.desktopHostId;
    return typeof id === "string" && CLAUDE_HOST_ID.test(id)
      ? { ok: true, data: { ...exact, kind: "deep_link_uri", uri: `claude://code/continue?session=${id}` } }
      : { ok: false, error: "No exact Claude desktop session target" };
  }
  if (!target.terminalTty || target.clientSurface !== "terminal") return {ok: false, error: "No exact terminal identity"};
  return planTerminal("claude", target, exact);
};

export function createClaudeAdapter({ state, currentTaskForEvent, currentWatcherLeaseIsHealthy }: ObservationContext) {
  const currentClaudeDesktopRecoveryEpochs = new Map<string, number>();

  function observedRecoveries(facts: SessionFact[], projectId: string, currentTaskId: string, recoveryTimestampMs: number) {
    for (const candidate of [...state.values()]) {
      if (
        candidate.project_id !== projectId
        || candidate.task_id === currentTaskId
        || candidate.agent !== "claude-code"
        || candidate.platform !== "macos"
        || candidate.clientSurface !== "desktop"
        || !candidate.desktopHostId
        || candidate.terminal_tty
        || candidate.ownerSource !== "claude_code_stop_failure_hook"
        || candidate.current_color !== "red"
        || candidate.changedAtMs >= recoveryTimestampMs
      ) continue;
      facts.push({kind: "recovery", task: candidate});
    }
  }

  function claudeAutonomousEvidenceIsIncomplete(payload: {
    project_id: string;
    task_id: string;
    agent: string;
    source?: string;
    platform?: string;
  }): boolean {
    const ownerSource = currentTaskForEvent(
      payload.project_id, payload.task_id, payload.agent,
    )?.ownerSource;
    const sessionEvent = CLAUDE_SEMANTIC_TASK_SOURCES.has(payload.source || "")
      || CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES.has(payload.source || "")
      || CLAUDE_SEMANTIC_TASK_SOURCES.has(ownerSource || "");
    return payload.agent === "claude-code" && (
      (state.turns.evidenceCapacityReached && sessionEvent)
      || state.turns.incompleteSessions.has(backgroundSessionKey(
        payload.task_id, payload.agent, payload.platform || defaultPlatform(),
      ))
    );
  }

  function claudeAutonomousContextMatches(
    activity: BackgroundActivity,
    sessionTaskId: string,
    agent: string,
    platform: string,
  ): boolean {
    return activity.sessionTaskId === sessionTaskId
      && activity.agent === agent
      && activity.platform === platform;
  }

  function resolveClaudeAutonomousStopState(
    payload: ProcessEventPayload,
  ): "active" | "clear" | "untrusted" | undefined {
    if (
      payload.source !== "claude_code_stop_hook"
      || payload.autonomous_count === undefined
    ) return undefined;
    const platform = payload.platform || defaultPlatform();
    const candidates = [...state.turns.activities.values()].filter((activity) => (
      claudeAutonomousContextMatches(
        activity,
        payload.task_id,
        payload.agent,
        platform,
      )
    ));
    if (payload.autonomous_count === 0) {
      if (candidates.some((activity) => activity.active)) return "untrusted";
      return "clear";
    }
    if (
      candidates.some((activity) => activity.kind === "subagent" && activity.active)
    ) return "untrusted";
    const idleTeammates = candidates.filter(
      (activity) => activity.kind === "teammate" && !activity.active,
    );
    if (idleTeammates.length !== payload.autonomous_count) return "untrusted";
    return "clear";
  }

  function resolveClaudeSessionProject(payload: ProcessEventPayload): Partial<ProcessEventPayload> {
    if (
      payload.project_id !== CLAUDE_UNLINKED_PROJECT_ID
      || Boolean(payload.cwd?.trim())
      || payload.task_id === "unknown"
      || CLAUDE_PROCESS_TASK_ID_PATTERN.test(payload.task_id)
      || !isClaudeCodeAgent(payload.agent.toLowerCase())
    ) {
      return {};
    }
    const existing = [...state.values()]
      .filter((task) => (
        task.task_id === payload.task_id
        && task.agent === payload.agent
        && task.project_id !== CLAUDE_UNLINKED_PROJECT_ID
      ))
      .sort((left, right) => right.observedAtMs - left.observedAtMs)[0];
    if (!existing) return {};
    const project = state.projects.get(existing.project_id);
    return {
      project_id: existing.project_id,
      project_name: project?.project_name,
      cwd: existing.cwd || payload.cwd,
      terminal_tty: payload.terminal_tty || existing.terminal_tty,
    };
  }

  function resolveClaudeProcessBindingProject(
    payload: ProcessEventPayload,
    source: string,
    platform: string,
    terminalTty: string,
  ): Partial<ProcessEventPayload> {
    if (
      source !== "claude_code_watcher"
      || payload.agent.toLowerCase() !== "claude-code"
      || platform !== "macos"
      || !CLAUDE_PROCESS_TASK_ID_PATTERN.test(payload.task_id)
    ) {
      return {};
    }
    const binding = state.sessions.processFences.get(payload.task_id)
      || provisionalProcessBinding(
        payload,
        platform,
        terminalTty,
      );
    if (!binding) return {};
    if (
      !terminalTty
      || binding.terminalTty !== terminalTty
      || binding.platform !== platform
    ) {
      return {};
    }
    if (
      payload.project_id !== CLAUDE_UNLINKED_PROJECT_ID
      || Boolean(payload.cwd?.trim())
    ) {
      return {};
    }
    return {
      project_id: binding.projectId,
      project_name: binding.projectName,
      cwd: binding.cwd,
    };
  }

  function resolveCurrentClaudeProcessForHook(input: {
    payload: ProcessEventPayload;
    source: string;
    platform: string;
    terminalTty: string;
  }): ClaudeProcessResolution {
    if (
      input.payload.agent.toLowerCase() !== "claude-code"
      || input.platform !== "macos"
      || input.payload.client_surface !== "terminal"
      || !input.terminalTty
      || input.payload.project_id === CLAUDE_UNLINKED_PROJECT_ID
      || !input.payload.cwd?.trim()
      || !CLAUDE_SEMANTIC_TASK_SOURCES.has(input.source)
      || ["confirmed", "inactive"].includes(input.payload.status.toLowerCase())
    ) {
      return {};
    }
    const now = Date.now();
    const candidates = [...state.values()].filter((task) => (
      task.agent === "claude-code"
      && task.ownerSource === "claude_code_watcher"
      && task.platform === input.platform
      && task.terminal_tty === input.terminalTty
      && CLAUDE_PROCESS_TASK_ID_PATTERN.test(task.task_id)
      && task.current_status.toLowerCase() !== "inactive"
      && currentWatcherLeaseIsHealthy(task, now)
    ));
    if (candidates.length !== 1) return {};
    const candidate = candidates[0];
    const existing = state.sessions.processFences.get(candidate.task_id);
    if (
      existing
      && existing.sessionTaskId !== input.payload.task_id
    ) {
      if (
        input.source === "claude_code_session_start_hook"
        || exactProvisionalUnlinkedClaudeOwner(
          existing,
          candidate.task_id,
          input.platform,
          input.terminalTty,
        )
      ) {
        return { processTaskId: candidate.task_id };
      }
      return { ownerConflict: true };
    }
    return { processTaskId: candidate.task_id };
  }

  function resolveLiveClaudeSessionOwnerForUnlinkedEvent(input: {
    payload: ProcessEventPayload;
    source: string;
    platform: string;
    terminalTty: string;
  }): ClaudeProcessResolution {
    if (
      input.payload.agent !== "claude-code"
      || input.platform !== "macos"
      || (
        !CLAUDE_SEMANTIC_TASK_SOURCES.has(input.source)
        && input.source !== "claude_code_session_end_hook"
      )
    ) {
      return {};
    }
    const liveOwners = [...state.sessions.processFences.entries()]
      .filter(([, binding]) => binding.sessionTaskId === input.payload.task_id);
    if (liveOwners.length === 0) return {};
    if (liveOwners.length !== 1) return { ownerConflict: true };
    const [processTaskId, owner] = liveOwners[0];
    const exactOwner = input.payload.client_surface === "terminal"
      && Boolean(input.terminalTty)
      && owner.platform === input.platform
      && owner.terminalTty === input.terminalTty
      && owner.projectId === input.payload.project_id;
    if (exactOwner) return { processTaskId };
    if (
      owner.switchCapacityReached
      && input.source === "claude_code_session_end_hook"
    ) {
      return {};
    }
    return { ownerConflict: true };
  }

  function claudeProcessOwnerRejectsEvent(input: {
    payload: ProcessEventPayload;
    source: string;
    platform: string;
    terminalTty: string;
    linkedProcessTaskId?: string;
    claudeSessionStartSource?: ClaudeSessionStartSource;
  }): boolean {
    const processTaskId = input.linkedProcessTaskId;
    if (
      input.payload.agent !== "claude-code"
      || input.platform !== "macos"
      || (
        !CLAUDE_SEMANTIC_TASK_SOURCES.has(input.source)
        && input.source !== "claude_code_session_end_hook"
      )
    ) {
      return false;
    }
    if (!processTaskId) {
      const liveOwners = [...state.sessions.processFences.values()]
        .filter((binding) => binding.sessionTaskId === input.payload.task_id);
      if (liveOwners.length > 0) {
        if (liveOwners.length !== 1) return true;
        const owner = liveOwners[0];
        if (
          owner.switchCapacityReached
          && input.source === "claude_code_session_end_hook"
        ) {
          return false;
        }
        return input.payload.client_surface !== "terminal"
          || !input.terminalTty
          || owner.platform !== input.platform
          || owner.terminalTty !== input.terminalTty
          || owner.projectId !== input.payload.project_id;
      }
      return retiredClaudeSessionRejectsUnlinkedEvent({
        sessionTaskId: input.payload.task_id,
        platform: input.platform,
        terminalTty: input.terminalTty,
        clientSurface: input.payload.client_surface,
      });
    }
    const existing = state.sessions.processFences.get(processTaskId);
    if (existing?.switchCapacityReached) return true;
    if (claudeSessionOwnedByOtherProcess(processTaskId, input.payload.task_id)) {
      return true;
    }
    if (state.sessions.rejectsOwner(processTaskId, input.payload.task_id)) {
      return true;
    }
    if (
      existing
      && (
        existing.platform !== input.platform
        || existing.terminalTty !== input.terminalTty
      )
    ) {
      return true;
    }
    if (existing?.sessionTaskId === input.payload.task_id) return false;
    if (input.source === "claude_code_session_end_hook") {
      return Boolean(existing);
    }
    if (!existing) return false;
    return !claudeProcessEventCanReplaceOwner({
      ...input,
      linkedProcessTaskId: processTaskId,
      existing,
    });
  }

  function claudeProcessEventCanReplaceOwner(input: {
    payload: ProcessEventPayload;
    source: string;
    platform: string;
    terminalTty: string;
    linkedProcessTaskId: string;
    claudeSessionStartSource?: ClaudeSessionStartSource;
    existing: ProcessFence;
  }): boolean {
    if (
      input.source === "claude_code_session_start_hook"
      && input.claudeSessionStartSource !== "compact"
    ) {
      return true;
    }
    return input.payload.project_id !== CLAUDE_UNLINKED_PROJECT_ID
      && Boolean(input.payload.cwd?.trim())
      && !["confirmed", "inactive"].includes(input.payload.status.toLowerCase())
      && exactProvisionalUnlinkedClaudeOwner(
        input.existing,
        input.linkedProcessTaskId,
        input.platform,
        input.terminalTty,
      );
  }

  function exactProvisionalUnlinkedClaudeOwner(
    binding: ProcessFence,
    processTaskId: string,
    platform: string,
    terminalTty: string,
  ): boolean {
    if (
      binding.projectId !== CLAUDE_UNLINKED_PROJECT_ID
      || Boolean(state.sessions.retiredOwners.get(processTaskId)?.length)
      || binding.cwd
      || binding.platform !== platform
      || binding.terminalTty !== terminalTty
    ) {
      return false;
    }
    const task = state.get(taskKey(
      binding.projectId,
      binding.sessionTaskId,
      "claude-code",
    ));
    if (
      !task
      || task.project_id !== CLAUDE_UNLINKED_PROJECT_ID
      || task.ownerSource !== "claude_code_session_start_hook"
      || task.platform !== platform
      || task.clientSurface !== "terminal"
      || task.linkedProcessTaskId !== processTaskId
      || task.terminal_tty !== terminalTty
      || task.current_status.toLowerCase() !== "idle"
      || task.current_color !== "green"
      || Boolean(task.cwd)
    ) {
      return false;
    }
    return !claudeAutonomousEvidenceIsIncomplete({
      project_id: task.project_id,
      task_id: task.task_id,
      agent: task.agent,
      platform: task.platform,
    }) && ![...state.turns.activities.values()].some((activity) => (
      claudeAutonomousContextMatches(
        activity,
        task.task_id,
        task.agent,
        platform,
      )
    ));
  }

  function observeCurrentClaudeSessionRefresh(
    facts: SessionFact[],
    payload: ProcessEventPayload,
    platform: string,
    terminalTty: string,
    linkedProcessTaskId: string | undefined,
    displayedLinkedProcessTaskId: string | undefined,
    task: TaskView | undefined,
  ): boolean {
    if (!linkedProcessTaskId || !task) return false;
    const binding = state.sessions.processFences.get(linkedProcessTaskId);
    if (
      !binding
      || binding.sessionTaskId !== payload.task_id
      || binding.projectId !== payload.project_id
      || binding.platform !== platform
      || binding.terminalTty !== terminalTty
      || task.platform !== platform
      || task.terminal_tty !== terminalTty
    ) {
      return false;
    }
    facts.push({kind: "process_seen", process: linkedProcessTaskId, task, displayedProcess: displayedLinkedProcessTaskId,
      binding: {...binding, observedAtMs: Date.now()}});
    return true;
  }

  function provisionalProcessBinding(
    payload: ProcessEventPayload,
    platform: string,
    terminalTty: string,
  ): ProcessFence | undefined {
    if (
      payload.agent.toLowerCase() !== "claude-code"
      || platform !== "macos"
      || payload.project_id !== CLAUDE_UNLINKED_PROJECT_ID
      || Boolean(payload.cwd?.trim())
      || !terminalTty
      || !CLAUDE_PROCESS_TASK_ID_PATTERN.test(payload.task_id)
    ) {
      return undefined;
    }
    const candidates = [...state.values()].filter((task) => (
      task.agent === "claude-code"
      && task.ownerSource !== "claude_code_watcher"
      && CLAUDE_SEMANTIC_TASK_SOURCES.has(task.ownerSource)
      && task.platform === platform
      && task.terminal_tty === terminalTty
      && task.clientSurface === "terminal"
      && task.project_id !== CLAUDE_UNLINKED_PROJECT_ID
      && Boolean(task.cwd)
      && !task.linkedProcessTaskId
      && task.current_status.toLowerCase() !== "inactive"
    ));
    if (candidates.length !== 1) return undefined;
    const sessionTask = candidates[0];
    if (state.sessions.rejectsOwner(payload.task_id, sessionTask.task_id)) {
      return undefined;
    }
    const project = state.projects.get(sessionTask.project_id);
    if (!project) return undefined;
    const now = Date.now();
    const binding: ProcessFence = {
      sessionTaskId: sessionTask.task_id,
      projectId: sessionTask.project_id,
      projectName: project.project_name,
      cwd: sessionTask.cwd || "",
      terminalTty,
      platform,
      observedAtMs: now,
    };
    return binding;
  }

  function observeProcessLink(facts: SessionFact[], payload: NormalizedEvent, terminalTty: string,
    process: string, projectName: string) {
    if (payload.platform !== "macos" || !CLAUDE_SEMANTIC_TASK_SOURCES.has(payload.source)) return;
    const cwd = payload.cwd ?? "";
    if ((payload.project_id === CLAUDE_UNLINKED_PROJECT_ID || !cwd) && payload.source !== "claude_code_session_start_hook") return;
    const binding: ProcessFence = {
      sessionTaskId: payload.task_id, projectId: payload.project_id, projectName, cwd, terminalTty,
      platform: payload.platform, observedAtMs: Date.now(),
    };
    const existing = state.get(taskKey(payload.project_id, process, payload.agent));
    const presence = existing?.ownerSource === "claude_code_watcher" && existing.platform === payload.platform
      && existing.terminal_tty === terminalTty ? existing : undefined;
    facts.push({kind: "process_linked", process, binding, presence, message: `Claude Code opened ${projectName}`});
    const prior = state.sessions.processFences.get(process);
    if (!prior || prior.sessionTaskId === payload.task_id || !terminalTty
      || ["confirmed", "inactive"].includes(payload.status.toLowerCase())) return;
    for (const candidate of state.values()) {
      if (candidate.task_id === payload.task_id || candidate.agent !== payload.agent
        || candidate.clientSurface !== "terminal" || !CLAUDE_SEMANTIC_TASK_SOURCES.has(candidate.ownerSource)) continue;
      const formerOwner = candidate.task_id === prior.sessionTaskId && candidate.project_id === prior.projectId
        && candidate.platform === prior.platform && candidate.terminal_tty === prior.terminalTty;
      const sameProcess = candidate.linkedProcessTaskId === process && candidate.platform === payload.platform
        && candidate.terminal_tty === terminalTty;
      if (formerOwner || sameProcess) facts.push({kind: "superseded", task: candidate});
    }
  }

  function retiredClaudeSessionRejectsUnlinkedEvent(input: {
    sessionTaskId: string;
    platform: string;
    terminalTty: string;
    clientSurface?: "terminal" | "desktop" | "unknown";
  }): boolean {
    const retiredOwners = [...state.sessions.retiredOwners.values()]
      .flat()
      .filter((candidate) => candidate.sessionTaskId === input.sessionTaskId);
    if (retiredOwners.length === 0) return false;
    if (!input.terminalTty || input.clientSurface !== "terminal") return true;
    return retiredOwners.some((candidate) => (
      candidate.platform === input.platform
      && candidate.terminalTty === input.terminalTty
    ));
  }

  function claudeSessionOwnedByOtherProcess(
    processTaskId: string,
    sessionTaskId: string,
  ): boolean {
    for (const [candidateProcessTaskId, binding] of state.sessions.processFences) {
      if (
        candidateProcessTaskId !== processTaskId
        && binding.sessionTaskId === sessionTaskId
      ) return true;
    }
    return false;
  }

  function claudeProcessSessionSwitchCapacityReached(input: {
    payload: ProcessEventPayload;
    source: string;
    linkedProcessTaskId?: string;
    claudeSessionStartSource?: ClaudeSessionStartSource;
  }): boolean {
    const processTaskId = input.linkedProcessTaskId;
    if (
      !processTaskId
      || input.source !== "claude_code_session_start_hook"
      || input.claudeSessionStartSource === "compact"
    ) {
      return false;
    }
    const binding = state.sessions.processFences.get(processTaskId);
    return Boolean(binding && binding.sessionTaskId !== input.payload.task_id
      && state.sessions.switchLimitReached(processTaskId, input.payload.task_id));
  }

  function observeProcessPresence(facts: SessionFact[], payload: ProcessEventPayload, platform: string, terminalTty: string) {
    const process = payload.task_id;
    if (!CLAUDE_PROCESS_TASK_ID_PATTERN.test(process)) return;
    if (payload.status === "inactive") {
      facts.push({kind: "process_ended", process, agent: payload.agent});
      return;
    }
    const binding = state.sessions.processFences.get(process);
    if (!binding) {
      const provisional = provisionalProcessBinding(payload, platform, terminalTty);
      if (provisional) {
        const session = state.get(taskKey(provisional.projectId, provisional.sessionTaskId, payload.agent));
        if (session) facts.push({kind: "process_linked", process, binding: provisional, session});
      }
    } else if (terminalTty && binding.terminalTty === terminalTty && binding.platform === platform) {
      facts.push({kind: "process_seen", process, binding: {...binding, observedAtMs: Date.now()}});
    } else if (!binding.switchCapacityReached) {
      facts.push({kind: "process_unlinked", process});
    }
  }

  function shouldPreservePendingConfirmation(
    payload: ProcessEventPayload,
    previousTask?: TaskView,
  ): boolean {
    if (!previousTask || !isCompletionStatus(previousTask.current_status)) return false;
    if (!isClaudeCodeAgent(payload.agent.toLowerCase())) return false;
    if (!isNotifiableActiveStatus(payload.status) && !isIdleStatus(payload.status)) return false;
    if (isClaudePassiveWatcherSource(payload.source)) return true;
    // A main reply is already visible. Background tool work must not clear its
    // unread reminder; only the user acknowledgement or a new prompt does that.
    return ["claude_code_post_tool_use_hook", "claude_code_cwd_changed_hook"].includes(
      payload.source || "",
    );
  }

  function shouldPreserveClaudeAttention(
    payload: ProcessEventPayload,
    previousTask?: TaskView,
  ): boolean {
    if (!previousTask || !isClaudeCodeAgent(payload.agent.toLowerCase())) return false;
    if (!isClaudePassiveWatcherSource(payload.source)) return false;
    if (!isActionableAttentionStatus(previousTask.current_status)) return false;
    if (payload.status.toLowerCase() === "inactive") return false;
    return statusToColor(payload.status) === "green";
  }

  function isClaudePassiveWatcherSource(source?: string): boolean {
    const normalized = (source || "").toLowerCase();
    return normalized === "claude_code_watcher"
      || normalized === "claude_code_cwd_changed_hook";
  }

  function prepareClaude(payload: NormalizedEvent, facts: SessionFact[], terminalTty: string) {
    const {source, platform, linked_process_task_id: declaredLinkedProcessTaskId,
      claude_session_start_source: claudeSessionStartSource} = payload;
    const processResolution = resolveCurrentClaudeProcessForHook({payload, source, platform, terminalTty});
    let linkedProcessTaskId = declaredLinkedProcessTaskId
      || processResolution.processTaskId;
    const processKey = linkedProcessTaskId ?? (source === "claude_code_watcher" && CLAUDE_PROCESS_TASK_ID_PATTERN.test(payload.task_id)
      ? payload.task_id : undefined);
    if (processKey && !state.sessions.acceptsProcessKey(processKey)) return {ok: false as const, error: CURRENT_TASK_CAPACITY_ERROR};
    const boundProcessProject = resolveClaudeProcessBindingProject(
      payload,
      source,
      platform,
      terminalTty,
    );
    const currentProject = resolveClaudeSessionProject({
      ...payload,
      ...boundProcessProject,
    });
    const normalizedPayload = {
      ...payload,
      ...boundProcessProject,
      ...currentProject,
      source,
      platform,
    };
    const liveOwnerResolution = !declaredLinkedProcessTaskId
      && !processResolution.processTaskId
      ? resolveLiveClaudeSessionOwnerForUnlinkedEvent({
          payload: normalizedPayload,
          source,
          platform,
          terminalTty,
        })
      : {};
    if (liveOwnerResolution.processTaskId) {
      linkedProcessTaskId = liveOwnerResolution.processTaskId;
    }
    const displayedLinkedProcessTaskId = liveOwnerResolution.processTaskId
      ? undefined
      : linkedProcessTaskId;
    const projectName = normalizedPayload.project_name || normalizedPayload.project_id;
    if (claudeProcessSessionSwitchCapacityReached({
      payload: normalizedPayload,
      source,
      linkedProcessTaskId,
      claudeSessionStartSource,
    })) {
      const binding = state.sessions.processFences.get(linkedProcessTaskId!)!;
      facts.push({kind: "evidence_limit", process: linkedProcessTaskId!, message: CLAUDE_SESSION_SWITCH_CAPACITY_MESSAGE,
        session: {project_id: binding.projectId, task_id: binding.sessionTaskId, platform: binding.platform, agent: payload.agent}});
      return eventDecision(normalizedPayload, projectName, CLAUDE_SESSION_SWITCH_CAPACITY_MESSAGE, {
        status: "error", ownerProjectId: binding.projectId,
      });
    }

    if (
      (!declaredLinkedProcessTaskId && processResolution.ownerConflict)
      || liveOwnerResolution.ownerConflict
      || claudeProcessOwnerRejectsEvent({
        payload: normalizedPayload,
        source,
        platform,
        terminalTty,
        linkedProcessTaskId,
        claudeSessionStartSource,
      })
    ) {
      const owner = linkedProcessTaskId
        ? state.sessions.processFences.get(linkedProcessTaskId)
        : undefined;
      return eventDecision(normalizedPayload, projectName, "Stale Claude session event ignored", {
        ownerProjectId: owner?.projectId ?? null,
      });
    }
    return {normalizedPayload, displayedLinkedProcessTaskId, observe: (base: TurnObservation) =>
      observeClaudeTurn(facts, payload, base, linkedProcessTaskId, claudeSessionStartSource)};
  }

  function normalizeClaudeBackground(facts: SessionFact[], normalizedPayload: NormalizedEvent, projectName: string) {
    const {source, platform, claude_desktop_session_id: desktopHostId} = normalizedPayload;
    if (CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES.has(source)) {
      const activityId = normalizedPayload.autonomous_id;
      if (activityId) facts.push({
        kind: "activity", session: normalizedPayload, message: CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE,
        ended: source === "claude_code_subagent_stop_hook",
        activity: {
          sessionTaskId: normalizedPayload.task_id, agent: normalizedPayload.agent, platform, activityId,
          kind: source === "claude_code_teammate_idle_hook" ? "teammate" : "subagent",
          active: source === "claude_code_subagent_start_hook",
        },
      });
      return eventDecision(normalizedPayload, projectName, "Claude Code parallel activity updated");
    }

    if (
      isAcknowledgementEventSource(source)
      && claudeAutonomousEvidenceIsIncomplete(normalizedPayload)
    ) {
      // Viewing cannot repair lost lifecycle evidence or dismiss its recovery prompt.
      return { ok: false as const, error: STALE_ACKNOWLEDGEMENT_ERROR };
    }
    const autonomousCapacityFailure = claudeAutonomousEvidenceIsIncomplete(normalizedPayload)
      && !["inactive", "confirmed"].includes(normalizedPayload.status.toLowerCase());
    if (autonomousCapacityFailure) {
      const previous = currentTaskForEvent(
        normalizedPayload.project_id, normalizedPayload.task_id, normalizedPayload.agent,
      );
      if (previous) {
        facts.push({kind: "evidence_limit", session: normalizedPayload, message: CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE});
        return eventDecision(normalizedPayload, projectName, CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE, {
          status: "error",
        });
      }
      normalizedPayload = { ...normalizedPayload, status: "error" };
    }
    const autonomousStopState = autonomousCapacityFailure
      ? undefined : resolveClaudeAutonomousStopState(normalizedPayload);
    if (autonomousStopState === "untrusted") {
      const key = taskKey(normalizedPayload.project_id, normalizedPayload.task_id, normalizedPayload.agent);
      facts.push({kind: "background", key, value: "incomplete_evidence"});
      return eventDecision(normalizedPayload, projectName, "Claude Code parallel activity is incomplete");
    }
    if (autonomousStopState) {
      if (normalizedPayload.autonomous_count === 0) facts.push({kind: "activity_reset", session: normalizedPayload, closed: false});
      normalizedPayload = {
        ...normalizedPayload,
        status: autonomousStopState === "active" ? "running" : "completed",
      };
    }

    const desktopRecoveryEvent = isClaudeDesktopProjectRecoveryEvent(
      normalizedPayload, source, platform, desktopHostId,
    );
    const sourceTimestampMs = parseTimestampMs(normalizedPayload.timestamp);
    const recoveryEpochMs = currentClaudeDesktopRecoveryEpochs.get(
      normalizedPayload.project_id,
    ) || 0;
    if (
      source === "claude_code_stop_failure_hook"
      && isClaudeDesktopProjectEvent(normalizedPayload, platform, desktopHostId)
      && sourceTimestampMs > 0 && sourceTimestampMs < recoveryEpochMs
    ) {
      return eventDecision(normalizedPayload, projectName, "Stale Claude desktop failure ignored");
    }
    return {normalizedPayload, autonomousCapacityFailure, desktopRecoveryEvent, recoveryEpochMs, sourceTimestampMs};
  }

  function observeAcceptedClaudeEvent(
    facts: SessionFact[], payload: ProcessEventPayload, normalized: NormalizedEvent, terminalTty: string,
    process: string | undefined, projectName: string,
  ) {
    if (payload.agent !== "claude-code") return;
    if (normalized.source === "claude_code_watcher") {
      observeProcessPresence(facts, payload, normalized.platform, terminalTty);
    } else if (process) {
      if (normalized.status === "inactive") facts.push({kind: "session_ended", process, sessionId: normalized.task_id});
      else observeProcessLink(facts, normalized, terminalTty, process, projectName);
    }
    if (normalized.source === "claude_code_session_end_hook") {
      facts.push({kind: "activity_reset", session: normalized, closed: true});
    }
  }

  function reconcileClaudeSession(
    facts: SessionFact[],
    normalizedPayload: NormalizedEvent, projectName: string, previousTask: TaskView | undefined,
    terminalTty: string, linkedProcessTaskId: string | undefined, displayedLinkedProcessTaskId: string | undefined,
    claudeSessionStartSource: ClaudeSessionStartSource | undefined,
  ) {
    const { source, platform } = normalizedPayload;
    if (
      !linkedProcessTaskId
      && source === "claude_code_session_end_hook"
      && previousTask?.linkedProcessTaskId
      && previousTask.platform === platform
    ) {
      const previousBinding = state.sessions.processFences.get(
        previousTask.linkedProcessTaskId,
      );
      const exactTerminalOwner = previousTask.terminal_tty === terminalTty;
      const exactCapacityOwner = Boolean(
        previousBinding?.switchCapacityReached
        && previousBinding.sessionTaskId === previousTask.task_id
        && previousBinding.projectId === previousTask.project_id
        && previousBinding.platform === platform
        && previousTask.clientSurface === "terminal",
      );
      if (exactTerminalOwner || exactCapacityOwner) {
        linkedProcessTaskId = previousTask.linkedProcessTaskId;
      }
    }
    const capacityBinding = linkedProcessTaskId
      ? state.sessions.processFences.get(linkedProcessTaskId)
      : undefined;
    if (capacityBinding?.switchCapacityReached) {
      return eventDecision(normalizedPayload, projectName, "Stale Claude session event ignored", {
        ownerProjectId: capacityBinding.projectId,
      });
    }
    if (claudeSessionStartSource === "compact") {
      observeCurrentClaudeSessionRefresh(
        facts, normalizedPayload,
        platform,
        terminalTty,
        linkedProcessTaskId,
        displayedLinkedProcessTaskId,
        previousTask,
      );
      return eventDecision(normalizedPayload, projectName, previousTask?.last_message || "Claude Code session compacted",
        {status: previousTask?.current_status || normalizedPayload.status});
    }
    if (
      source === "claude_code_session_start_hook"
      && previousTask
      && observeCurrentClaudeSessionRefresh(
        facts, normalizedPayload,
        platform,
        terminalTty,
        linkedProcessTaskId,
        displayedLinkedProcessTaskId,
        previousTask,
      )
    ) {
      return eventDecision(normalizedPayload, projectName, previousTask.last_message || "Claude Code session refreshed",
        {status: previousTask.current_status});
    }
    return { linkedProcessTaskId };
  }

  function observeDesktopRecovery(facts: SessionFact[], projectId: string, taskId: string, timestamp: number, epoch: number) {
    if (!(timestamp > epoch && timestamp <= Date.now() + 5000)) return;
    setBoundedValue(currentClaudeDesktopRecoveryEpochs, projectId, timestamp, CURRENT_CLAUDE_DESKTOP_RECOVERY_LIMIT);
    observedRecoveries(facts, projectId, taskId, timestamp);
  }

  function observeClaudeTurn(facts: SessionFact[], payload: NormalizedEvent,
    base: TurnObservation, process: string | undefined, start?: ClaudeSessionStartSource): ObservationResult {
    const {projectName, previousTask, terminalTty, displayedLinkedProcessTaskId} = base;
    const background = normalizeClaudeBackground(facts, base.normalizedPayload, projectName);
    if (background.ok !== undefined) return background;
    const {normalizedPayload, autonomousCapacityFailure, desktopRecoveryEvent, recoveryEpochMs, sourceTimestampMs} = background;
    const session = reconcileClaudeSession(facts, normalizedPayload, projectName, previousTask, terminalTty,
      process, displayedLinkedProcessTaskId, start);
    if ("ok" in session) return session;
    const {source} = normalizedPayload;
    const desktopSession = previousTask?.agent === "claude-code" && previousTask.clientSurface === "desktop" && previousTask.platform === "macos";
    const desktopDormancyEvent = desktopSession && source === "claude_code_session_end_hook"
      && normalizedPayload.status === "inactive" && previousTask.platform === "macos" && !previousTask.terminal_tty
      && !previousTask.task_id.startsWith("claude-desktop-process-") && !previousTask.task_id.startsWith("claude-cli-process-")
      && (statusToColor(previousTask.current_status) === "green" || isCompletionStatus(previousTask.current_status));
    const passiveActivity = isClaudePassiveWatcherSource(source);
    const preserveAutonomousRunning = passiveActivity && previousTask?.backgroundState === "active"
      && previousTask.current_status === "running"
      && (isNotifiableActiveStatus(normalizedPayload.status) || isIdleStatus(normalizedPayload.status));
    const preserveAttention = shouldPreserveClaudeAttention(normalizedPayload, previousTask);
    return {
      ...base, normalizedPayload, desktopSession, desktopDormancyEvent, passiveActivity,
      desktopHostId: payload.claude_desktop_session_id,
      preservePendingConfirmation: shouldPreservePendingConfirmation(normalizedPayload, previousTask),
      preserveAutonomousRunning, preserveAttention, canInferCompletion: !preserveAttention && !preserveAutonomousRunning,
      incomplete: autonomousCapacityFailure, message: autonomousCapacityFailure ? CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE : undefined,
      onStored(_key, accepted) {
        if (desktopRecoveryEvent) observeDesktopRecovery(accepted, normalizedPayload.project_id,
          normalizedPayload.task_id, sourceTimestampMs, recoveryEpochMs);
      },
      onAccepted: accepted => observeAcceptedClaudeEvent(accepted, payload, normalizedPayload, terminalTty,
        session.linkedProcessTaskId, projectName),
    };
  }

  return prepareClaude;
}
