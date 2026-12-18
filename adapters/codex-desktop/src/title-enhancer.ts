import { sourceHealth, type HealthObserver } from "@coding-lights/platform/enhancer-contract";
import { readCodexConversationPresentations } from "./conversation-metadata.js";
import { CODEX_HOOK_SOURCES, type CodingLightsRuntimeConfig, type ConversationPresentation, type ReconcileTask } from "@coding-lights/shared";
import { readCodexUnreadBinding, loadCodexWatcherRuntimeConfig } from "./watcher-runtime.js";
const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CODEX_OWNED_TASK_SOURCES = new Set([
  ...CODEX_HOOK_SOURCES, "ui_user_ack", "codex_desktop_view_ack",
  "codex-desktop-adapter",
  "codex-cli-adapter",
  "codex_desktop_unread",
]);
interface ConversationPublisherOptions {
  readConfig?: () => Pick<CodingLightsRuntimeConfig, "codexSessionAccessEnabled" | "codexConversationMetadataAccessEnabled">;
  readPresentations?: (ids: Set<string>) => Map<string, ConversationPresentation | null>;
  deliver: (payload: Record<string, unknown>) => Promise<unknown>;
  now?: () => number;
}
const presentationSignature = (value: ConversationPresentation | null | undefined): string => JSON.stringify(
  value ? [value.id, value.title ?? null, value.parent_id ?? null, value.parent_title ?? null, value.relation ?? null] : null,
);
/** Optional labels share the lifecycle GET snapshot but cannot change lifecycle health. */
export function createCodexConversationPublisher(options: ConversationPublisherOptions) {
  let lastReadAt = -Infinity, misses = 0, retryAt = 0;
  const lastAttempt = new Map<string, number>();
  let sequence = 0;
  return async (tasks: readonly ReconcileTask[], revokeOnly = false, onHealth?: HealthObserver): Promise<void> => {
    const eligible = tasks.filter(task => task.agent === "codex-desktop" && task.platform === "macos"
      && !task.terminal_tty && CODEX_THREAD_ID.test(task.task_id)
      && task.client_surface !== "unknown" && CODEX_OWNED_TASK_SOURCES.has(task.source ?? "")
      && /^[0-9a-f]{32}$/u.test(task.generation ?? ""));
    if (!eligible.length) return;
    let failed = false;
    try {
      const config = (options.readConfig ?? loadCodexWatcherRuntimeConfig)();
      const enabled = !revokeOnly && config.codexSessionAccessEnabled && config.codexConversationMetadataAccessEnabled;
      const now = (options.now ?? Date.now)();
      if (enabled && (now < retryAt || now - lastReadAt < 15_000)) return;
      const currentIds = new Set(eligible.map(task => task.task_id));
      for (const id of lastAttempt.keys()) if (!currentIds.has(id)) lastAttempt.delete(id);
      const candidates = enabled ? eligible.sort((a, b) =>
        (lastAttempt.get(a.task_id) ?? -1) - (lastAttempt.get(b.task_id) ?? -1)
        || Number(Boolean(a.conversation?.title)) - Number(Boolean(b.conversation?.title))).slice(0, 32) : eligible;
      let values = new Map<string, ConversationPresentation | null>();
      if (enabled) {
        lastReadAt = now;
        try {
          if (new Set(candidates.map(task => task.task_id)).size === candidates.length) {
            values = (options.readPresentations ?? (ids => readCodexConversationPresentations(ids, {
              enabled: true, readBinding: readCodexUnreadBinding,
            })))(new Set(candidates.map(task => task.task_id)));
          }
        } catch { failed = true; }
        if ([...values.values()].some(value => value !== null)) { misses = 0; retryAt = 0; }
        else { misses = Math.min(4, misses + 1); retryAt = now + Math.min(120_000, 15_000 * 2 ** (misses - 1)); }
      } else { lastAttempt.clear(); lastReadAt = -Infinity; misses = 0; retryAt = 0; }
      let attempted = 0;
      for (const task of candidates) {
        if (enabled && attempted >= 8) break;
        if (enabled) lastAttempt.set(task.task_id, ++sequence);
        if (enabled && !values.has(task.task_id)) continue;
        const value = values.get(task.task_id) ?? null;
        if (presentationSignature(task.conversation) === presentationSignature(value)) continue;
        attempted++;
        try {
          await options.deliver({
            project_id: task.project_id, task_id: task.task_id, agent: "codex-desktop", platform: "macos",
            client_surface: "desktop", source: "codex_desktop_metadata", status: "metadata",
            expected_generation: task.generation, conversation: value,
          });
        } catch { failed = true; }
      }
      sourceHealth("codex.title", failed ? "unavailable" : enabled ? "available" : "disabled", onHealth);
    } catch { sourceHealth("codex.title", "unavailable", onHealth); }
  };
}
