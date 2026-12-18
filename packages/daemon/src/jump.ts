import { resolveToolDescriptor, isExtensionTool, type ApiResponse, type ResolvedJumpTarget } from "@coding-lights/shared";
import { planTerminal } from "./adapters/terminal.js";

export interface JumpTarget {
  agent: string;
  cwd?: string;
  terminalTty?: string;
  projectName: string;
  taskId: string;
  projectId?: string;
  clientSurface?: "terminal" | "desktop" | "unknown";
  desktopHostId?: string;
  sidebarProjectId?: string;
  conversationTitle?: string;
}

type Plan = { handle: string; target_label: string };
export type JumpPlanner = (target: JumpTarget, exact: Plan & { planned_precision: "exact_session" },
  window: Plan & { planned_precision: "window" }) => Promise<ApiResponse<ResolvedJumpTarget> | undefined>;

export async function resolveJumpTarget(
  target: JumpTarget,
  handle: string,
  planner: (agent: string) => JumpPlanner | undefined,
): Promise<ApiResponse<ResolvedJumpTarget>> {
  const tool = resolveToolDescriptor(target.agent);
  if (!tool) return {ok: false, error: "Unknown tool"};
  const agent = tool.id;
  const exact = {handle, target_label: tool.display_name, planned_precision: "exact_session" as const};
  const window = {...exact, planned_precision: "window" as const};
  const plan = isExtensionTool(agent) && target.terminalTty
    ? await planTerminal(agent, target, exact)
    : await planner(agent)?.(target, exact, window);
  return plan ?? {ok: false, error: "No live AI coding session target could be resolved"};
}
