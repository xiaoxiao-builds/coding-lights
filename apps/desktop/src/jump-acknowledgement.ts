import { t } from "./language.ts";

export function jumpFailureText(error: unknown): string {
  const { code, target } = (error && typeof error === "object" ? error : {}) as {
    code?: unknown;
    target?: unknown;
  };
  const name = typeof target === "string" && target.trim() ? target : undefined;
  const terminal = name ?? t("终端", "the terminal");
  const app = name ?? t("目标应用", "the app");
  switch (code) {
    case "unsupported_os":
      return t("桌面跳转目前只支持 macOS", "Desktop navigation requires macOS.");
    case "automation_permission_required":
      return t(
        `请在“系统设置 → 隐私与安全性 → 自动化”中允许 Coding Lights 控制 ${terminal}`,
        `Allow Coding Lights to control ${terminal} in System Settings → Privacy & Security → Automation.`,
      );
    case "terminal_unresponsive":
      return t(`${terminal} 没有响应跳转请求`, `No response from ${terminal}. Try again.`);
    case "terminal_tab_not_found":
      return t(`未找到对应的 ${terminal} 标签页`, `Couldn’t find the matching tab in ${terminal}.`);
    case "app_not_found":
      return t(`未找到 ${app}`, `Couldn’t find ${app}.`);
    case "app_unresponsive":
      return t(`${app} 没有响应激活请求`, `No response from ${app} when activating it.`);
    case "app_activation_failed":
      return t(`无法将 ${app} 切到前台`, `Couldn’t bring ${app} to the foreground.`);
    case "open_failed":
      return t(`无法打开 ${app}`, `Couldn’t open ${app}.`);
    case "timeout":
      return t("桌面跳转超时，请稍后再试", "Opening the session timed out. Try again.");
    case "invalid_tty":
      return t("终端标识无效", "Invalid terminal identifier.");
    case "invalid_session_id":
      return t("会话标识无效", "Invalid session identifier.");
    case "invalid_project_id":
      return t("项目标识无效", "Invalid project identifier.");
    case "invalid_target":
      return t("跳转目标无效", "Invalid navigation target.");
    case "unsupported_app":
      return t("暂不支持跳转到该应用", "Session navigation is unavailable for this app.");
    case "jump_task_aborted":
      return t("桌面跳转意外中断，请重试", "Navigation was interrupted. Try again.");
    default:
      return t("未能打开对应桌面对话", "Couldn’t open the session");
  }
}
