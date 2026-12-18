import { t } from "./language.ts";
import {
  CLAUDE_SESSION_SWITCH_CAPACITY_MESSAGE, CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE,
  CODEX_UNREAD_GUIDANCE, CODEX_ACCESS_GUIDANCE,
  canonicalToolId, isMutedTask, mutedQuotaAgents,
  isRunningStatus,
  primaryQuotaWindows,
  statusDisplayText as englishStatus,
} from "@coding-lights/shared";
import type { PlatformQuota, SignalColor, ToolGroupState } from "@coding-lights/shared";

interface ActivityTask {
  readonly current_status: unknown;
}

interface ActivityProject {
  readonly current_status: unknown;
  readonly tasks: readonly ActivityTask[];
}

const STATUS_DISPLAY: Record<string, string> = {
  // green
  idle: "空闲",
  presence: "已打开",
  running: "运行中",
  confirmed: "已查看",
  // yellow
  completed: "有回复·待查看",
  done: "有回复·待查看",
  success: "有回复·待查看",
  waiting_approval: "等待你授权",
  waiting_input: "等待你回答",
  waiting_confirm: "有回复·待查看",
  needs_attention: "需要关注",
  paused_by_user: "已暂停",
  permission_required: "需要权限",
  quota_limited: "额度接近上限",
  quota_blocked: "额度已用尽",
  rate_limited: "额度受限",
  rate_limit_blocked: "额度受限",
  // red
  error: "执行失败",
  failed: "执行失败",
  blocked: "阻塞",
  test_failed: "测试失败",
  build_failed: "构建失败",
  hook_failed: "Hook 失败",
  adapter_failed: "状态获取失败",
  connection_failed: "连接失败",
};

export function statusDisplayText(status: string) {
  const zh = isRunningStatus(status) ? "运行中" : STATUS_DISPLAY[status.toLowerCase()] ?? status;
  return t(zh, englishStatus(status));
}

export function issueDetailText(status: string, message?: string, quotaTitle?: string): string {
  switch (message) {
    case CODEX_UNREAD_GUIDANCE:
      return t("Codex 未读结果识别暂不可用；有证据的运行和审批状态仍会显示", message);
    case CODEX_ACCESS_GUIDANCE:
      return t("Codex 状态源异常：无法可靠读取当前任务，请检查本地权限配置", message);
    case CLAUDE_SESSION_SWITCH_CAPACITY_MESSAGE:
      return t("Claude 会话切换已达到当前进程的安全上限，请重启 Claude Code 后继续", message);
    case CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE:
      return t("Claude 并行监测证据已达上限，请结束受影响的 Claude 会话；若仍提示，请先结束全部 Claude 活动，再重启 Coding Lights", message);
  }
  // Older native monitors can still supply localized diagnostics.
  const zh = message && /\p{Script=Han}/u.test(message) ? message : undefined;
  switch (status) {
    case "adapter_failed":
      return t(zh ?? "请检查本地权限配置，任务或已读状态可能不完整。", "Check local permissions. Task or read status may be incomplete.");
    case "connection_failed":
      return t(zh ?? "请检查与工具的连接。", "Check the connection to the tool.");
    case "hook_failed":
      return t(zh ?? "请检查工具的 Hook 设置。", "Check the tool’s hook settings.");
    case "quota_blocked":
    case "rate_limit_blocked":
      return quotaTitle || t(zh ?? "请检查工具的用量限制与重置时间。", "Check the tool’s usage limits and reset time.");
    default:
      return t(zh ?? "请切回对应 AI coding 工具查看并处理。", "Check the affected session in the original tool.");
  }
}

export function statusSummaryText(
  _color: SignalColor,
  status: unknown,
): string {
  return typeof status === "string" ? statusDisplayText(status) : "";
}

export function isCodingProjectActive(project: ActivityProject): boolean {
  return isRunningStatus(project.current_status)
    || project.tasks.some((task) => isRunningStatus(task.current_status));
}

