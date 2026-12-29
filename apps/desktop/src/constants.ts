import { BUILTIN_HOSTS, builtinHostById } from "./builtin-hosts.ts";

export const CLAUDE_UNLINKED_PROJECT_ID = builtinHostById("claude-code")!.unlinked_project_id;
export const CODEX_DESKTOP_UNLINKED_PROJECT_ID = builtinHostById("codex-desktop")!.unlinked_project_id;
export const GROK_BUILD_UNLINKED_PROJECT_ID = builtinHostById("grok-build")!.unlinked_project_id;
export const ANTIGRAVITY_UNLINKED_PROJECT_ID = builtinHostById("antigravity")!.unlinked_project_id;

export const UNLINKED_PROJECT_IDS: ReadonlySet<string> = new Set(
  BUILTIN_HOSTS.map((host) => host.unlinked_project_id),
);

export function isUnlinkedProjectId(projectId: string | null | undefined): boolean {
  return typeof projectId === "string" && UNLINKED_PROJECT_IDS.has(projectId);
}
