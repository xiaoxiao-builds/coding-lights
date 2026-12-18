import { t } from "./language.ts";
import { viewedReply } from "@coding-lights/shared";
import type { NativeJumpResult, PostEventPayload, Project, ResolvedJumpTarget, Task } from "@coding-lights/shared";

export function buildViewedTaskAcknowledgement(
  project: Pick<Project, "project_id" | "project_name" | "repo_path">,
  task: Pick<
    Task,
    | "agent"
    | "task_id"
    | "cwd"
    | "terminal_tty"
    | "platform"
    | "completion_id"
    | "generation"
  >,
  message: string,
): PostEventPayload {
  return {
    project_id: project.project_id,
    project_name: project.project_name,
    agent: task.agent,
    task_id: task.task_id,
    ...viewedReply(task.generation, task.completion_id),
    message,
    cwd: task.cwd ?? project.repo_path ?? "",
    terminal_tty: task.terminal_tty ?? "",
    platform: task.platform === "windows" ? "windows" : "macos",
  };
}

export function jumpSuccessText(target: ResolvedJumpTarget, result: NativeJumpResult): string {
  if (result.actual_precision === "accessibility_required") {
    return t(`请在“系统设置 → 隐私与安全性 → 辅助功能”中允许 Coding Lights，以打开对应 ${target.target_label} 会话。提醒会保留`, `Allow Coding Lights under System Settings → Privacy & Security → Accessibility to open ${target.target_label}. Alert kept.`);
  }
  if (result.actual_precision === "requested" || result.action === "requested_deep_link") {
    return t(`已请求打开对应 ${target.target_label} 会话，确认查看前提醒会保留`, `Opening ${target.target_label}. Alert stays until viewed.`);
  }
  if (result.actual_precision === "window") {
    return t(`已打开 ${target.target_label}，请手动选择对应会话。提醒会保留`, `Select the session in ${target.target_label}. Alert kept.`);
  }
  return t(`已切到 ${target.target_label}`, `Opened ${target.target_label}`);
}

export function jumpFailureText(error: unknown): string {
  const message = typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : "";
  if (message.includes("系统设置") && message.includes("自动化")) return t(message, "Allow terminal access in System Settings → Privacy & Security → Automation.");
  if (message.includes("未找到对应的") || message.includes("没有响应跳转请求")) {
    return t(message, "Can’t reach the terminal or tab.");
  }
  if (message.includes("等待超时")) return t("终端响应超时，请稍后再试", "Terminal timed out. Try again.");
  return t("未能打开对应桌面对话", "Couldn’t open the session");
}
