export type QuotaWindow = "five_hour" | "weekly" | "unknown";

export interface QuotaLimitInfo {
  limited: boolean;
  window: QuotaWindow;
  resetHint?: string;
}

const QUOTA_PATTERNS = [
  /\busage limit\b/i,
  /\blimit reached\b/i,
  /\bapproaching (?:your )?(?:[\w-]+\s+)?limit\b/i,
  /\bnear(?:ing)? (?:your )?(?:[\w-]+\s+)?limit\b/i,
  /\bless than\s+\d+\s*%.*\b(?:remaining|left)\b/i,
  /\b\d+\s*%.*\b(?:remaining|left)\b.*\b(?:usage|quota|limit|allowance|credits?|messages?)\b/i,
  /\b\d+\s*%.*\b(?:usage|quota|limit|allowance|credits?|messages?).*\b(?:remaining|left)\b/i,
  /\b(?:used|consumed)\s+(?:over|more than)\s+\d+\s*%.*\b(?:usage|quota|limit|allowance|credits?|messages?)\b/i,
  /\blow\s+(?:remaining\s+)?(?:usage|quota|allowance|credits?|messages?)\b/i,
  /\brate limit\b/i,
  /\bquota exceeded\b/i,
  /\bexceeded (?:your|the) (?:current )?quota\b/i,
  /\btoo many requests\b/i,
  /\b429\b/,
  /限额|额度|速率限制|请求过多|用量.*达到|达到.*用量|已达到.*限制/,
  /接近.*(?:限额|额度|限制)/,
];

const FIVE_HOUR_PATTERNS = [
  /5[\s-]?hour/i,
  /five[\s-]?hour/i,
  /5\s*小时/,
];

const WEEKLY_PATTERNS = [
  /\bweekly\b/i,
  /\bweek\b/i,
  /每周|本周|周限额|周额度/,
];

const RESET_PATTERNS = [
  /\b(?:resets?|resetting)\s+((?:at|in)\s+[^.;,\n]+)/i,
  /\btry again\s+((?:at|in|after)\s+[^.;,\n]+)/i,
  /(?:重置|恢复|重试).*?(?:于|在|后)\s*([^。；，\n]+)/,
];

export function detectQuotaLimit(input: string): QuotaLimitInfo {
  const text = String(input || "");
  if (!text || !QUOTA_PATTERNS.some((pattern) => pattern.test(text))) {
    return { limited: false, window: "unknown" };
  }

  return {
    limited: true,
    window: quotaWindow(text),
    resetHint: resetHint(text),
  };
}

export function quotaStatusMessage(toolName: string, input: string): string {
  const info = detectQuotaLimit(input);
  const windowText = quotaWindowText(info.window);
  const reset = info.resetHint ? `, ${info.resetHint}` : "";
  return `${toolName} ${windowText} quota limited${reset}`;
}

function quotaWindow(text: string): QuotaWindow {
  if (FIVE_HOUR_PATTERNS.some((pattern) => pattern.test(text))) return "five_hour";
  if (WEEKLY_PATTERNS.some((pattern) => pattern.test(text))) return "weekly";
  return "unknown";
}

function quotaWindowText(window: QuotaWindow): string {
  if (window === "five_hour") return "5-hour";
  if (window === "weekly") return "weekly";
  return "current";
}

function resetHint(text: string): string | undefined {
  for (const pattern of RESET_PATTERNS) {
    const match = text.match(pattern);
    const value = match?.[1]?.trim();
    if (value) return `retry ${value}`;
  }
  return undefined;
}
