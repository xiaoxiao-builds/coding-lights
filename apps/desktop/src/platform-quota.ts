import { BUILTIN_QUOTA_HOSTS } from "./builtin-hosts.ts";
import type { RemainingWindow } from "./generated/protocol.ts";
import { listToolDescriptors } from "./tool-descriptor.ts";

export type QuotaPlatform = "codex-desktop" | "claude-code" | "antigravity";
export const quotaPlatforms: readonly QuotaPlatform[] = Object.freeze(
  BUILTIN_QUOTA_HOSTS.map((host) => host.id as QuotaPlatform),
);

const THIRD_PARTY_KEY = /^3p(?:[-_.]|$)/u;

export function primaryQuotaWindows(windows: readonly RemainingWindow[]): readonly RemainingWindow[] {
  return windows.filter((w) => !THIRD_PARTY_KEY.test(w.key));
}

export function isToolGroupAgent(v: unknown, tools = listToolDescriptors()): v is string {
  return tools.some((tool) => tool.id === v);
}
