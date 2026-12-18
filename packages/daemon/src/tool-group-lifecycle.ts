import {
  QUOTA_RECOVERY_BLUE_TTL_MS,
  QUOTA_RED_MUTE_AFTER_MS,
  isRunningStatus,
  listToolDescriptors,
  resolveToolDescriptor,
  type PlatformQuota,
  type QuotaPlatform,
  type ToolGroupAgent,
  type ToolGroupState,
} from "@coding-lights/shared";

export interface ReconcileTaskSummary {
  agent: string;
  task_id: string;
  current_status: string;
  isPresence: boolean;
}

export interface ObserveTaskEventInput {
  agent: string;
  taskId: string;
  status: string;
  isPresence: boolean;
  isRemoval?: boolean;
  now?: number;
}

interface DismissState {
  presenceTaskIds: Set<string>;
  sawAbsenceAfterDismiss: boolean;
  quotaSignature: string;
}

interface AgentLifecycleRecord {
  quotaBlockedSinceMs?: number;
  blockedByPlatformQuota: boolean;
  blockedByTaskRateLimit: boolean;
  quotaRecoveredAtMs?: number;
  dismissed?: DismissState;
}

const COMPLETION_RECOVERY_STATUSES = new Set([
  "completed",
  "done",
  "success",
  "waiting_confirm",
]);

const REAL_ACTIVITY_STATUSES = new Set([
  "waiting_input",
  "waiting_approval",
  "waiting_confirm",
  "needs_attention",
  "permission_required",
  "completed",
  "done",
  "success",
  "error",
  "failed",
  "blocked",
  "test_failed",
  "build_failed",
  "hook_failed",
  "adapter_failed",
  "connection_failed",
  "quota_blocked",
  "rate_limit_blocked",
]);

export function canonicalToolGroupAgent(agent: string): ToolGroupAgent | null {
  const canonical = resolveToolDescriptor(agent)?.id;
  return canonical ?? null;
}

function quotaSignatureForAgent(quotas: readonly PlatformQuota[], agent: ToolGroupAgent): string {
  const match = quotas.find((entry) => entry.platform === agent);
  return match ? JSON.stringify(match) : "";
}

function isRealActivityStatus(status: string): boolean {
  const normalized = status.toLowerCase();
  return isRunningStatus(normalized) || REAL_ACTIVITY_STATUSES.has(normalized);
}

export class ToolGroupLifecycleStore {
  private records = new Map<ToolGroupAgent, AgentLifecycleRecord>();

  constructor(
    private clock: () => number = () => Date.now(),
    private muteAfterMs: number = QUOTA_RED_MUTE_AFTER_MS,
    private recoveryBlueTtlMs: number = QUOTA_RECOVERY_BLUE_TTL_MS,
  ) {}

  private ensureRecord(agent: ToolGroupAgent): AgentLifecycleRecord {
    let record = this.records.get(agent);
    if (!record) {
      record = {
        blockedByPlatformQuota: false,
        blockedByTaskRateLimit: false,
      };
      this.records.set(agent, record);
    }
    return record;
  }

  clear(): void {
    this.records.clear();
  }

  setClockForTests(clock: () => number): void {
    this.clock = clock;
  }

  isDismissed(agent: string): boolean {
    const canonical = canonicalToolGroupAgent(agent);
    return canonical ? Boolean(this.records.get(canonical)?.dismissed) : false;
  }

  clearPlatformQuotaTracking(platform: QuotaPlatform): void {
    const record = this.records.get(platform);
    if (!record) return;
    record.blockedByPlatformQuota = false;
    if (!record.blockedByTaskRateLimit) {
      record.quotaBlockedSinceMs = undefined;
    }
    record.quotaRecoveredAtMs = undefined;
  }

  observeTaskEvent(input: ObserveTaskEventInput): boolean {
    const agent = canonicalToolGroupAgent(input.agent);
    if (!agent) return false;
    const now = input.now ?? this.clock();
    const status = String(input.status || "").toLowerCase();
    const record = this.ensureRecord(agent);
    let changed = false;

    if (input.isRemoval) {
      return false;
    }

    if (input.isPresence) {
      if (record.dismissed) {
        if (record.dismissed.sawAbsenceAfterDismiss || !record.dismissed.presenceTaskIds.has(input.taskId)) {
          record.dismissed = undefined;
          changed = true;
        }
      }
      return changed;
    }

    if (status === "rate_limit_blocked") {
      if (record.dismissed) {
        record.dismissed = undefined;
        changed = true;
      }
      if (!record.blockedByTaskRateLimit) {
        record.blockedByTaskRateLimit = true;
        changed = true;
      }
      if (record.quotaBlockedSinceMs === undefined) {
        record.quotaBlockedSinceMs = now;
      }
      if (record.quotaRecoveredAtMs !== undefined) {
        record.quotaRecoveredAtMs = undefined;
        changed = true;
      }
      return changed;
    }

    if (isRealActivityStatus(status)) {
      if (record.dismissed) {
        record.dismissed = undefined;
        changed = true;
      }
      if (record.quotaRecoveredAtMs !== undefined) {
        record.quotaRecoveredAtMs = undefined;
        changed = true;
      }
      if (record.blockedByTaskRateLimit && COMPLETION_RECOVERY_STATUSES.has(status)) {
        record.blockedByTaskRateLimit = false;
        if (!record.blockedByPlatformQuota) {
          record.quotaBlockedSinceMs = undefined;
        }
        changed = true;
      }
    }

    return changed;
  }

