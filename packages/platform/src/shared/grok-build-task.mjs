const GROK_BUILD_HOOK_TASK_PATTERN = /^grok-build-hook-\S+$/u;
const GROK_BUILD_HOOK_SOURCES = new Set([
  "grok_build_hook_activity",
  "grok_build_hook_attention",
  "grok_build_hook_session_end",
  "grok_build_hook_stop",
  "grok_build_hook_user_prompt_submit",
]);

export function isGrokBuildHookTask(row) {
  if (row.agent !== "grok-build" || typeof row.task_id !== "string"
    || !GROK_BUILD_HOOK_TASK_PATTERN.test(row.task_id)) return false;
  return GROK_BUILD_HOOK_SOURCES.has(row.source)
    || (row.platform === "macos" && row.source === "ui_user_ack" && row.current_status === "confirmed");
}

export function isGrokBuildWorkspace(row) {
  return row.agent === "grok-build" && row.source === "grok_build_workspace_watcher"
    && typeof row.task_id === "string" && /^grok-build-workspace-[0-9a-f]{32}$/u.test(row.task_id)
    && ["idle", "inactive"].includes(row.current_status);
}
