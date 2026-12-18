import { CURRENT_TASK_LIMIT, defaultPlatform, type ProcessEventPayload } from "./event-contract.js";

// A full store must not hide missed work. Remember only the identity of each
// rejected task, bounded separately from the live rows. Beyond that bound
// only a new monitoring session can establish a fresh baseline.
export class MissedTasks {
  private readonly keys = new Set<string>();
  private overflow = false;

  get incomplete() { return this.overflow || this.keys.size > 0; }

  private key(event: ProcessEventPayload) {
    return JSON.stringify([event.platform ?? defaultPlatform(), event.agent, event.project_id, event.task_id]);
  }

  reject(event: ProcessEventPayload) {
    const key = this.key(event);
    if (this.keys.has(key)) return;
    if (this.keys.size >= CURRENT_TASK_LIMIT) this.overflow = true;
    else this.keys.add(key);
  }

  observed(event: ProcessEventPayload) {
    if (this.keys.size) this.keys.delete(this.key(event));
  }
}

const MONITOR_HEALTH_LANES = new Set([
  "monitor",
  "codex",
  "grok-build",
  "antigravity",
  "claude",
]);

export function isSupportedMonitorHealthLane(value: unknown): value is string {
  return typeof value === "string" && MONITOR_HEALTH_LANES.has(value);
}

const DEFAULT_MONITOR_HEALTH_STALE_MS = 180_000;
const DEFAULT_MONITOR_WAKE_GAP_MS = 60_000;
const DEFAULT_MONITOR_WAKE_GRACE_MS = 75_000;

// Track degraded core monitoring lanes and liveness heartbeats in memory so a
// crashed, backing-off, or wedged collector cannot leave the signal green.
export class MonitorHealth {
  private readonly degradedLanes = new Set<string>();
  private lastProgressAtMs: number | null = null;
  private lastClockAtMs: number | null = null;
  private wakeGraceUntilMs: number | null = null;
  private wakeGraceGrantedForProgressAtMs: number | null = null;
  private staleThresholdMs = DEFAULT_MONITOR_HEALTH_STALE_MS;

  observeClock(
    nowMs = Date.now(),
    wakeGapThresholdMs = DEFAULT_MONITOR_WAKE_GAP_MS,
    graceMs = DEFAULT_MONITOR_WAKE_GRACE_MS,
  ): boolean {
    if (this.lastProgressAtMs === null) {
      this.lastClockAtMs = this.lastClockAtMs === null ? nowMs : Math.max(this.lastClockAtMs, nowMs);
      return false;
    }
    let granted = false;
    if (this.lastClockAtMs !== null) {
      const gapMs = nowMs - this.lastClockAtMs;
      // Only grant wake grace if the monitor was still healthy before sleep
      // and has not already received grace for this same heartbeat timestamp.
      const healthyBeforeGap = (this.lastClockAtMs - this.lastProgressAtMs) <= this.staleThresholdMs;
      const wouldExpireDuringWakeGrace = (nowMs + graceMs - this.lastProgressAtMs) > this.staleThresholdMs;
      const alreadyGranted = this.wakeGraceGrantedForProgressAtMs === this.lastProgressAtMs;
      if (gapMs >= wakeGapThresholdMs && healthyBeforeGap && wouldExpireDuringWakeGrace && !alreadyGranted) {
        this.wakeGraceUntilMs = nowMs + graceMs;
        this.wakeGraceGrantedForProgressAtMs = this.lastProgressAtMs;
        granted = true;
      }
    }
    this.lastClockAtMs = this.lastClockAtMs === null ? nowMs : Math.max(this.lastClockAtMs, nowMs);
    return granted;
  }

  private isStale(nowMs = Date.now()): boolean {
    this.observeClock(nowMs);
    if (this.lastProgressAtMs === null) return false;
    if (this.wakeGraceUntilMs !== null && nowMs <= this.wakeGraceUntilMs) return false;
    return nowMs - this.lastProgressAtMs > this.staleThresholdMs;
  }

  isDegraded(nowMs = Date.now()): boolean {
    return this.degradedLanes.size > 0 || this.isStale(nowMs);
  }

  get degraded() { return this.isDegraded(); }

  degradedNames(nowMs = Date.now()): string[] {
    const names = new Set(this.degradedLanes);
    if (this.isStale(nowMs)) names.add("monitor");
    return [...names].sort();
  }

  observe(lane: string, healthy: boolean, nowMs = Date.now()): boolean {
    if (!MONITOR_HEALTH_LANES.has(lane)) return false;
    const wasDegraded = this.isDegraded(nowMs);
    let lanesChanged = false;
    if (healthy) {
      lanesChanged = this.degradedLanes.delete(lane);
      if (lane === "monitor" || this.lastProgressAtMs !== null) {
        this.lastProgressAtMs = nowMs;
        this.lastClockAtMs = this.lastClockAtMs === null ? nowMs : Math.max(this.lastClockAtMs, nowMs);
        this.wakeGraceUntilMs = null;
        this.wakeGraceGrantedForProgressAtMs = null;
      }
    } else if (!this.degradedLanes.has(lane)) {
      this.degradedLanes.add(lane);
      lanesChanged = true;
    }
    return lanesChanged || wasDegraded !== this.isDegraded(nowMs);
  }

  setStaleThresholdMsForTests(ms: number) {
    this.staleThresholdMs = ms;
  }

  reset() {
    this.degradedLanes.clear();
    this.lastProgressAtMs = null;
    this.lastClockAtMs = null;
    this.wakeGraceUntilMs = null;
    this.wakeGraceGrantedForProgressAtMs = null;
    this.staleThresholdMs = DEFAULT_MONITOR_HEALTH_STALE_MS;
  }
}
