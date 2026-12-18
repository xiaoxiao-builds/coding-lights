import { setTimeout as wait } from "node:timers/promises";

const PRESENT_INTERVAL_MS = 15_000;
const FAST_INTERVAL_MS = 5_000;
const ABSENT_INTERVAL_MS = 60_000;
const MIN_WAKE_INTERVAL_MS = 1_000;
const TRANSIENT_RETRY_DELAY_MS = 2_000;
const FAILURE_DELAYS_MS = [15_000, 30_000, 60_000, 120_000];

// Require two consecutive poll failures before flipping a lane unhealthy so a single
// transient glitch retries quickly instead of immediately flashing red.
export function evaluatePollFailure(
  previousFailures,
  { retryDelayMs = TRANSIENT_RETRY_DELAY_MS, backoffDelaysMs = FAILURE_DELAYS_MS, computeBackoffDelayMs } = {},
) {
  const failures = Math.max(0, Math.trunc(Number(previousFailures) || 0)) + 1;
  if (failures === 1) {
    return { failures, shouldDegrade: false, delayMs: retryDelayMs };
  }
  const delayMs = typeof computeBackoffDelayMs === "function"
    ? computeBackoffDelayMs(failures - 1)
    : backoffDelaysMs[Math.min(failures - 2, backoffDelaysMs.length - 1)];
  return { failures, shouldDegrade: true, delayMs };
}

export function createWatcherPollLane({
  poll,
  assertOwnership,
  pollTimeoutMs = 12_000,
  pause = (delayMs, signal) => wait(delayMs, undefined, { signal }),
  nowMs = () => performance.now(),
} = {}) {
  if (typeof poll !== "function" || typeof assertOwnership !== "function"
    || !Number.isSafeInteger(pollTimeoutMs) || pollTimeoutMs < 1) {
    throw new TypeError("invalid macOS watcher poll lane");
  }
  let sleepController = null;
  let sleepAcceptsWake = false;
  let wakePending = false;
  let lastPollFinishedAt = -Infinity;

  return {
    wake() {
      wakePending = true;
      if (sleepAcceptsWake) sleepController?.abort();
    },
    async start({ signal, reportHealth } = {}) {
      let failures = 0;
      while (!signal.aborted) {
        // A lost claim is terminal for this run. Never publish under a new
        // directory generation while another supervisor can own that path.
        assertOwnership();
        wakePending = false;
        const pollSignal = AbortSignal.any([signal, AbortSignal.timeout(pollTimeoutMs)]);
        let outcome;
        let onPollAbort;
        try {
          const pollPromise = Promise.resolve().then(() => poll({ signal: pollSignal, laneSignal: signal }));
          // Suppress unhandled rejection if a hung poll later rejects after timeout.
          pollPromise.catch(() => {});
          const abortPromise = new Promise((_, reject) => {
            onPollAbort = () => reject(pollSignal.reason ?? new Error("poll timed out"));
            if (pollSignal.aborted) onPollAbort();
            else pollSignal.addEventListener("abort", onPollAbort, { once: true });
          });
          outcome = await Promise.race([pollPromise, abortPromise]);
          pollSignal.throwIfAborted();
        } catch {
          outcome = null;
        } finally {
          if (onPollAbort) pollSignal.removeEventListener("abort", onPollAbort);
        }
        lastPollFinishedAt = nowMs();
        if (signal.aborted) return;
        // Re-check ownership before reporting health or scheduling backoff so a
        // mid-poll ownership loss terminates the lane on both success and failure paths.
        assertOwnership();
        let delayMs;
        if (!outcome || outcome.deliveryFailed) {
          const next = evaluatePollFailure(failures);
          failures = next.failures;
          if (next.shouldDegrade) reportHealth?.(false);
          delayMs = next.delayMs;
          wakePending = false;
        } else {
          reportHealth?.(true);
          failures = 0;
          delayMs = outcome.fastPoll ? FAST_INTERVAL_MS
            : outcome.toolPresent ? PRESENT_INTERVAL_MS : ABSENT_INTERVAL_MS;
        }
        const fallbackAt = lastPollFinishedAt + delayMs;
        while (!signal.aborted) {
          const current = nowMs();
          const wakeAt = failures === 0 && wakePending
            ? Math.max(lastPollFinishedAt + MIN_WAKE_INTERVAL_MS, current)
            : Infinity;
          const remaining = Math.max(0, Math.ceil(Math.min(fallbackAt, wakeAt) - current));
          if (remaining === 0) break;
          const controller = new AbortController();
          const abortSleep = () => controller.abort();
          signal.addEventListener("abort", abortSleep, { once: true });
          sleepController = controller;
          sleepAcceptsWake = failures === 0;
          try {
            await pause(remaining, controller.signal);
            break;
          } catch (error) {
            if (!controller.signal.aborted) throw error;
          } finally {
            signal.removeEventListener("abort", abortSleep);
            sleepController = null;
            sleepAcceptsWake = false;
          }
        }
      }
    },
  };
}
