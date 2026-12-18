import type { IncomingHttpHeaders } from "node:http";
import type { ObservationResult, TurnObservation } from "../observation.js";
import type { JumpPlanner } from "../jump.js";
import { GROK_BUILD_HOOK_SOURCES } from "./sources.js";
import { normalizePath } from "./terminal.js";
import { type ProcessEventPayload, type NormalizedEvent, normalizeGeneration, STALE_WATCHER_RECONCILIATION_ERROR, isActionableAttentionStatus, isCompletionStatus } from "../event-contract.js";
import { type TaskView } from "../state/store.js";
import { statusToColor, type PostEventPayload } from "@coding-lights/shared";

const GROK_BUILD_HOOK_RECEIPT_HEADER = "x-coding-lights-grok-build-hook-receipt";
const GROK_BUILD_HOOK_ATTEMPT_HEADER = "x-coding-lights-grok-build-hook-attempt";
const GROK_BUILD_HOOK_ATTEMPT_PATTERN = /^[0-9a-f]{32}$/u;
const GROK_BUILD_HOOK_RECEIPT_PATTERN = /^([0-9a-f]{32}):(entered|input_rejected|event_ignored|delivery_failed)$/u;

export type HookTransportHeaderError = { ok: false; status: 400 | 403; error: string };

function parseGrokBuildEventHeaders(
  headers: IncomingHttpHeaders,
): { ok: true; attemptId?: string } | HookTransportHeaderError {
  const hookAttempt = headers[GROK_BUILD_HOOK_ATTEMPT_HEADER];
  if (headers[GROK_BUILD_HOOK_RECEIPT_HEADER] !== undefined) {
    return { ok: false, status: 400, error: "Invalid Grok Build hook transport probe" };
  }
  if (hookAttempt !== undefined && headers.origin !== undefined) {
    return { ok: false, status: 403, error: "Grok Build hook transport requires a no-Origin client" };
  }
  if (hookAttempt !== undefined && (typeof hookAttempt !== "string" || !GROK_BUILD_HOOK_ATTEMPT_PATTERN.test(hookAttempt))) {
    return { ok: false, status: 400, error: "Invalid Grok Build hook transport probe" };
  }
  return { ok: true, attemptId: hookAttempt };
}

function validateGrokBuildEventSource(
  attemptId: string | undefined,
  payload: PostEventPayload,
): { ok: true } | HookTransportHeaderError {
  if (attemptId !== undefined && (payload.agent !== "grok-build" || !GROK_BUILD_HOOK_SOURCES.has(payload.source))) {
    return { ok: false, status: 400, error: "Invalid Grok Build hook transport source" };
  }
  return { ok: true };
}

function parseGrokBuildProbeHeaders(
  method: string,
  headers: IncomingHttpHeaders,
  hasWatcherLease: boolean,
): { ok: true; receipt?: { attemptId: string; phase: GrokBuildHookTransportPhase } } | HookTransportHeaderError {
  const receipt = headers[GROK_BUILD_HOOK_RECEIPT_HEADER];
  if (receipt !== undefined && headers.origin !== undefined) {
    return { ok: false, status: 403, error: "Grok Build hook transport requires a no-Origin client" };
  }
  if (
    headers[GROK_BUILD_HOOK_ATTEMPT_HEADER] !== undefined
    || (receipt !== undefined && (
      method !== "HEAD"
      || hasWatcherLease
      || headers["transfer-encoding"] !== undefined
      || (headers["content-length"] !== undefined && headers["content-length"] !== "0")
    ))
  ) {
    return { ok: false, status: 400, error: "Invalid Grok Build hook transport probe" };
  }
  if (receipt === undefined) return { ok: true };
  const parsed = typeof receipt === "string" && receipt.length <= 48 ? GROK_BUILD_HOOK_RECEIPT_PATTERN.exec(receipt) : null;
  if (!parsed) return { ok: false, status: 400, error: "Invalid Grok Build hook transport probe" };
  return { ok: true, receipt: { attemptId: parsed[1]!, phase: parsed[2] as GrokBuildHookTransportPhase } };
}

export type GrokBuildHookTransportPhase =
  | "entered" | "input_rejected" | "event_ignored" | "delivery_failed" | "delivered";
const GROK_BUILD_HOOK_TRANSPORT_TTL_MS = 90_000;

export function createHookTransport() {
  let currentGrokBuildHookTransport: {
    attemptId: string; phase: GrokBuildHookTransportPhase; enteredAtMs: number;
  } | undefined;

  function currentGrokBuildHookTransportPhase(now = Date.now()): GrokBuildHookTransportPhase | undefined {
    if (!currentGrokBuildHookTransport) return undefined;
    const age = now - currentGrokBuildHookTransport.enteredAtMs;
    if (age < 0 || age >= GROK_BUILD_HOOK_TRANSPORT_TTL_MS) {
      currentGrokBuildHookTransport = undefined;
      return undefined;
    }
    return currentGrokBuildHookTransport.phase;
  }

  function observeGrokBuildHookTransport(attemptId: string, phase: GrokBuildHookTransportPhase): void {
    if (typeof attemptId !== "string" || attemptId.length !== 32 || !/^[0-9a-f]{32}$/u.test(attemptId)
      || !["entered", "input_rejected", "event_ignored", "delivery_failed", "delivered"].includes(phase)) return;
    const now = Date.now();
    currentGrokBuildHookTransportPhase(now);
    if (phase === "entered") {
      if (currentGrokBuildHookTransport?.attemptId !== attemptId) {
        currentGrokBuildHookTransport = {attemptId, phase, enteredAtMs: now};
      }
    } else if (currentGrokBuildHookTransport?.attemptId === attemptId
      && currentGrokBuildHookTransport.phase === "entered") {
      currentGrokBuildHookTransport.phase = phase;
    }
  }

  return {
    currentPhase: currentGrokBuildHookTransportPhase,
    prepareEvent(headers: IncomingHttpHeaders) {
      const parsed = parseGrokBuildEventHeaders(headers);
      if (!parsed.ok) return parsed;
      const { attemptId } = parsed;
      return {
        ok: true as const,
        validate: (payload: PostEventPayload) => validateGrokBuildEventSource(attemptId, payload),
        commit() {
          if (attemptId !== undefined) observeGrokBuildHookTransport(attemptId, "delivered");
        },
      };
    },
    prepareProjects(request: { method: string; headers: IncomingHttpHeaders }, hasWatcherLease: boolean) {
      const parsed = parseGrokBuildProbeHeaders(request.method, request.headers, hasWatcherLease);
      if (!parsed.ok) return parsed;
      const { receipt } = parsed;
      return {
        ok: true as const,
        commit() {
          if (receipt) observeGrokBuildHookTransport(receipt.attemptId, receipt.phase);
        },
      };
    },
  };
}

