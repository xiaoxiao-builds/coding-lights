import type {
  MainRailItem,
  MainWindowView,
  MonitoringIssue,
  MonitorSource,
  RedactedDiagnostics,
  SignalColor,
  SnapshotVersion,
} from "./generated/protocol.ts";
import { fitRailItems } from "./agent-group-visibility.ts";
import { yellowDetailText } from "./desktop-projection.ts";
import type { CollapsedSignalSummary } from "./desktop-projection.ts";
import { t } from "./language.ts";

export interface EngineViewSubscriptionOptions<T extends { version: SnapshotVersion }> {
  listenVersion: (handler: (version: SnapshotVersion) => void) => Promise<() => void>;
  pull: () => Promise<T | null>;
  onView: (view: T) => void;
  onOffline: () => void;
  onInvalidate?: () => void;
  addFocusListeners?: (onResync: () => void) => () => void;
  pullTimeoutMs?: number;
}

export interface EngineViewSubscription {
  refresh(): void;
  dispose(): void;
}

function revocationEpochOf(version: SnapshotVersion): number {
  return typeof version.revocation_epoch === "number" ? version.revocation_epoch : 0;
}

export function isVersionRegressive(
  applied: SnapshotVersion | null,
  candidate: SnapshotVersion,
): boolean {
  if (applied === null || applied.engine_epoch !== candidate.engine_epoch) {
    return false;
  }
  const candRev = revocationEpochOf(candidate);
  const appRev = revocationEpochOf(applied);
  if (candRev !== appRev) {
    return candRev < appRev;
  }
  return candidate.revision < applied.revision;
}

export function isVersionAlreadyApplied(
  applied: SnapshotVersion | null,
  candidate: SnapshotVersion,
): boolean {
  if (applied === null || applied.engine_epoch !== candidate.engine_epoch) {
    return false;
  }
  const candRev = revocationEpochOf(candidate);
  const appRev = revocationEpochOf(applied);
  if (candRev !== appRev) {
    return candRev < appRev;
  }
  return candidate.revision <= applied.revision;
}

function withPullTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("engine_ipc_pull_timeout"));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Pure Tauri IPC pull-on-version coordinator:
 * - Registers version listener BEFORE initial pull so zero snapshots are missed.
 * - Requires an active subscription before rendering healthy state (retries subscription on focus
 *   after listen failure instead of showing a stale one-shot green snapshot).
 * - Keeps at most 1 in-flight IPC pull with a bounded timeout and coalesces newer target versions.
 * - Rejects regressive revisions within the same `engine_epoch` and discards stale-epoch targets
 *   once a newer epoch snapshot is pulled (prevents cross-epoch pull loops).
 * - Fails closed (`onOffline`) whenever the engine stops, subscription fails, or a pull fails/times out.
 */
