/** The daemon accepts generic lifecycle observations only for locally registered tools. */
export interface ToolDescriptor {
  readonly id: string;
  readonly display_name: string;
  readonly short_label: string;
  readonly rail_label: string;
  readonly delegation_label: string;
  readonly thread_kind: "session" | "thread" | "conversation";
  readonly aliases: readonly string[];
  readonly capabilities: readonly string[];
}

const descriptors = new Map<string, ToolDescriptor>();
const byName = new Map<string, ToolDescriptor>();

type ToolRegistration = Omit<ToolDescriptor, "rail_label" | "delegation_label" | "thread_kind">
  & Partial<Pick<ToolDescriptor, "rail_label" | "delegation_label" | "thread_kind">>;

export function isToolId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/u.test(value);
}

const label = (value: unknown): value is string => typeof value === "string" && value.length > 0
  && value.length <= 128 && value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);

export function isToolDescriptor(value: unknown): value is ToolDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const tool = value as Record<string, unknown>;
  return Object.keys(tool).every(key => ["id", "display_name", "short_label", "rail_label", "delegation_label",
    "thread_kind", "aliases", "capabilities"].includes(key))
    && isToolId(tool.id) && [tool.display_name, tool.short_label, tool.rail_label, tool.delegation_label].every(label)
    && (tool.thread_kind === "session" || tool.thread_kind === "thread" || tool.thread_kind === "conversation")
    && Array.isArray(tool.aliases) && tool.aliases.every(isToolId)
    && new Set([tool.id, ...tool.aliases]).size === 1 + tool.aliases.length
    && Array.isArray(tool.capabilities) && tool.capabilities.every(label);
}

export function isToolDescriptorList(value: unknown): value is ToolDescriptor[] {
  if (!Array.isArray(value) || !value.every(isToolDescriptor)) return false;
  const names = value.flatMap(tool => [tool.id, ...tool.aliases]);
  return new Set(names).size === names.length;
}

export function findToolDescriptor(name: string, tools: readonly ToolDescriptor[]): ToolDescriptor | undefined {
  const key = name.trim().toLowerCase();
  return tools.find(tool => tool.id === key || tool.aliases.includes(key));
}

export function registerToolDescriptor(input: ToolRegistration): ToolDescriptor {
  const tool = {
    ...input,
    rail_label: input?.rail_label ?? input?.short_label,
    delegation_label: input?.delegation_label ?? input?.short_label,
    thread_kind: input?.thread_kind ?? "session",
  };
  if (!isToolDescriptor(tool)) throw new Error("Invalid tool descriptor");
  const names = [tool.id, ...tool.aliases];
  if (names.some(name => byName.has(name))) throw new Error("Conflicting tool descriptor");
  const descriptor = Object.freeze({...tool, aliases: Object.freeze([...tool.aliases]), capabilities: Object.freeze([...tool.capabilities])});
  descriptors.set(descriptor.id, descriptor);
  for (const name of names) byName.set(name, descriptor);
  return descriptor;
}

export function resolveToolDescriptor(name: unknown): ToolDescriptor | undefined {
  return typeof name === "string" ? byName.get(name.trim().toLowerCase()) : undefined;
}

export function listToolDescriptors(): readonly ToolDescriptor[] {
  return Object.freeze([...descriptors.values()]);
}

const builtins: ToolRegistration[] = [
  {id: "claude-code", display_name: "Claude Code", short_label: "Claude", thread_kind: "session", aliases: ["claude", "claude-desktop"], capabilities: ["delegation", "presentation"]},
  {id: "codex-desktop", display_name: "Codex", short_label: "Codex", thread_kind: "thread", aliases: ["codex", "codex-cli", "openai-codex"], capabilities: ["delegation", "presentation"]},
  {id: "grok-build", display_name: "Grok Build", short_label: "Grok", delegation_label: "Grok Build", thread_kind: "conversation", aliases: [], capabilities: ["delegation", "presentation"]},
  {id: "antigravity", display_name: "Antigravity", short_label: "Antigravity", rail_label: "Anti", thread_kind: "conversation", aliases: [], capabilities: ["delegation", "presentation"]},
];

// Reviewed producers of tool_lifecycle events. Registration alone never starts a watcher.
const lifecycleTools: readonly ToolRegistration[] = [];

function registerConfiguredTools(): void {
  for (const tool of [...builtins, ...lifecycleTools]) registerToolDescriptor(tool);
}

export function isExtensionTool(name: unknown): boolean {
  const descriptor = resolveToolDescriptor(name);
  return !!descriptor && !builtins.some(tool => tool.id === descriptor.id);
}

export function __resetToolDescriptorsForTests(): void {
  descriptors.clear();
  byName.clear();
  registerConfiguredTools();
}

registerConfiguredTools();