  dismiss(
    agent: ToolGroupAgent,
    currentPresenceTaskIds: readonly string[],
    quotas: readonly PlatformQuota[],
    now = this.clock(),
  ): boolean {
    const record = this.ensureRecord(agent);
    const hadRecovery = record.quotaRecoveredAtMs !== undefined;
    const wasDismissed = Boolean(record.dismissed);
    record.quotaRecoveredAtMs = undefined;
    record.blockedByTaskRateLimit = false;
    if (!record.blockedByPlatformQuota) {
      record.quotaBlockedSinceMs = undefined;
    }
    record.dismissed = {
      presenceTaskIds: new Set(currentPresenceTaskIds),
      sawAbsenceAfterDismiss: currentPresenceTaskIds.length === 0,
      quotaSignature: quotaSignatureForAgent(quotas, agent),
    };
    void now;
    return !wasDismissed || hadRecovery;
  }

  ackRecovery(agent: ToolGroupAgent): boolean {
    const record = this.records.get(agent);
    if (!record || record.quotaRecoveredAtMs === undefined) return false;
    record.quotaRecoveredAtMs = undefined;
    return true;
  }

  reconcile(
    tasks: readonly ReconcileTaskSummary[],
    quotas: readonly PlatformQuota[],
    now = this.clock(),
  ): ToolGroupState[] {
    const states: ToolGroupState[] = [];
    for (const {id: agent} of listToolDescriptors()) {
      const record = this.records.get(agent);
      const agentTasks = tasks.filter((task) => canonicalToolGroupAgent(task.agent) === agent);
      const hasPresence = agentTasks.some((task) => task.isPresence);
      const taskRateLimitBlocked = agentTasks.some(
        (task) => task.current_status.toLowerCase() === "rate_limit_blocked",
      );
      const platformQuota = quotas.find((entry) => entry.platform === agent);
      const platformBlocked = platformQuota?.status === "quota_blocked";

      if (!record && !platformBlocked && !taskRateLimitBlocked) {
        continue;
      }
      const current = this.ensureRecord(agent);

      if (current.dismissed && !hasPresence) {
        current.dismissed.sawAbsenceAfterDismiss = true;
      }

      if (platformBlocked) {
        current.blockedByPlatformQuota = true;
        if (current.quotaBlockedSinceMs === undefined) {
          current.quotaBlockedSinceMs = now;
        }
        current.quotaRecoveredAtMs = undefined;
      } else if (current.blockedByPlatformQuota) {
        current.blockedByPlatformQuota = false;
        if (!taskRateLimitBlocked) {
          current.quotaBlockedSinceMs = undefined;
          current.dismissed = undefined;
          current.quotaRecoveredAtMs = now;
        }
      }

      if (taskRateLimitBlocked) {
        current.blockedByTaskRateLimit = true;
        if (current.quotaBlockedSinceMs === undefined) {
          current.quotaBlockedSinceMs = now;
        }
        current.quotaRecoveredAtMs = undefined;
      } else if (current.blockedByTaskRateLimit) {
        current.blockedByTaskRateLimit = false;
        if (!current.blockedByPlatformQuota) {
          current.quotaBlockedSinceMs = undefined;
        }
      }

      if (
        current.quotaRecoveredAtMs !== undefined
        && now - current.quotaRecoveredAtMs >= this.recoveryBlueTtlMs
      ) {
        current.quotaRecoveredAtMs = undefined;
      }

      const currentlyBlocked = platformBlocked || taskRateLimitBlocked;
      const quotaPhase = current.quotaRecoveredAtMs !== undefined
        ? "quota_recovered" as const
        : currentlyBlocked
            && current.quotaBlockedSinceMs !== undefined
            && now - current.quotaBlockedSinceMs >= this.muteAfterMs
          ? "quota_muted" as const
          : undefined;
      const dismissed = current.dismissed ? true : undefined;

      if (dismissed || quotaPhase) {
        states.push({
          agent,
          ...(dismissed ? { dismissed: true } : {}),
          ...(quotaPhase ? { quota_phase: quotaPhase } : {}),
        });
      }
    }
    return states;
  }
}