export function createEngineViewSubscription<T extends { version: SnapshotVersion }>(
  options: EngineViewSubscriptionOptions<T>,
): EngineViewSubscription {
  const pullTimeoutMs = options.pullTimeoutMs ?? 10_000;
  let disposed = false;
  let subscribed = false;
  let subscribing = false;
  let inFlight = false;
  let pendingPull = false;
  let applied: SnapshotVersion | null = null;
  let target: SnapshotVersion | null = null;
  // Track per-engine_epoch monotonic known version floor (`revocationEpoch` and
  // highest `revision` at that `revocationEpoch`) INDEPENDENTLY of `applied`/`target` and NEVER
  // wiped by `markOffline()`, so post-offline refreshes still reject known-stale healthy green
  // snapshots or pre-revocation snapshots!
  const knownFloors = new Map<string, { revocationEpoch: number; revision: number }>();
  let targetSeq = 0;
  let autoRetrySeq = -1;
  let autoRetryCount = 0;
  const MAX_AUTO_RETRIES = 2;
  let unlisten: (() => void) | undefined;
  let removeFocus: (() => void) | undefined;

  function recordKnownFloor(version: SnapshotVersion) {
    const rev = revocationEpochOf(version);
    const prev = knownFloors.get(version.engine_epoch);
    if (
      prev === undefined
      || rev > prev.revocationEpoch
      || (rev === prev.revocationEpoch && version.revision > prev.revision)
    ) {
      knownFloors.set(version.engine_epoch, { revocationEpoch: rev, revision: version.revision });
      if (knownFloors.size > 64) {
        const oldest = knownFloors.keys().next().value;
        if (oldest !== undefined && oldest !== version.engine_epoch) {
          knownFloors.delete(oldest);
        }
      }
    }
  }

  function markOffline() {
    applied = null;
    target = null;
    autoRetrySeq = -1;
    autoRetryCount = 0;
    options.onOffline();
  }

  function consumeAutoRetry(startedSeq: number): boolean {
    if (target === null) {
      // Manual refresh / focus pull with no active target: never auto-retries.
      return true;
    }
    if (autoRetrySeq !== targetSeq) {
      autoRetrySeq = targetSeq;
      autoRetryCount = 0;
    }
    if (startedSeq === targetSeq) {
      autoRetryCount += 1;
    }
    return autoRetryCount >= MAX_AUTO_RETRIES;
  }

  async function runPull() {
    if (disposed || !subscribed) return;
    if (inFlight) {
      pendingPull = true;
      return;
    }
    inFlight = true;
    pendingPull = false;
    const startedTargetSeq = targetSeq;
    try {
      const view = await withPullTimeout(options.pull(), pullTimeoutMs);
      if (disposed || !subscribed) return;
      if (!view || !view.version || typeof view.version.engine_epoch !== "string") {
        markOffline();
        return;
      }
      const floor = knownFloors.get(view.version.engine_epoch);
      if (floor !== undefined && revocationEpochOf(view.version) < floor.revocationEpoch) {
        // Strict per-epoch monotonic revocation floor: NEVER accept a snapshot from before a
        // revocation epoch already observed for this engine_epoch (bounded auto-retries -> offline).
        if (consumeAutoRetry(startedTargetSeq)) {
          markOffline();
        }
        return;
      }
      if (
        target !== null
        && targetSeq > startedTargetSeq
        && (
          target.engine_epoch !== view.version.engine_epoch
          || revocationEpochOf(view.version) < revocationEpochOf(target)
        )
      ) {
        // Pre-revocation or stale-epoch view: ALWAYS discard and immediately re-pull in finally.
        return;
      }
      const viewRev = revocationEpochOf(view.version);
      const behindFloor =
        floor !== undefined
        && viewRev === floor.revocationEpoch
        && view.version.revision < floor.revision;
      const behindTarget =
        target !== null
        && target.engine_epoch === view.version.engine_epoch
        && viewRev === revocationEpochOf(target)
        && view.version.revision < target.revision;
      if (behindFloor || behindTarget) {
        const maybeColor = "global_color" in view
          ? (view as { global_color?: unknown }).global_color
          : undefined;
        const maybeIssues = "monitoring_issues" in view
          ? (view as { monitoring_issues?: readonly MonitoringIssue[] }).monitoring_issues
          : undefined;
        const isHealthyGreen =
          maybeColor === "green" && (!Array.isArray(maybeIssues) || !hasRedMonitoringIssue(maybeIssues));
        if (isHealthyGreen) {
          // NEVER apply a known-stale healthy green view (whether behind active `target` OR
          // behind `knownFloors` after an offline/focus refresh!). Once auto-retry budget is
          // exhausted, fail closed offline while preserving `knownFloors`.
          if (consumeAutoRetry(startedTargetSeq)) {
            markOffline();
          }
          return;
        }
      }
      if (isVersionRegressive(applied, view.version)) {
        if (behindTarget && consumeAutoRetry(startedTargetSeq)) {
          target = null;
          autoRetrySeq = -1;
          autoRetryCount = 0;
        }
        return;
      }
      applied = view.version;
      recordKnownFloor(view.version);
      // Clear target if satisfied OR if it was a stale-epoch notice queued before this pull started.
      if (target) {
        if (
          isVersionAlreadyApplied(applied, target)
          || (target.engine_epoch !== applied.engine_epoch && targetSeq === startedTargetSeq)
        ) {
          target = null;
          autoRetrySeq = -1;
          autoRetryCount = 0;
        } else if (behindTarget && consumeAutoRetry(startedTargetSeq)) {
          // Non-green fault/attention view will be applied below; stop auto-retrying a stuck
          // target so even continuously advancing behind-target responses stay strictly bounded!
          target = null;
          autoRetrySeq = -1;
          autoRetryCount = 0;
        }
      }
      options.onView(view);
    } catch {
      if (disposed) return;
      markOffline();
    } finally {
      inFlight = false;
      if (
        !disposed
        && subscribed
        && (pendingPull || (target !== null && !isVersionAlreadyApplied(applied, target)))
      ) {
        pendingPull = false;
        void runPull();
      }
    }
  }

  function handleVersionNotice(next: SnapshotVersion) {
    if (disposed || !subscribed || !next || typeof next.engine_epoch !== "string" || typeof next.revision !== "number") {
      return;
    }
    const knownFloor = knownFloors.get(next.engine_epoch);
    if (knownFloor !== undefined && revocationEpochOf(next) < knownFloor.revocationEpoch) {
      return;
    }
    if (isVersionAlreadyApplied(applied, next)) return;
    if (target && isVersionAlreadyApplied(target, next)) return;
    const invalidated =
      (applied !== null && (
        applied.engine_epoch !== next.engine_epoch
        || revocationEpochOf(next) > revocationEpochOf(applied)
      ))
      || (target !== null && (
        target.engine_epoch !== next.engine_epoch
        || revocationEpochOf(next) > revocationEpochOf(target)
      ));
    if (invalidated) {
      applied = null;
      options.onInvalidate?.();
    }
    recordKnownFloor(next);
    target = next;
    targetSeq += 1;
    void runPull();
  }

  function ensureSubscribed() {
    if (disposed || subscribed || subscribing) return;
    subscribing = true;
    void options.listenVersion(handleVersionNotice)
      .then((stop) => {
        subscribing = false;
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
        subscribed = true;
        void runPull();
      })
      .catch(() => {
        subscribing = false;
        subscribed = false;
        if (!disposed) {
          markOffline();
        }
      });
  }

  function refresh() {
    if (disposed) return;
    if (!subscribed) {
      ensureSubscribed();
      return;
    }
    void runPull();
  }

  ensureSubscribed();

  if (options.addFocusListeners) {
    removeFocus = options.addFocusListeners(refresh);
  } else if (typeof window !== "undefined") {
    const onFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      refresh();
    };
    window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onFocus);
    }
    removeFocus = () => {
      window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onFocus);
      }
    };
  }

  return {
    refresh,
    dispose() {
      disposed = true;
      subscribed = false;
      subscribing = false;
      applied = null;
      target = null;
      knownFloors.clear();
      pendingPull = false;
      unlisten?.();
      unlisten = undefined;
      removeFocus?.();
      removeFocus = undefined;
    },
  };
}