export function shouldPreserveGrokBuildAttention(
  payload: ProcessEventPayload,
  previousTask?: TaskView,
): boolean {
  if (!previousTask || !isGrokBuildAgent(payload.agent.toLowerCase())) return false;
  if (!isGrokBuildPassiveSource(payload.source)) return false;
  if (!isGrokBuildStickyStatus(previousTask.current_status)) return false;
  if (payload.status.toLowerCase() === "inactive") return false;
  return statusToColor(payload.status) === "green";
}

function isGrokBuildStickyStatus(status: string): boolean {
  return isActionableAttentionStatus(status) || isCompletionStatus(status);
}

export function isGrokBuildAgent(agent: string): boolean {
  return agent === "grok-build";
}

function isGrokBuildWatcherSource(source?: string): boolean {
  return ["grok_build_macos_watcher", "grok_build_workspace_watcher"].includes(
    (source || "").toLowerCase(),
  );
}

function isGrokBuildPassiveSource(source?: string): boolean {
  const normalized = (source || "").toLowerCase();
  return isGrokBuildWatcherSource(normalized) || normalized === "grok_build_hook_activity";
}

export function grokDesktopConversation(previousTask?: TaskView) {
  return previousTask?.agent === "grok-build"
    && previousTask.platform === "macos"
    && /^grok-build-hook-\S+$/u.test(previousTask.task_id)
    && !previousTask.terminal_tty
    && (previousTask.ownerSource.startsWith("grok_build_hook_")
      || previousTask.ownerSource === "ui_user_ack");
}

export function grokRateLimitEvidence(normalizedPayload: NormalizedEvent, previousTask?: TaskView) {
  const { source, platform } = normalizedPayload;
  const grokBuildRateLimitUpgrade = source === "grok_build_macos_watcher"
    && normalizedPayload.agent === "grok-build"
    && platform === "macos"
    && normalizedPayload.status.toLowerCase() === "rate_limit_blocked";
  if (grokBuildRateLimitUpgrade) {
    const expectedGeneration = normalizeGeneration(
      normalizedPayload.expected_generation,
    );
    if (
      !expectedGeneration
      || !previousTask
      || previousTask.generation !== expectedGeneration
      || previousTask.project_id !== normalizedPayload.project_id
      || previousTask.platform !== platform
      || !/^grok-build-hook-\S+$/u.test(previousTask.task_id)
    ) {
      return { ok: false as const, error: STALE_WATCHER_RECONCILIATION_ERROR };
    }
  }
  return { preserveSource: grokBuildRateLimitUpgrade };
}

const grokBuildBundle = "com.todesktop.230313mzl4w4u92";

export const planGrokJump: JumpPlanner = async (target, exact, window) => {
  const cwd = normalizePath(target.cwd);
  const grokBuildMatch = !target.terminalTty
    ? target.taskId.match(/^grok-build-hook-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u)
    : null;
  const rawTitle = typeof target.conversationTitle === "string" ? target.conversationTitle.trim() : "";
  const safeTitle = rawTitle && rawTitle.length <= 128 && !/[\x00-\x1f\x7f]/u.test(rawTitle) ? rawTitle : "";
  if (grokBuildMatch) {
    return {
      ok: true,
      data: {
        ...exact, kind: "ax_focus", bundle_id: grokBuildBundle,
        detail: grokBuildMatch[1],
        ...(safeTitle ? { conversationTitle: safeTitle } : {}),
        ...(cwd ? { workspaceName: cwd } : {}),
      },
    };
  }
  return { ok: true, data: { ...window, kind: "app_window", bundle_id: grokBuildBundle,
    ...(target.terminalTty ? {planned_precision: "exact_session" as const} : {}), ...(cwd ? {workspaceName: cwd} : {}) } };
};


export function observeGrokTurn(base: TurnObservation): ObservationResult {
  const {normalizedPayload, previousTask} = base;
  const quota = grokRateLimitEvidence(normalizedPayload, previousTask);
  if (quota.ok !== undefined) return quota;
  const desktopSession = grokDesktopConversation(previousTask);
  const desktopDormancyEvent = desktopSession && normalizedPayload.source === "grok_build_hook_session_end"
    && normalizedPayload.status === "inactive" && previousTask?.platform === "macos" && !previousTask.terminal_tty
    && (isCompletionStatus(previousTask.current_status) || previousTask.current_status === "confirmed");
  return {...base, desktopSession, desktopDormancyEvent, preserveSource: quota.preserveSource,
    preserveAttention: shouldPreserveGrokBuildAttention(normalizedPayload, previousTask)};
}
