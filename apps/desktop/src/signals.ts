import type { PlatformQuota, ProjectSnapshot, QuotaStatus, SignalColor, ToolGroupState } from "./generated/protocol.ts";
import { aggregateColors, colorPriority, isActionableAttentionStatus, isCompletionStatus, isRunningStatus } from "./status.ts";
import { resolveToolDescriptor } from "./tool-descriptor.ts";

export function statusOrder(status: unknown): number {
  if (isRunningStatus(status)) return 2;
  if (typeof status !== "string") return 0;
  const normalized = status.toLowerCase();
  if (isActionableAttentionStatus(normalized)) return 4;
  if (isCompletionStatus(normalized)) return 3;
  if (normalized === "confirmed") return 1.5;
  if (normalized === "idle" || normalized === "recent") return 1;
  return 0;
}

type Signal = Pick<ProjectSnapshot, "current_color" | "current_status">;

// Consumers may break ties by display name or freshness only after priority agrees.
export function compareSignals(a: Signal, b: Signal): number {
  return colorPriority(b.current_color) - colorPriority(a.current_color)
    || statusOrder(b.current_status) - statusOrder(a.current_status);
}

export function agentGroupQuotaState(
  currentColor: SignalColor,
  currentStatus: string,
  quotaStatus?: QuotaStatus,
  quotaMuted = false,
): { color: SignalColor; status: string } {
  const quotaColor = quotaMuted ? "green" : quotaStatus === "quota_blocked" ? "red"
    : quotaStatus === "quota_limited" ? "yellow" : "green";
  return {
    color: aggregateColors([currentColor, quotaColor]),
    status: quotaStatus && colorPriority(quotaColor) > colorPriority(currentColor)
      ? quotaStatus : currentStatus,
  };
}

export function canonicalToolId(agent: string) {
  return resolveToolDescriptor(agent)?.id ?? agent.trim().toLowerCase();
}

export function mutedQuotaAgents(tools: readonly ToolGroupState[]) {
  return new Set(tools.filter((row) => row.quota_phase === "quota_muted" || row.dismissed)
    .map((row) => canonicalToolId(row.agent)));
}

export function isQuotaStatus(status: string): boolean {
  return ["quota_limited", "quota_blocked", "rate_limited"].includes(status.toLowerCase());
}

export function isMutedTask(status: string | undefined, muted: boolean): boolean {
  return muted && !!status && (status.toLowerCase() === "rate_limit_blocked" || isQuotaStatus(status));
}

// One projection supplies both the aggregate light and the individual bulbs.
// Filtering the signal must not remove a conversation from the user's panel.
export function projectSignals(
  projects: ProjectSnapshot[],
  quotas: PlatformQuota[],
  tools: readonly ToolGroupState[],
) {
  const muted = mutedQuotaAgents(tools);
  const dismissed = new Set(tools.filter((row) => row.dismissed).map((row) => canonicalToolId(row.agent)));
  const visible = !muted.size ? projects : projects.flatMap((project) => {
    const tasks = project.tasks.filter((task) => {
      const agent = canonicalToolId(task.agent);
      return !dismissed.has(agent) && !isMutedTask(task.current_status, muted.has(agent));
    });
    if (tasks.length === project.tasks.length) return [project];
    if (!tasks.length) return [];
    const first = tasks.reduce((a, b) => compareSignals(a, b) <= 0 ? a : b);
    return [{
      ...project,
      tasks,
      current_color: first.current_color,
      current_status: first.current_status,
      last_message: first.last_message,
    }];
  });
  const blocked = quotas.some((q) => q.status === "quota_blocked" && !muted.has(canonicalToolId(q.platform)));
  const colors = projectAndTaskColors(visible);
  if (blocked) colors.push("red");
  return {
    signalProjects: visible,
    colors,
    globalColor: aggregateColors(colors),
    hasAttention: colors.some((color) => color !== "green"),
  };
}

export function visibleBulbColors(
  projectColors: readonly SignalColor[],
  fallbackColor: SignalColor,
  backendUnavailable = false,
  daemonConnected = true,
): ReadonlySet<SignalColor> {
  if (!daemonConnected) return new Set(["red"]);
  const colors = new Set(projectColors.length > 0 ? projectColors : [fallbackColor]);
  if (backendUnavailable) colors.add("red");
  return colors;
}

export function projectAndTaskColors(
  projects: readonly Pick<ProjectSnapshot, "current_color" | "tasks">[],
): SignalColor[] {
  return projects.flatMap((project) => [project.current_color, ...project.tasks.map((task) => task.current_color)]);
}