interface ToolLabelSource {
  readonly id: string;
  readonly display_name: string;
  readonly aliases: readonly string[];
}

function sourceDisplayName(source: MonitorSource, tools: readonly ToolLabelSource[]): string {
  if (source.kind === "antigravity_attention") {
    return t("Antigravity 审批通道", "Antigravity attention");
  }
  if (source.kind === "external_collector") {
    return source.lane === "windows" ? t("Windows 进程监测", "Windows monitor") : source.lane;
  }
  const canonicalId = source.lane === "claude"
    ? "claude-code"
    : source.lane === "codex"
      ? "codex-desktop"
      : source.lane;
  const hit = tools.find((tool) => tool.id === canonicalId || tool.aliases.includes(source.lane));
  return hit?.display_name ?? source.lane;
}

export function hasRedMonitoringIssue(issues: readonly MonitoringIssue[]): boolean {
  return issues.some((issue) => issue.code !== "awaiting_sample");
}

export function isAwaitingInitialSample(issues: readonly MonitoringIssue[]): boolean {
  return issues.length > 0 && issues.every((issue) => issue.code === "awaiting_sample");
}

export function monitoringIssuesNotice(
  issues: readonly MonitoringIssue[] | undefined,
  tools: readonly ToolLabelSource[] = [],
): string | null {
  if (!issues || issues.length === 0) return null;
  if (isAwaitingInitialSample(issues)) {
    return null;
  }
  const hasCapacity = issues.some((issue) => issue.code === "capacity_limit");
  const degradedLabels = [...new Set(
    issues
      .filter((issue): issue is Extract<MonitoringIssue, { source: MonitorSource }> =>
        issue.code === "collector_stalled" || issue.code === "collector_error")
      .map((issue) => sourceDisplayName(issue.source, tools)),
  )];
  if (hasCapacity && degradedLabels.length === 0) {
    return t(
      "部分会话曾因达到安全上限未能同步，请关闭闲置会话或等待恢复同步。",
      "Some sessions were skipped after hitting the safety limit. Close unused sessions while syncing recovers.",
    );
  }
  if (degradedLabels.length > 0 && hasCapacity) {
    const label = degradedLabels.join(" / ");
    return t(
      `${label} 监测暂时异常，且部分会话曾达上限，请直接检查原工具或关闭闲置会话。`,
      `${label} monitoring is degraded and the session safety limit was reached. Check your tools and close unused sessions.`,
    );
  }
  if (degradedLabels.length > 0) {
    const label = degradedLabels.join(" / ");
    return t(
      `${label} 监测暂时异常，请直接检查原工具或等待自动恢复。`,
      `${label} monitoring is temporarily degraded. Check the original tool while syncing recovers.`,
    );
  }
  return t(
    "部分监测暂不可用，请直接检查原工具或等待恢复同步。",
    "Monitoring is temporarily incomplete. Check your original tools while syncing recovers.",
  );
}

