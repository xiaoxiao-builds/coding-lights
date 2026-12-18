import { listToolDescriptors, type ToolDescriptor } from "./tool-descriptor.js";

export const quotaPlatforms = ["codex-desktop", "claude-code", "antigravity"] as const;
export type QuotaPlatform = typeof quotaPlatforms[number];
export type PlatformQuotaStatus = "unknown" | "normal" | "quota_limited" | "quota_blocked";

export type ToolGroupAgent = string;
export type ToolQuotaLifecyclePhase = "quota_muted" | "quota_recovered";
export type ToolGroupAction = "dismiss" | "ack_recovery";

export const QUOTA_RED_MUTE_AFTER_MS = 5 * 60_000;
export const QUOTA_RECOVERY_BLUE_TTL_MS = 30 * 60_000;

export interface ToolGroupState {
  agent: ToolGroupAgent;
  dismissed?: true;
  quota_phase?: ToolQuotaLifecyclePhase;
}

export interface ToolGroupActionPayload {
  agent: ToolGroupAgent;
  action: ToolGroupAction;
}

export interface RemainingWindow {
  key: string;
  remaining_percent: number;
  reset_at?: number; // Unix seconds
}

export interface QuotaSample {
  windows: RemainingWindow[];
  blocked?: true;
  additional_limited?: true;
}

export interface PlatformQuota extends QuotaSample {
  platform: QuotaPlatform;
  status: PlatformQuotaStatus;
}

export interface QuotaObservation {
  platform: QuotaPlatform;
  sample?: QuotaSample;
  in_use?: boolean;
  observed_at_ms?: number;
  source_generation?: string;
  clear?: true;
}

const THIRD_PARTY_KEY = /^3p(?:[-_.]|$)/u;

export function primaryQuotaWindows(windows: readonly RemainingWindow[]): readonly RemainingWindow[] {
  return windows.filter(w => !THIRD_PARTY_KEY.test(w.key));
}

export function platformQuotaStatus(sample: QuotaSample): PlatformQuotaStatus {
  const primary = primaryQuotaWindows(sample.windows);
  if (sample.blocked || primary.some(w => w.remaining_percent === 0)) return "quota_blocked";
  if (sample.additional_limited || primary.some(w => w.remaining_percent <= 10)) return "quota_limited";
  return "normal";
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const platformId = (v: unknown): v is QuotaPlatform => quotaPlatforms.some(p => p === v);

function validSample(platform: QuotaPlatform, sample: Record<string, unknown>): boolean {
  if (!Array.isArray(sample.windows) || sample.windows.length > 16
    || [sample.blocked, sample.additional_limited].some(v => v !== undefined && (platform !== "codex-desktop" || v !== true))) return false;
  const keys = new Set<string>();
  return (sample.windows.length > 0 || sample.blocked === true || sample.additional_limited === true)
    && sample.windows.every(w => {
      if (!record(w) || !only(w, ["key", "remaining_percent", "reset_at"]) || typeof w.key !== "string" || keys.has(w.key)) return false;
      keys.add(w.key);
      return (platform === "antigravity" ? w.key.length <= 48 && /^(?:gemini|claude|gpt|3p)(?:[-_.][a-z0-9]{1,16}){0,6}$/u.test(w.key)
        : ["five_hour", "seven_day", ...(platform === "codex-desktop" ? ["spend"] : [])].includes(w.key))
        && typeof w.remaining_percent === "number" && Number.isFinite(w.remaining_percent)
        && w.remaining_percent >= 0 && w.remaining_percent <= 100
        && (w.reset_at === undefined || (typeof w.reset_at === "number" && Number.isSafeInteger(w.reset_at)
          && w.reset_at > 0 && w.reset_at <= 253402300799));
    });
}

export function isQuotaObservation(v: unknown): v is QuotaObservation {
  if (!record(v) || !platformId(v.platform) || !only(v, ["platform", "sample", "in_use", "clear", "observed_at_ms", "source_generation"])) return false;
  if (v.observed_at_ms !== undefined && (typeof v.observed_at_ms !== "number" || !Number.isSafeInteger(v.observed_at_ms)
    || v.observed_at_ms <= 0 || v.observed_at_ms > Date.now() + 5000)) return false;
  if (v.source_generation !== undefined && (v.platform !== "codex-desktop" || typeof v.source_generation !== "string"
    || !/^[a-f0-9]{32}$/u.test(v.source_generation))) return false;
  if (v.clear !== undefined) return v.source_generation === undefined && v.clear === true && v.sample === undefined && v.in_use === undefined;
  if (v.in_use !== undefined && typeof v.in_use !== "boolean") return false;
  return v.sample === undefined ? v.in_use !== undefined
    : record(v.sample) && only(v.sample, ["windows", "blocked", "additional_limited"]) && validSample(v.platform, v.sample);
}

export function isPlatformQuotaList(v: unknown): v is PlatformQuota[] {
  return Array.isArray(v) && v.length <= quotaPlatforms.length && new Set(v.map(q => q?.platform)).size === v.length
    && v.every(q => record(q) && platformId(q.platform) && only(q, ["platform", "status", "windows", "blocked", "additional_limited"])
      && (q.status === "unknown" ? Array.isArray(q.windows) && !q.windows.length && q.blocked === undefined && q.additional_limited === undefined
        : validSample(q.platform, q) && q.status === platformQuotaStatus(q as unknown as QuotaSample)));
}

export function isToolGroupAgent(v: unknown, tools = listToolDescriptors()): v is ToolGroupAgent {
  return tools.some(tool => tool.id === v);
}

export function isToolGroupStateList(v: unknown, tools: readonly ToolDescriptor[] = listToolDescriptors()): v is ToolGroupState[] {
  return Array.isArray(v)
    && v.length <= tools.length
    && new Set(v.map(entry => entry?.agent)).size === v.length
    && v.every(entry => record(entry)
      && isToolGroupAgent(entry.agent, tools)
      && only(entry, ["agent", "dismissed", "quota_phase"])
      && (entry.dismissed === undefined || entry.dismissed === true)
      && (entry.quota_phase === undefined
        || entry.quota_phase === "quota_muted"
        || entry.quota_phase === "quota_recovered")
      && (entry.dismissed === true || entry.quota_phase !== undefined));
}

export function isToolGroupActionPayload(v: unknown): v is ToolGroupActionPayload {
  return record(v)
    && only(v, ["agent", "action"])
    && isToolGroupAgent(v.agent)
    && (v.action === "dismiss" || v.action === "ack_recovery");
}
