import { t } from "./language.ts";
import type { DesktopTask, PanelWindowView, ProjectSnapshot } from "./generated/protocol.ts";
import { isCompletionStatus } from "./status.ts";
import { jumpFailureText } from "./jump-acknowledgement.ts";

export interface OpenSessionResult {
  outcome: "focused" | "stale" | "unavailable";
  target_label?: string;
  actual_precision?: "exact_session" | "window" | "accessibility_required" | "requested";
  action?: string;
  marked_seen: boolean;
}

interface SessionActions {
  windowRole: string;
  jumpInFlightRef: { current: boolean };
  setJumpNotice: (notice: string) => void;
  invoke: (
    command: "open_session",
    args: { opaqueJumpHandle: string; confirmCompletion: boolean },
  ) => Promise<OpenSessionResult>;
  pullPanelView?: () => Promise<PanelWindowView | null>;
  refreshView: () => void;
  isSessionCurrent?: () => boolean;
}

function findRefreshedJumpTask(
  original: DesktopTask,
  view: PanelWindowView | null,
): DesktopTask | undefined {
  if (!view?.projects?.length) return undefined;
  for (const project of view.projects) {
    const matched = project.tasks.find(
      (candidate) => candidate.agent === original.agent && candidate.task_id === original.task_id,
    );
    if (matched) return matched;
  }
  return undefined;
}

function formatOpenSessionSuccess(result: OpenSessionResult, taskStatus?: string): string {
  const label = result.target_label || t("目标应用", "session");
  if (result.actual_precision === "accessibility_required") {
    return t(
      `请在“系统设置 → 隐私与安全性 → 辅助功能”中允许 Coding Lights，以便直达对应 ${label} 会话。黄灯会先保留`,
      `Allow Coding Lights under System Settings → Privacy & Security → Accessibility to open ${label}. Alert kept.`,
    );
  }
  if (result.actual_precision === "requested" || result.action === "requested_deep_link") {
    if (taskStatus === "waiting_approval") {
      return t(
        `已唤起 ${label}，在原工具完成授权后黄灯会自动熄灭`,
        `Opening ${label}. The alert clears after you approve in the app.`,
      );
    }
    if (taskStatus === "waiting_input") {
      return t(
        `已唤起 ${label}，在原工具回复后黄灯会自动熄灭`,
        `Opening ${label}. The alert clears after you answer in the app.`,
      );
    }
    if (taskStatus && isCompletionStatus(taskStatus)) {
      return t(
        `已唤起 ${label}，查看最新回复后黄灯会自动熄灭`,
        `Opening ${label}. The alert clears once you view the reply.`,
      );
    }
    return t(
      `已请求打开 ${label}，提醒暂保留`,
      `Requested ${label}. Alert kept until confirmed.`,
    );
  }
  if (result.actual_precision === "window") {
    return t(
      `已切到 ${label}，请选择对应会话。确认前提醒会保留`,
      `Switched to ${label}. Select the session there — alert kept until confirmed.`,
    );
  }
  const base = t(`已切回 ${label}`, `Switched to ${label}`);
  return result.marked_seen
    ? t(`${base}，该回复已标记为已读`, `${base} · Marked as read`)
    : base;
}

/**
 * Pure single-intent Tauri IPC session jump:
 * Sends ONLY `opaque_jump_handle` + `confirm_completion` to Rust.
 * Rust resolves the target, executes native jump, verifies arrival evidence, and commits read receipts.
 * If the handle became stale right before the click, refreshes once and retries automatically
 * for any host without relaxing completion-acknowledgement safety.
 */
export async function openSession(
  project: ProjectSnapshot,
  selectedTask: DesktopTask | undefined,
  { windowRole, jumpInFlightRef, setJumpNotice, invoke, pullPanelView, refreshView, isSessionCurrent }: SessionActions,
) {
  const stillCurrent = () => (isSessionCurrent ? isSessionCurrent() : true);
  if (windowRole === "browser") {
    setJumpNotice(t("浏览器预览不控制桌面对话", "Preview can’t open desktop sessions"));
    return;
  }
  if (!stillCurrent()) return;
  if (jumpInFlightRef.current) {
    setJumpNotice(t("正在打开对应桌面对话", "Opening session…"));
    return;
  }
  const task = selectedTask ?? project.tasks.find((item) => item.current_color !== "green") ?? project.tasks[0];
  if (!task?.opaque_jump_handle) {
    setJumpNotice(t("未找到可聚焦会话", "Session unavailable"));
    return;
  }
  jumpInFlightRef.current = true;
  setJumpNotice(t("正在打开对应桌面对话", "Opening session…"));
  try {
    let confirmCompletion = Boolean(selectedTask);
    let result = await invoke("open_session", {
      opaqueJumpHandle: task.opaque_jump_handle,
      confirmCompletion,
    });
    if (!stillCurrent()) return;

    let activeTaskStatus = task.current_status;
    let retried = false;
    if (result.outcome === "stale" && pullPanelView) {
      const latestView = await pullPanelView().catch(() => null);
      if (!stillCurrent()) return;
      const freshTask = findRefreshedJumpTask(task, latestView);
      if (freshTask?.opaque_jump_handle && freshTask.opaque_jump_handle !== task.opaque_jump_handle) {
        retried = true;
        activeTaskStatus = freshTask.current_status;
        // Only preserve completion confirmation if the refreshed task still carries the same completion reply.
        confirmCompletion = confirmCompletion
          && isCompletionStatus(task.current_status)
          && isCompletionStatus(freshTask.current_status)
          && (!task.completion_id || task.completion_id === freshTask.completion_id);
        result = await invoke("open_session", {
          opaqueJumpHandle: freshTask.opaque_jump_handle,
          confirmCompletion,
        });
        if (!stillCurrent()) return;
      }
    }

    if (result.outcome === "stale") {
      refreshView();
      setJumpNotice(t("会话已变化，提醒会保留", "Session changed. Alert kept."));
      return;
    }
    if (result.outcome === "unavailable") {
      if (retried) refreshView();
      setJumpNotice(t("未找到可聚焦会话，提醒会保留", "Session unavailable. Alert kept."));
      return;
    }
    setJumpNotice(formatOpenSessionSuccess(result, activeTaskStatus));
    if (result.marked_seen || retried) {
      refreshView();
    }
  } catch (error) {
    if (stillCurrent()) {
      setJumpNotice(jumpFailureText(error));
    }
  } finally {
    jumpInFlightRef.current = false;
  }
}