export function isPassiveGreenStatus(
  color: SignalColor,
  status: unknown,
  presenceOnly = false,
): boolean {
  return color === "green" && (presenceOnly || !isRunningStatus(status));
}

export const RED_BLINK_DURATION_MS = 5 * 60_000;

export function redIssueKeys(
  projects: readonly {
    readonly project_id: string;
    readonly current_color: SignalColor;
    readonly current_status: string;
    readonly tasks: readonly {
      readonly agent?: string;
      readonly task_id: string;
      readonly current_color: SignalColor;
      readonly current_status: string;
      readonly generation?: string;
    }[];
  }[],
  daemonConnected: boolean,
  backendNotice: string | null = null,
  quotas: readonly PlatformQuota[] = [],
  toolStates: readonly ToolGroupState[] = [],
): string[] {
  const mutedAgents = mutedQuotaAgents(toolStates);
  const keys = quotas
    .filter((q) => q.status === "quota_blocked" && !mutedAgents.has(q.platform))
    .map((q) => "quota:" + q.platform);
  if (!daemonConnected) keys.push("daemon-disconnected");
  if (backendNotice) keys.push(backendNotice);
  for (const project of projects) {
    const redTasks = project.tasks.filter((task) => (
      task.current_color === "red"
      && !isMutedTask(task.current_status, !!task.agent && mutedAgents.has(canonicalToolId(task.agent)))
    ));
    for (const task of redTasks) {
      keys.push(JSON.stringify(["task", project.project_id, task.task_id, task.generation, task.current_status]));
    }
    if (project.current_color === "red" && project.tasks.length === 0) {
      keys.push(JSON.stringify(["project", project.project_id, project.current_status]));
    }
  }
  return [...new Set(keys)].sort();
}

export function observedRedIssues(
  previous: ReadonlyMap<string, number>,
  keys: readonly string[],
  nowMs: number,
): ReadonlyMap<string, number> {
  const next = new Map<string, number>();
  for (const key of keys) next.set(key, previous.get(key) ?? nowMs);
  return next;
}

export function redShouldBlink(
  firstSeen: ReadonlyMap<string, number>,
  keys: readonly string[],
  nowMs: number,
): boolean {
  return keys.some((key) => {
    const seenAtMs = firstSeen.get(key);
    return seenAtMs === undefined || nowMs - seenAtMs < RED_BLINK_DURATION_MS;
  });
}

export function nextRedBlinkExpiryMs(
  firstSeen: ReadonlyMap<string, number>,
  keys: readonly string[],
  nowMs: number,
): number | null {
  const remaining = keys.map((key) => {
    const seenAtMs = firstSeen.get(key);
    return seenAtMs === undefined ? RED_BLINK_DURATION_MS : RED_BLINK_DURATION_MS - (nowMs - seenAtMs);
  }).filter((value) => value > 0);
  return remaining.length > 0 ? Math.min(...remaining) : null;
}

function quotaPercent(value: number): string {
  if (value > 0 && value < 1) return "<1%";
  if (value > 10 && value < 10.5) return ">10%";
  return `${Math.round(value)}%`;
}

function quotaResetTime(seconds: number, includeDate: boolean): string {
  const date = new Date(seconds * 1000);
  const time = date.toLocaleTimeString(t("zh-CN", "en-GB"), {hour: "2-digit", minute: "2-digit", hour12: false});
  return includeDate ? `${date.getMonth() + 1}/${date.getDate()} ${time}` : time;
}