export function effectiveMainWindowIssueNotice(
  view: MainWindowView | null,
  revalidating: boolean,
  lastRedIssues: readonly MonitoringIssue[] | null,
  tools: readonly ToolLabelSource[] = [],
): string | null {
  if (view) {
    return hasRedMonitoringIssue(view.monitoring_issues)
      ? monitoringIssuesNotice(view.monitoring_issues, tools)
      : null;
  }
  if (revalidating && lastRedIssues && hasRedMonitoringIssue(lastRedIssues)) {
    return monitoringIssuesNotice(lastRedIssues, tools);
  }
  return null;
}

export function summarizeMainWindowView(
  view: MainWindowView | null,
  backendNotice: string | null,
  activeCompletionNotice: string | null,
  revalidating = false,
): CollapsedSignalSummary {
  if (backendNotice) {
    return { color: "red", label: t("监测异常", "Offline"), title: backendNotice };
  }
  if (!view && revalidating) {
    return {
      color: "green",
      label: t("同步中…", "Syncing…"),
      title: t("权限变更后正在刷新状态", "Refreshing status after authorization update"),
    };
  }
  if (!view) {
    return {
      color: "red",
      label: t("未连接", "Offline"),
      title: t("监测服务未连接，任务状态暂不可用", "Monitoring is offline. Task status unavailable."),
    };
  }
  if (isAwaitingInitialSample(view.monitoring_issues) && view.global_color === "green") {
    return {
      color: "green",
      label: t("正在连接…", "Connecting…"),
      title: t("正在等待各工具首次状态采样", "Waiting for initial status samples"),
    };
  }
  if (view.red_count > 0 || view.global_color === "red") {
    const count = Math.max(view.red_count, 1);
    return {
      color: "red",
      label: t("异常", "Issue"),
      count,
      title: t(`${count} 个异常或受阻待排查`, `${count} error or blocked item`),
    };
  }
  if (view.yellow_count > 0 || view.global_color === "yellow") {
    const detail = yellowDetailText(view.yellow_count, view.approval_count, view.completed_count);
    return {
      color: "yellow",
      label: view.approval_count > 0 ? t("待处理", "Action") : t("待查看", "Reply"),
      count: Math.max(view.yellow_count, 1),
      title: activeCompletionNotice ?? (detail || t("有对话等你处理", "Waiting for your reply")),
    };
  }
  if (view.running_count > 0) {
    return {
      color: "green",
      label: t("运行中", "Running"),
      count: view.running_count,
      title: t(`${view.running_count} 个项目运行中`, `${view.running_count} active`),
    };
  }
  return {
    color: "green",
    label: t("空闲", "Idle"),
    title: t("当前无待处理任务", "All clear"),
  };
}

