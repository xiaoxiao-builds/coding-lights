import {
  ANTIGRAVITY_DESKTOP_UNREAD_SOURCE, ANTIGRAVITY_HOOK_SOURCES, ANTIGRAVITY_METADATA_SOURCE,
  CODEX_HOOK_SOURCES,
} from "@coding-lights/shared";

export function isClaudeCodeAgent(agent: string): boolean {
  return agent === "claude-code" || agent === "claude";
}

export const CLAUDE_HOST_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const CLAUDE_PROCESS_TASK_ID_PATTERN =
  /^claude-cli-process-[1-9][0-9]*-[0-9a-f]{32}$/u;

export const CLAUDE_SEMANTIC_TASK_SOURCES = new Set([
  "claude_code_attention_hook",
  "claude_code_cwd_changed_hook",
  "claude_code_notification_hook",
  "claude_code_post_tool_use_failure_hook",
  "claude_code_post_tool_use_hook",
  "claude_code_session_start_hook",
  "claude_code_stop_failure_hook",
  "claude_code_stop_hook",
  "claude_code_user_prompt_submit_hook",
]);
export const CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES = new Set([
  "claude_code_subagent_start_hook",
  "claude_code_subagent_stop_hook",
  "claude_code_teammate_idle_hook",
]);
export const CLAUDE_HOOK_SOURCES = new Set([
  ...CLAUDE_SEMANTIC_TASK_SOURCES, ...CLAUDE_AUTONOMOUS_LIFECYCLE_SOURCES, "claude_code_session_end_hook",
]);

export const GROK_BUILD_SEMANTIC_TASK_SOURCES = new Set([
  "grok_build_hook_activity",
  "grok_build_hook_attention",
  "grok_build_hook_stop",
  "grok_build_hook_user_prompt_submit",
]);

export const GROK_BUILD_HOOK_SOURCES = new Set([...GROK_BUILD_SEMANTIC_TASK_SOURCES, "grok_build_hook_session_end"]);

export const ANTIGRAVITY_HOOK_SOURCE_SET = new Set<string>(ANTIGRAVITY_HOOK_SOURCES);
export const ANTIGRAVITY_STOP = "antigravity_hook_stop";
export const ANTIGRAVITY_WATCHER = "antigravity_watcher";

// Source ownership is independent of field permissions and of any live daemon state.
const nativeTools: {
  agent: string;
  metadata: string;
  macosWatchers: string[];
  macos: string[];
  crossPlatform: string[];
}[] = [
  {
    agent: "claude-code", metadata: "claude_desktop_metadata",
    macosWatchers: ["claude_code_watcher", "claude_desktop_watcher"],
    macos: [], crossPlatform: [...CLAUDE_HOOK_SOURCES],
  },
  {
    agent: "codex-desktop", metadata: "codex_desktop_metadata",
    macosWatchers: ["codex-desktop-adapter", "codex-cli-adapter"],
    macos: [...CODEX_HOOK_SOURCES, "codex_desktop_unread", "codex_desktop_view_ack", "codex_settings"], crossPlatform: [],
  },
  {
    agent: "grok-build", metadata: "grok_build_metadata",
    macosWatchers: ["grok_build_macos_watcher"],
    macos: [], crossPlatform: [...GROK_BUILD_HOOK_SOURCES, "grok_build_workspace_watcher"],
  },
  {
    agent: "antigravity", metadata: ANTIGRAVITY_METADATA_SOURCE,
    macosWatchers: [ANTIGRAVITY_WATCHER, ANTIGRAVITY_DESKTOP_UNREAD_SOURCE],
    macos: [...ANTIGRAVITY_HOOK_SOURCE_SET], crossPlatform: [],
  },
];

export const CONVERSATION_METADATA_SOURCES = new Set(nativeTools.map(tool => tool.metadata));
export const RECONCILIATION_WATCHER_SOURCES = new Set([
  "windows_platform_watcher", ...nativeTools.flatMap(tool => tool.macosWatchers),
]);
export const NATIVE_EVENT_SOURCES = new Set([
  ...CONVERSATION_METADATA_SOURCES, ...RECONCILIATION_WATCHER_SOURCES,
  ...nativeTools.flatMap(tool => [...tool.macos, ...tool.crossPlatform]),
]);

export function acceptsNativeSource(source: string, agent: string, platform: "macos" | "windows"): boolean {
  if (source === "windows_platform_watcher") return platform === "windows"
    && ["claude-code", "codex-desktop", "grok-build"].includes(agent);
  const tool = nativeTools.find(entry => entry.agent === agent);
  if (!tool) return false;
  return tool.crossPlatform.includes(source) || (platform === "macos"
    && (tool.metadata === source || tool.macosWatchers.includes(source) || tool.macos.includes(source)));
}
