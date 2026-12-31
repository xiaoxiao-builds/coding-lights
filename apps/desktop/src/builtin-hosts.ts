import type { BuiltinHostLane, EventPlatform } from "./generated/protocol.ts";

export type BuiltinHostId = "claude-code" | "codex-desktop" | "grok-build" | "antigravity";
export type BuiltinHostQuotaStrategy = "network" | "status_line" | "cli_status_line";

export interface BuiltinHostQuotaSpec {
  readonly strategy: BuiltinHostQuotaStrategy;
  readonly order: number;
}

export interface BuiltinHostDefinition {
  readonly id: BuiltinHostId;
  readonly lane: BuiltinHostLane;
  readonly display_name: string;
  readonly setup_display_name: string;
  readonly short_label: string;
  readonly rail_label: string;
  readonly delegation_label: string;
  readonly thread_kind: "session" | "thread" | "conversation";
  readonly aliases: readonly string[];
  readonly capabilities: readonly string[];
  readonly platforms: readonly EventPlatform[];
  readonly unlinked_project_id: string;
  readonly setup_order: number;
  readonly quota?: BuiltinHostQuotaSpec;
}

/**
 * Presentation metadata for built-in hosts used by the desktop UI.
 * Protocol validation, watcher leases, and runtime config live in Rust (`crates/core`, `crates/os-lite`).
 */
export const BUILTIN_HOSTS: readonly BuiltinHostDefinition[] = Object.freeze([
  Object.freeze({
    id: "claude-code",
    lane: "claude",
    display_name: "Claude Code",
    setup_display_name: "Claude Code",
    short_label: "Claude",
    rail_label: "Claude",
    delegation_label: "Claude",
    thread_kind: "session",
    aliases: Object.freeze(["claude", "claude-desktop"]),
    capabilities: Object.freeze(["delegation", "presentation"]),
    platforms: Object.freeze(["macos", "windows"] as const),
    unlinked_project_id: "claude-code-unlinked",
    setup_order: 0,
    quota: Object.freeze({
      strategy: "status_line" as const,
      order: 1,
    }),
  }),
  Object.freeze({
    id: "codex-desktop",
    lane: "codex",
    display_name: "Codex",
    setup_display_name: "Codex",
    short_label: "Codex",
    rail_label: "Codex",
    delegation_label: "Codex",
    thread_kind: "thread",
    aliases: Object.freeze(["codex", "codex-cli", "openai-codex"]),
    capabilities: Object.freeze(["delegation", "presentation"]),
    platforms: Object.freeze(["macos", "windows"] as const),
    unlinked_project_id: "codex-desktop-unlinked",
    setup_order: 1,
    quota: Object.freeze({
      strategy: "network" as const,
      order: 0,
    }),
  }),
  Object.freeze({
    id: "grok-build",
    lane: "grok-build",
    display_name: "Grok Build",
    setup_display_name: "Cursor / Grok Build",
    short_label: "Grok",
    rail_label: "Grok",
    delegation_label: "Grok Build",
    thread_kind: "conversation",
    aliases: Object.freeze([]),
    capabilities: Object.freeze(["delegation", "presentation"]),
    platforms: Object.freeze(["macos", "windows"] as const),
    unlinked_project_id: "grok-build-unlinked",
    setup_order: 3,
  }),
  Object.freeze({
    id: "antigravity",
    lane: "antigravity",
    display_name: "Antigravity",
    setup_display_name: "Antigravity",
    short_label: "Antigravity",
    rail_label: "Anti",
    delegation_label: "Antigravity",
    thread_kind: "conversation",
    aliases: Object.freeze([]),
    capabilities: Object.freeze(["delegation", "presentation"]),
    platforms: Object.freeze(["macos"] as const),
    unlinked_project_id: "antigravity-unlinked",
    setup_order: 2,
    quota: Object.freeze({
      strategy: "cli_status_line" as const,
      order: 2,
    }),
  }),
]);

const BY_ID = new Map<string, BuiltinHostDefinition>(
  BUILTIN_HOSTS.map((host) => [host.id, host]),
);
const BY_LANE = new Map<string, BuiltinHostDefinition>(
  BUILTIN_HOSTS.map((host) => [host.lane, host]),
);

/** Managed host lanes in Connection Settings display order. */
export const BUILTIN_HOST_LANES: readonly BuiltinHostLane[] = Object.freeze(
  [...BUILTIN_HOSTS]
    .sort((left, right) => left.setup_order - right.setup_order)
    .map((host) => host.lane),
);

/** Quota-capable built-in hosts in canonical snapshot order. */
export const BUILTIN_QUOTA_HOSTS: readonly (BuiltinHostDefinition & { readonly quota: BuiltinHostQuotaSpec })[] = Object.freeze(
  BUILTIN_HOSTS
    .filter((host): host is BuiltinHostDefinition & { readonly quota: BuiltinHostQuotaSpec } => host.quota !== undefined)
    .sort((left, right) => left.quota.order - right.quota.order),
);

export function builtinHostById(id: unknown): BuiltinHostDefinition | undefined {
  return typeof id === "string" ? BY_ID.get(id) : undefined;
}

export function builtinHostByLane(lane: unknown): BuiltinHostDefinition | undefined {
  return typeof lane === "string" ? BY_LANE.get(lane) : undefined;
}