export function deriveMainWindowLightState(
  view: MainWindowView | null,
  backendNotice: string | null,
  revalidating: boolean,
): {
  connected: boolean;
  syncing: boolean;
  awaitingInitial: boolean;
  serviceHealthy: boolean;
  activeColors: ReadonlySet<SignalColor>;
  currentRedIssueKeys: readonly string[];
  activeColor: SignalColor;
  shouldBlinkSignal: boolean;
} {
  const connected = view !== null;
  const syncing = !view && revalidating && !backendNotice;
  const awaitingInitial = Boolean(
    view && isAwaitingInitialSample(view.monitoring_issues) && view.global_color === "green" && !backendNotice,
  );
  const serviceHealthy = connected && !backendNotice && !awaitingInitial;
  const activeColors: ReadonlySet<SignalColor> = backendNotice
    ? new Set<SignalColor>(["red"])
    : !view
      ? (syncing ? new Set<SignalColor>() : new Set<SignalColor>(["red"]))
      : awaitingInitial
        ? new Set<SignalColor>()
        : new Set<SignalColor>(view.active_colors.length > 0 ? view.active_colors : [view.global_color]);
  const currentRedIssueKeys = backendNotice || (!connected && !syncing)
    ? ["service:offline"]
    : (view?.red_issue_keys ?? []);
  const activeColor: SignalColor = backendNotice || (!view && !syncing)
    ? "red"
    : (view?.global_color ?? "green");
  const hasActiveAttention = Boolean(view?.has_active_attention);
  const shouldBlinkSignal = Boolean(backendNotice) || (!connected && !syncing) || hasActiveAttention;
  return {
    connected,
    syncing,
    awaitingInitial,
    serviceHealthy,
    activeColors,
    currentRedIssueKeys,
    activeColor,
    shouldBlinkSignal,
  };
}

export function formatMainRailItem(item: MainRailItem): string {
  switch (item.kind) {
    case "attention":
      return `${item.label} ${item.count}`;
    case "quota_recovered":
      return t(`${item.label} 可用`, `${item.label} OK`);
    case "quota_blocked":
      return `${item.label} ${t("用尽", "Out")}`;
    case "quota_limited":
      return `${item.label} ${t("受限", "Low")}`;
    case "quota_percent":
      return `${item.label} ${item.percent}`;
  }
}

export function formatMainRailLabel(
  view: Pick<MainWindowView, "rail_items" | "attention_project_count"> | null,
  fallback: string,
  serviceHealthy: boolean,
): string {
  if (!serviceHealthy || !view || view.rail_items.length === 0) return fallback;
  const formatted = view.rail_items.map(formatMainRailItem);
  const total = view.rail_items[0]?.kind === "attention" ? view.attention_project_count : 0;
  return fitRailItems(formatted, total);
}

export function formatRedactedDiagnosticsText(diag: RedactedDiagnostics): string {
  return JSON.stringify(diag, null, 2);
}
