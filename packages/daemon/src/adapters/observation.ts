import type { JumpPlanner } from "../jump.js";
import { hookReplyStamp } from "./read-evidence.js";
import { type ObservationContext, type SessionFact, type HandledObservation, type ObservationResult, type TurnObservation } from "../observation.js";
import { CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES, CLAUDE_SEMANTIC_TASK_SOURCES,
  GROK_BUILD_SEMANTIC_TASK_SOURCES, isClaudeCodeAgent } from "./sources.js";
import { hostEnvelopeError } from "./payload.js";
import { isAntigravityWatcherConversation, createAntigravityAdapter, planAntigravityJump } from "./antigravity.js";
import { createClaudeAdapter, planClaudeJump } from "./claude.js";
import { createCodexAdapter, planCodexJump } from "./codex.js";
import { observeGrokTurn, planGrokJump } from "./grok-build.js";
import { eventDecision, type ProcessEventPayload, type NormalizedEvent, isAcknowledgementEventSource, parseTimestampMs,
  isQuotaStatus, isSupportedEventSourceContext, normalizeCompletionId, sanitizeTty } from "../event-contract.js";
import { type TaskView, taskKey } from "../state/store.js";

interface Prepared {
  normalizedPayload: NormalizedEvent;
  displayedLinkedProcessTaskId?: string;
  observe(base: TurnObservation, timestamp: number): ObservationResult;
}

// Identity, ordering and navigation must refer to the same host. No connector
// mapping may supply executable handlers.
interface NativeAdapter {
  plan: JumpPlanner;
  prepare(event: NormalizedEvent, facts: SessionFact[], tty: string): Prepared | HandledObservation;
  visible?(task: TaskView): TaskView;
  close?(): void;
}

export function createHostAdapters(context: ObservationContext) {
  const { state, currentTaskForEvent } = context;
  const prepareClaude = createClaudeAdapter(context);
  const { clearSettlingCodexReplies, visibleCodexTask, resolveCodexProject, observeCodexTurn } = createCodexAdapter(context);
  const observeAntigravityTurn = createAntigravityAdapter(context);

  const nativeAdapters: ReadonlyMap<string, NativeAdapter> = new Map<string, NativeAdapter>([
    ["claude-code", {plan: planClaudeJump, prepare: prepareClaude}],
    ["codex-desktop", {plan: planCodexJump, visible: visibleCodexTask, close: clearSettlingCodexReplies,
      prepare: event => ({normalizedPayload: {...event, ...resolveCodexProject(event)}, observe: observeCodexTurn})}],
    ["antigravity", {plan: planAntigravityJump, prepare: normalizedPayload => ({normalizedPayload, observe: observeAntigravityTurn})}],
    ["grok-build", {plan: planGrokJump, prepare: normalizedPayload => ({normalizedPayload, observe: observeGrokTurn})}],
  ]);

  function visibleTask(task: TaskView) {
    return nativeAdapters.get(task.agent)?.visible?.(task) ?? task;
  }

  // Host-specific ordering and identities are resolved before the shared turn decision.
  // Commit callbacks run only when the core accepts the corresponding operation.
  function observeHost(payload: ProcessEventPayload, source: string, platform: "macos" | "windows",
    facts: SessionFact[], identify: (payload: ProcessEventPayload) => void): ObservationResult {
    const error = hostEnvelopeError(payload, source);
    if (error) return {ok: false, error};
    const terminalTty = sanitizeTty(payload.terminal_tty);
    const clientSurface = payload.client_surface;
    const {orchestrator_agent: orchestratorAgent} = payload;
    if (source !== "unknown" && !isSupportedEventSourceContext(source, payload.agent, platform)) {
      return {ok: false as const, error: "Invalid event source context"};
    }
    const host = isClaudeCodeAgent(payload.agent.toLowerCase()) ? "claude-code" : payload.agent;
    const adapter = nativeAdapters.get(host);
    const event = {...payload, source, platform};
    const prepared: Prepared | HandledObservation = adapter?.prepare(event, facts, terminalTty)
      ?? {normalizedPayload: event, observe: base => ({...base, canInferCompletion: true})};
    if ("ok" in prepared) return prepared;
    const {normalizedPayload, displayedLinkedProcessTaskId} = prepared;
    const projectName = normalizedPayload.project_name
      || ((isAcknowledgementEventSource(source) || isAntigravityWatcherConversation(normalizedPayload)) && state.projects.get(normalizedPayload.project_id)?.project_name)
      || normalizedPayload.project_id;
    const completionId = normalizeCompletionId(normalizedPayload.completion_id);
    if (isQuotaStatus(normalizedPayload.status) || source === "codex_settings") {
      return eventDecision(normalizedPayload, projectName, "Ignored quota event from a non-authoritative source");
    }

    const headlessDelegatedHook = clientSurface === "unknown" && orchestratorAgent
      && (CLAUDE_SEMANTIC_TASK_SOURCES.has(source) || CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES.has(source)
        || GROK_BUILD_SEMANTIC_TASK_SOURCES.has(source));
    if (headlessDelegatedHook) {
      const key = taskKey(normalizedPayload.project_id, normalizedPayload.task_id, normalizedPayload.agent);
      const failure = normalizedPayload.status === "failed" || normalizedPayload.status === "rate_limit_blocked";
      if (!failure || !(state.delegations.active(key)?.parentAgent === orchestratorAgent
        || state.delegations.uniqueParent(orchestratorAgent, normalizedPayload.project_id))) {
        return eventDecision(normalizedPayload, projectName, "Headless delegated Hook ignored");
      }
    }

    identify(normalizedPayload);
    const {agent, project_id, task_id} = normalizedPayload;
    const base: TurnObservation = {
      normalizedPayload, previousTask: currentTaskForEvent(project_id, task_id, agent),
      projectName, terminalTty, completionId, displayedLinkedProcessTaskId,
    };
    const result = prepared.observe(base, parseTimestampMs(normalizedPayload.timestamp));
    if ("ok" in result) return result;
    return {...result, replyStamp: hookReplyStamp(result.normalizedPayload)};
  }

  return {
    observeHost, visibleTask,
    planner: (agent: string) => nativeAdapters.get(agent)?.plan,
    close() {
      for (const adapter of nativeAdapters.values()) adapter.close?.();
    },
  };
}
