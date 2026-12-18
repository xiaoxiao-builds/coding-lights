import { currentVisibleReply, foregroundTargets, hasForegroundCandidate, isStaleGenerationConflict } from "@coding-lights/shared";
import type { ForegroundEvidence, NativeJumpResult, Project, VisibleCompletion } from "@coding-lights/shared";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

function isStaleConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: unknown; code?: unknown };
  return typeof candidate.status === "number"
    && isStaleGenerationConflict(candidate.status, { code: candidate.code });
}

async function observeForegroundSession(projects: readonly Project[], invoke: Invoke): Promise<ForegroundEvidence | null> {
  const { terminal, targets } = foregroundTargets(projects);
  if (Object.keys(targets).length) {
    const session = await invoke<ForegroundEvidence | null>("visible_desktop_session", { targets });
    if (session && session.kind !== "terminal") return session;
  }
  if (terminal) {
    const result = await invoke<Pick<NativeJumpResult, "action" | "detail"> | null>("visible_terminal_session");
    if (result?.action === "observed_terminal_session") return { kind: "terminal", tty: result.detail };
  }
  return null;
}

interface ForegroundViewDependencies {
  projects(): readonly Project[];
  invoke: Invoke;
  acknowledge(completion: VisibleCompletion, signal: AbortSignal): Promise<void>;
  refresh(): Promise<boolean | void>;
  schedule(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  cancel(timer: ReturnType<typeof setTimeout>): void;
  intervalMs: number;
  maxBackoffMs: number;
}

// One instance survives effect cleanup/restart so a slow native observation
// cannot overlap a new observation when candidates or connectivity change.
export function createForegroundViewPoller(dependencies: ForegroundViewDependencies) {
  let enabled = false;
  let epoch = 0;
  let inFlight = false;
  let failures = 0;
  let nudgeSeq = 0;
  let activeNudgeSeq = 0;
  let activeFastProbes = 0;
  let activeTargetThreadId: string | undefined;
  let pendingNudge: { seq: number; delayMs: number; targetThreadId?: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let request: AbortController | null = null;

  function hasCandidates() {
    return hasForegroundCandidate(dependencies.projects());
  }

  function clampDelay(delayMs: number) {
    return Math.min(dependencies.intervalMs, Math.max(0, delayMs));
  }

  function schedule(overrideDelayMs?: number) {
    if (!enabled || inFlight || timer !== null || !hasCandidates()) return;
    const delay = overrideDelayMs !== undefined
      ? clampDelay(overrideDelayMs)
      : activeFastProbes > 0 && failures === 0
        ? Math.min(dependencies.intervalMs, 800)
        : Math.min(dependencies.maxBackoffMs, dependencies.intervalMs * (2 ** failures));
    timer = dependencies.schedule(() => {
      timer = null;
      void probe();
    }, delay);
  }

  async function probe() {
    if (!enabled || inFlight || !hasCandidates()) return;
    inFlight = true;
    const probeNudgeSeq = activeNudgeSeq;
    const probeTargetThreadId = activeTargetThreadId;
    pendingNudge = null;
    if (activeFastProbes > 0) activeFastProbes -= 1;
    const observationEpoch = epoch;
    const snapshot = dependencies.projects();
    const controller = new AbortController();
    request = controller;
    const current = () => enabled && epoch === observationEpoch;
    try {
      const evidence = await observeForegroundSession(snapshot, dependencies.invoke);
      if (!current()) return;
      const latest = evidence && currentVisibleReply(snapshot, dependencies.projects(), evidence);
      if (latest) {
        let staleConflict = false;
        let refreshed = true;
        try {
          await dependencies.acknowledge(latest, controller.signal);
          if (
            current()
            && activeNudgeSeq === probeNudgeSeq
            && (!probeTargetThreadId || latest.task.task_id === probeTargetThreadId)
          ) {
            activeFastProbes = 0;
          }
        } catch (error) {
          if (isStaleConflictError(error)) {
            staleConflict = true;
          } else {
            throw error;
          }
        } finally {
          // A 409 means the snapshot lost its generation race. Refresh it
          // before trying another observation; never infer local confirmation.
          if (current()) {
            const refreshResult = await dependencies.refresh();
            if (refreshResult === false) refreshed = false;
          }
        }
        if (current() && activeNudgeSeq === probeNudgeSeq) {
          if (!staleConflict || refreshed) {
            failures = 0;
          } else {
            failures = Math.min(Math.max(failures, 1), 4);
          }
        }
      } else if (current() && activeNudgeSeq === probeNudgeSeq) {
        failures = 0;
      }
    } catch {
      if (current() && activeNudgeSeq === probeNudgeSeq) {
        activeFastProbes = 0;
        failures = Math.min(failures + 1, 4);
      }
    } finally {
      request = null;
      inFlight = false;
      const queuedNudge = pendingNudge as { seq: number; delayMs: number; targetThreadId?: string } | null;
      if (queuedNudge !== null) {
        pendingNudge = null;
        schedule(queuedNudge.delayMs);
      } else {
        schedule();
      }
    }
  }

  return {
    setEnabled(next: boolean) {
      if (next === enabled) return;
      enabled = next;
      epoch += 1;
      failures = 0;
      activeFastProbes = 0;
      activeTargetThreadId = undefined;
      pendingNudge = null;
      if (timer !== null) dependencies.cancel(timer);
      timer = null;
      if (!enabled) request?.abort();
      else void probe();
    },
    nudge(delayMs = 400, targetThreadId?: string) {
      if (!enabled || !hasCandidates()) return;
      nudgeSeq += 1;
      const clampedDelay = clampDelay(delayMs);
      failures = 0;
      activeNudgeSeq = nudgeSeq;
      activeFastProbes = 2;
      activeTargetThreadId = targetThreadId;
      if (inFlight) {
        pendingNudge = { seq: nudgeSeq, delayMs: clampedDelay, targetThreadId };
        return;
      }
      if (timer !== null) {
        dependencies.cancel(timer);
        timer = null;
      }
      schedule(clampedDelay);
    },
  };
}
