import { BUILTIN_HOSTS } from "./builtin-hosts.ts";
import type { ToolDescriptor } from "./generated/protocol.ts";

const BUILTIN_TOOL_DESCRIPTORS: readonly ToolDescriptor[] = Object.freeze(
  BUILTIN_HOSTS.map((host) =>
    Object.freeze({
      id: host.id,
      display_name: host.display_name,
      short_label: host.short_label,
      rail_label: host.rail_label,
      delegation_label: host.delegation_label,
      thread_kind: host.thread_kind,
      aliases: host.aliases,
      capabilities: host.capabilities,
    }),
  ),
);

const BY_NAME = new Map<string, ToolDescriptor>(
  BUILTIN_TOOL_DESCRIPTORS.flatMap((descriptor) =>
    [descriptor.id, ...descriptor.aliases].map((name) => [name, descriptor] as const),
  ),
);

export function findToolDescriptor(name: string, tools: readonly ToolDescriptor[]): ToolDescriptor | undefined {
  const key = name.trim().toLowerCase();
  return tools.find((tool) => tool.id === key || tool.aliases.includes(key));
}

export function resolveToolDescriptor(name: unknown): ToolDescriptor | undefined {
  return typeof name === "string" ? BY_NAME.get(name.trim().toLowerCase()) : undefined;
}

export function listToolDescriptors(): readonly ToolDescriptor[] {
  return BUILTIN_TOOL_DESCRIPTORS;
}
