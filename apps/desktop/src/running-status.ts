import { t } from "./language.ts";
import type { DiagnosticCode, PlatformQuota, SignalColor } from "./generated/protocol.ts";
import { primaryQuotaWindows } from "./platform-quota.ts";
import { isRunningStatus, statusDisplayText as englishStatus } from "./status.ts";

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

export function issueDetailText(
  status: string,
  message?: string,
  quotaTitle?: string,
  diagnosticCode?: DiagnosticCode,
  tool = t("该工具", "the tool"),
): string {
  switch (diagnosticCode) {
    case "unread_unavailable":
      return t(`${tool} 未读结果识别暂不可用。仍会显示已核实的运行状态和审批请求。`,
        `${tool} unread detection is unavailable. Verified activity and approval requests are still visible.`);
    case "access_unavailable":
      return t(`无法可靠读取 ${tool} 当前任务，请检查本地权限配置。`,
        `Cannot read current ${tool} tasks reliably. Check local permissions.`);
    case "session_switch_capacity":
      return t(`${tool} 当前进程的会话切换次数已达上限，请重启 ${tool} 后继续。`,
        `${tool} reached the session switch limit for this process. Restart ${tool} to continue.`);
    case "autonomous_capacity":
      return t(`${tool} 并行监测已达上限，请结束受影响的会话。如果提示仍在，请先结束全部 ${tool} 活动，再重启 Coding Lights。`,
        `${tool} reached the parallel monitoring limit. Close affected sessions. If the warning persists, stop all ${tool} activity and restart Coding Lights.`);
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
