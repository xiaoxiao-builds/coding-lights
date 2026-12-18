export const DEFAULT_PORT = 18765;
export const DEFAULT_HOST = "127.0.0.1";
export const DAEMON_BASE_URL = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
export const DAEMON_EVENT_URL = `${DAEMON_BASE_URL}/event`;

export const CODEX_DESKTOP_UNLINKED_PROJECT_ID = "codex-desktop-unlinked";
export const CODEX_UNREAD_UNAVAILABLE = "Codex unread status is unavailable";
export const CODEX_UNREAD_GUIDANCE = "Codex unread detection is unavailable. Verified activity and approval requests are still visible.";
export const CODEX_ACCESS_GUIDANCE = "Cannot read current Codex tasks reliably. Check local permissions.";
export const CLAUDE_SESSION_SWITCH_CAPACITY_MESSAGE =
  "Claude reached the session switch limit for this process. Restart Claude Code to continue.";
export const CLAUDE_AUTONOMOUS_CAPACITY_MESSAGE =
  "Claude reached the parallel monitoring limit. Close affected sessions. If the warning persists, stop all Claude activity and restart Coding Lights.";

export const STALE_GENERATION_CONFLICT_CODE = "stale_generation";
export const STALE_ACKNOWLEDGEMENT_CONFLICT_CODE = "stale_acknowledgement";
export const STALE_AUTHORITATIVE_TERMINATION_CONFLICT_CODE = "stale_authoritative_termination";
export const CURRENT_TASK_CAPACITY_CONFLICT_CODE = "task_capacity_reached";
export const CURRENT_ACKNOWLEDGEMENT_CAPACITY_CONFLICT_CODE = "acknowledgement_capacity_reached";
export const CURRENT_CONVERSATION_METADATA_CAPACITY_CONFLICT_CODE = "conversation_metadata_capacity_reached";

export function isStaleGenerationConflict(
  status: number | null | undefined,
  body?: { code?: unknown } | null,
): boolean {
  if (status !== 409 || !body || typeof body !== "object") return false;
  return (
    body.code === STALE_GENERATION_CONFLICT_CODE
    || body.code === STALE_ACKNOWLEDGEMENT_CONFLICT_CODE
  );
}