export function quotaBadge(quota: PlatformQuota, nowMs = Date.now()) {
  const primary = primaryQuotaWindows(quota.windows);
  const secondary = quota.windows.filter(w => !primary.includes(w));
  let fiveHour: number | undefined;
  let sevenDay: number | undefined;
  let spend: number | undefined;
  let other: number | undefined;
  const min = (current: number | undefined, value: number) =>
    current === undefined ? value : Math.min(current, value);

  for (const {key, remaining_percent} of primary) {
    if (key === "five_hour" || /[-_]5h$/iu.test(key)) {
      fiveHour = min(fiveHour, remaining_percent);
    } else if (key === "seven_day" || /[-_](?:weekly|7d)$/iu.test(key)) {
      sevenDay = min(sevenDay, remaining_percent);
    } else if (key === "spend") {
      spend = min(spend, remaining_percent);
    } else {
      other = min(other, remaining_percent);
    }
  }

  const remainingLabels: string[] = [];
  if (fiveHour !== undefined) remainingLabels.push(`5h ${quotaPercent(fiveHour)}`);
  if (sevenDay !== undefined) {
    remainingLabels.push(t(`周 ${quotaPercent(sevenDay)}`, `7d ${quotaPercent(sevenDay)}`));
  }
  if (spend !== undefined) remainingLabels.push(t(`消费限额 ${quotaPercent(spend)}`, `Cap ${quotaPercent(spend)}`));
  if (other !== undefined) {
    const shownValues = [fiveHour, sevenDay, spend].filter((value): value is number => value !== undefined);
    if (shownValues.length === 0) {
      remainingLabels.push(t(`剩 ${quotaPercent(other)}`, `${quotaPercent(other)} left`));
    } else if (other < Math.min(...shownValues)) {
      remainingLabels.push(t(`另有 ${quotaPercent(other)}`, `Extra ${quotaPercent(other)}`));
    }
  }
  let secondaryAlert: "exhausted" | "limited" | "normal" | null = null;
  let secondarySummary: string | undefined;
  if (secondary.length > 0) {
    const lowest = secondary.reduce((best, w) => (
      w.remaining_percent < best.remaining_percent
      || (w.remaining_percent === best.remaining_percent && (w.reset_at ?? 0) > (best.reset_at ?? 0))
        ? w
        : best
    ));
    if (lowest.remaining_percent === 0) secondaryAlert = "exhausted";
    else if (lowest.remaining_percent <= 10) secondaryAlert = "limited";
    else secondaryAlert = "normal";
    const period = /[-_]5h$/iu.test(lowest.key) ? "5h" : /[-_](?:weekly|7d)$/iu.test(lowest.key) ? t("周", "7d") : "";
    secondarySummary = `3p${period ? ` ${period}` : ""} ${quotaPercent(lowest.remaining_percent)}`;
  }
  const windowDetails = quota.windows.map(w =>
    t(`${w.key} · 剩 ${w.remaining_percent}% · ${w.reset_at ? quotaResetTime(w.reset_at, true) + " 重置" : "重置时间未知"}`,
      `${w.key} · ${w.remaining_percent}% left · ${w.reset_at ? "Resets " + quotaResetTime(w.reset_at, true) : "Reset unknown"}`)
  );
  const exhausted = primary.filter(w => w.remaining_percent === 0);
  const resets = (exhausted.length ? exhausted : primary).flatMap(w => w.reset_at ? [w.reset_at] : []);
  const latestReset = Math.max(...resets);
  const recovery = quota.status === "quota_blocked"
    ? resets.length ? t("预计 ", "Reset ") + quotaResetTime(latestReset, latestReset * 1000 - nowMs > 86_400_000) + t(" 重置", "") : t("待官方重置", "Awaiting reset") : "";
  const flags = [quota.additional_limited ? t("部分模型受限", "Some limits") : "", recovery].filter(Boolean);
  const remaining = [...remainingLabels, ...(quota.additional_limited ? [t("部分模型受限", "Some limits")] : [])].join(" · ");
  return { label: [remaining, recovery].filter(Boolean).join(" · "), remaining, recovery,
    ...(secondaryAlert ? { secondaryAlert, secondarySummary } : {}),
    title: [...windowDetails, ...flags].join("\n") };
}
