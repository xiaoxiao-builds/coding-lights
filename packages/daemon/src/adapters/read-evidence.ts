import { type ProcessEventPayload, isCompletionStatus, normalizeCompletionId, normalizeEventSource, parseTimestampMs } from "../event-contract.js";
import { type TaskView } from "../state/store.js";
import { type Acknowledgement } from "../state/turn-table.js";
import { isExtensionTool } from "@coding-lights/shared";

// These hooks carry no reply ID. Keep their original stop time separate from
// receipt time, which is used to judge whether a subsequent view is fresh.
export function hookReplyStamp(payload: ProcessEventPayload): string | undefined {
  if (!isCompletionStatus(payload.status) || !payload.timestamp) return;
  if (!(payload.agent === "claude-code" && payload.source === "claude_code_stop_hook")
    && !(payload.agent === "grok-build" && payload.source === "grok_build_hook_stop")) return;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(payload.timestamp)
    && parseTimestampMs(payload.timestamp) > 0) return payload.timestamp;
}

export function isReplayOfViewedResult(
  payload: ProcessEventPayload, acknowledgement: Acknowledgement | undefined, previousTask?: TaskView,
): boolean {
  if (!acknowledgement || !isCompletionStatus(payload.status)
    || acknowledgement.platform !== payload.platform || acknowledgement.projectId !== payload.project_id
    || acknowledgement.agent !== payload.agent || acknowledgement.taskId !== payload.task_id) return false;
  const id = normalizeCompletionId(payload.completion_id);
  if (payload.agent === "codex-desktop" || isExtensionTool(payload.agent)) {
    return !!id && id === acknowledgement.acknowledgedCompletionId
      && (payload.agent === "codex-desktop" || (previousTask?.current_status === "confirmed"
        && previousTask.project_id === payload.project_id && previousTask.platform === payload.platform));
  }
  const stamp = hookReplyStamp(payload);
  return !!stamp && stamp === acknowledgement.replyStamp
    && (!previousTask || previousTask.current_status === "confirmed");
}

export function canBindView(payload: ProcessEventPayload, task: TaskView): boolean {
  return normalizeEventSource(payload.source) !== "codex_desktop_view_ack"
    || (!task.terminal_tty && task.clientSurface !== "unknown");
}

export function canRememberView(payload: ProcessEventPayload): boolean {
  return payload.agent.toLowerCase() !== "codex-desktop" || Boolean(normalizeCompletionId(payload.completion_id));
}

export function observedReplyTime(payload: ProcessEventPayload, task?: TaskView): number | undefined {
  if (payload.agent === "antigravity"
    || (payload.agent === "codex-desktop" && task?.completionId === normalizeCompletionId(payload.completion_id))) return task?.changedAtMs;
  return undefined;
}
