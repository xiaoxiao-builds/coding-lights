import { t } from "../../language.ts";
import {
  errorText,
  hostDisplayName,
  type ConnectionAction,
  type ConnectionCode,
  type ConnectionNotice,
  type ConnectionPreview,
  type LiveHostSignal,
  type LiveSignalSummary,
  type ManagedHost,
  type SetupStatus,
} from "../../setup-connections.ts";

export type PreviewLight = "green" | "yellow" | "red";

export interface ConnectionDialogState {
  id: number;
  action: ConnectionAction;
  host: ManagedHost | null;
  preview: ConnectionPreview | null;
  loadingPreview: boolean;
  applying: boolean;
  error: string | null;
  recoveryNotice: string | null;
}

export interface ScopedBackendHealth {
  sessionKey: string | null;
  status: string;
  seq: number;
}

export function sameSetupStatus(
  a: SetupStatus | null | undefined,
  b: SetupStatus | null | undefined,
): boolean {
  if (!a || !b) return false;
  const aCustom = a.custom_connectors ?? [];
  const bCustom = b.custom_connectors ?? [];
  return a.state === b.state
    && a.bundled_app === b.bundled_app
    && a.detail === b.detail
    && a.enabled_hosts.length === b.enabled_hosts.length
    && a.enabled_hosts.every((host, index) => host === b.enabled_hosts[index])
    && aCustom.length === bCustom.length
    && aCustom.every((item, index) => item.id === bCustom[index]?.id && item.name === bCustom[index]?.name);
}

export const ROUTINE_PLAN_CODES = new Set<ConnectionCode>([
  "install_hooks",
  "enable_local_metadata",
  "uninstall_all_hooks",
  "disconnect_host_hooks",
  "check_other_hosts",
  "remove_unused_helper",
]);

export function dialogHeadingFor(
  action: ConnectionAction,
  host: ManagedHost | null,
  isRecovery: boolean,
): string {
  if (isRecovery) {
    return t("恢复上次中断的操作", "Restore interrupted setup");
  }
  if (action === "prepare_uninstall") {
    return t("卸载前清理", "Clean up before uninstalling");
  }
  const name = host ? hostDisplayName(host) : "";
  if (action === "connect") return t(`连接 ${name}`, `Connect ${name}`);
  if (action === "repair") return t(`修复 ${name}`, `Repair ${name}`);
  if (action === "enable_quota") return t(`开启 ${name} 用量额度`, `Enable ${name} quota`);
  if (action === "disable_quota") return t(`关闭 ${name} 用量额度`, `Disable ${name} quota`);
  return t(`断开 ${name}`, `Disconnect ${name}`);
}

export function dialogLeadFor(
  action: ConnectionAction,
  host: ManagedHost | null,
  isRecovery: boolean,
  enablesLocalMetadata = action === "connect",
): string | null {
  if (isRecovery) return null;
  if (action === "connect" || action === "repair") {
    if (!enablesLocalMetadata) {
      return t(
        "重新校验并修复该工具的 Coding Lights 本地连接项，保留你当前的本机读取权限与用量额度开关，不会重新开启已关闭的权限，也不会改动其他原有设置。",
        "Re-verifies Coding Lights’s local settings while keeping your current local-read and quota preferences untouched—never re-enabling disabled permissions or modifying other settings.",
      );
    }
    const repairPrefixZh = action === "repair"
      ? "将重建该工具的 Coding Lights 本地连接与默认本机读取权限（用量额度保持关闭）："
      : "";
    const repairPrefixEn = action === "repair"
      ? "Rebuilds Coding Lights’s local connection and default local-read settings (with quota reset to off): "
      : "";
    if (host === "codex") {
      return t(
        `${repairPrefixZh}只写入 Coding Lights 所需的本地连接项，并开启本机只读的会话标题与已读同步（仅在内存中读取 ~/.codex/auth.json 的账号标识做本地哈希以匹配你的会话）；不保存或上传凭证，不读取提示词或源码，不联网，不影响原有其他配置。`,
        `${repairPrefixEn}adds only Coding Lights’s local hook and local-only titles/read status (reads ~/.codex/auth.json in memory only to locally hash your account ID and scope sessions). Never stores or uploads credentials, never reads prompts or source code, stays offline, and leaves other settings untouched.`,
      );
    }
    if (host === "antigravity") {
      return t(
        `${repairPrefixZh}只写入 Coding Lights 所需的本地连接项，并开启本机只读的对话数据库状态、标题与已读同步；不留存提示词或源码，不联网，不影响原有其他配置。`,
        `${repairPrefixEn}adds only Coding Lights’s local hook and local read-only conversation database status, titles, and read sync. Never retains prompts or source code, stays offline, and leaves other settings untouched.`,
      );
    }
    return t(
      `${repairPrefixZh}只写入 Coding Lights 所需的本地连接项，并开启本机只读的会话标题与已读同步；不读取提示词或源码，不联网，不影响原有其他配置。`,
      `${repairPrefixEn}adds only Coding Lights’s local hook and local-only titles/read status. Never reads prompts or source code, stays offline, and leaves other settings untouched.`,
    );
  }
  if (action === "disconnect") {
    return t(
      "仅移除 Coding Lights 在该工具中添加的连接项并停止同步，你的其他设置保持不变。",
      "Removes only Coding Lights’s entries for this tool and stops monitoring it. Your other settings stay untouched.",
    );
  }
  if (action === "prepare_uninstall") {
    return t(
      "停止桌面状态灯、撤销开机自启，并清理所有已连接工具的 Coding Lights 设置，完成后即可安全将应用拖入废纸篓。",
      "Stops monitoring, disables launch at login, and removes Coding Lights settings from all connected tools so you can safely move the app to Trash.",
    );
  }
  return null;
}

export function confirmButtonLabelFor(
  action: ConnectionAction,
  isRecovery: boolean,
): string {
  if (isRecovery) return t("恢复中断前的状态", "Restore prior state");
  if (action === "prepare_uninstall") return t("确认清理并停止", "Clean up & stop");
  if (action === "disconnect") return t("确认断开", "Disconnect");
  if (action === "repair") return t("确认修复", "Apply repair");
  if (action === "enable_quota") return t("确认开启", "Enable quota");
  if (action === "disable_quota") return t("确认关闭", "Disable quota");
  return t("确认连接", "Confirm & connect");
}

export function formatTargetFile(file: string): { label: string; path: string } {
  const known: Record<string, [string, string, string]> = {
    "~/.claude/settings.json": ["Claude Code 设置", "Claude Code settings", "~/.claude/settings.json"],
    "~/.codex/hooks.json": ["Codex 设置", "Codex settings", "~/.codex/hooks.json"],
    "~/.gemini/config/hooks.json": ["Antigravity 设置", "Antigravity settings", "~/.gemini/config/hooks.json"],
    "~/.gemini/antigravity-cli/settings.json": [
      "Antigravity CLI 设置",
      "Antigravity CLI settings",
      "~/.gemini/antigravity-cli/settings.json",
    ],
    "~/.cursor/hooks.json": ["Cursor / Grok Build 设置", "Cursor / Grok Build settings", "~/.cursor/hooks.json"],
    "<support>/connections.json": ["连接配置", "Connections config", "Coding Lights/connections.json"],
    "<support>/runtime.json": ["本机能力配置", "Local capabilities", "Coding Lights/runtime.json"],
    "<support>/native-hook-bin/coding-lights-native-helper": [
      "本地连接组件",
      "Local helper",
      "Coding Lights/native-hook-bin/coding-lights-native-helper",
    ],
    "<support>/connection-transactions/": [
      "回滚备份",
      "Rollback backup",
      "Coding Lights/connection-transactions/",
    ],
  };
  const hit = known[file];
  if (hit) {
    return { label: t(hit[0], hit[1]), path: hit[2] };
  }
  return {
    label: t("本机配置文件", "Local settings file"),
    path: file.replace(/^<support>\//, "Coding Lights/"),
  };
}

export function localizeSetupDetail(detail: string): string {
  const lower = detail.toLowerCase();
  if (lower.includes("bundled application runtime") || lower.includes("runtime is missing")) {
    return t(
      "应用内置运行组件不完整，请重新下载并拖入「应用程序」文件夹。",
      "App components appear incomplete. Reinstall Coding Lights into your Applications folder.",
    );
  }
  if (lower.includes("setup status unavailable")) {
    return t(
      "暂时无法读取当前连接状态，请点击「重新检查」或重启应用。",
      "Couldn’t read the current setup status. Click Re-check or reopen the app.",
    );
  }
  if (lower.includes("permission") || lower.includes("owner") || lower.includes("symlink") || lower.includes("mode")) {
    return t(
      "部分配置目录或文件的访问权限异常，暂时无法安全读取。请检查系统目录权限后点击「重新检查」。",
      "Some settings folders or files have unexpected permissions and can’t be read safely. Check folder permissions, then click Re-check.",
    );
  }
  if (
    lower.includes("json")
    || lower.includes("corrupt")
    || lower.includes("schema")
    || lower.includes("parse")
    || lower.includes("enabled_hosts")
    || lower.includes("invalid")
  ) {
    return t(
      "本地连接配置文件格式已损坏，点击下方「修复」即可重新生成。",
      "Local connection settings are damaged. Click Repair below to rebuild them cleanly.",
    );
  }
  return t(
    "检测到本地配置或运行环境异常，请点击下方「修复」或「重新检查」。",
    "Local settings or app files couldn’t be verified. Try Repair or Re-check below.",
  );
}

export function formatConnectionNotice(notice: ConnectionNotice): string {
  const name = notice.host ? hostDisplayName(notice.host) : "";
  switch (notice.code) {
    case "recover_interrupted":
      return t(
        "上次连接意外中断了。这次会先恢复到中断前的状态，完成后再重新预览。",
        "The previous update was interrupted. Confirm to restore the prior state, then preview again.",
      );
    case "replace_invalid_authorization":
      return t(
        "清理损坏的旧设置，只保留你这次明确选择的工具。",
        "Replace damaged settings and enable only the tool you confirm now.",
      );
    case "replace_invalid_runtime_config":
      return t(
        "清理损坏的本机能力配置并恢复默认状态。",
        "Replace invalid local capability config with clean defaults.",
      );
    case "update_helper_with_backup":
      return t(
        "将本地支持组件更新到当前版本，更新前自动保留备份以便恢复。",
        "Update the local support component to this version while keeping a backup to roll back if needed.",
      );
    case "install_hooks":
      return t(
        "安全启用 Coding Lights 本地连接组件，只写入本应用所需配置，不影响你原有的其他设置。",
        "Enable Coding Lights safely while leaving all of your other settings untouched.",
      );
    case "enable_local_metadata":
      return t(
        "同时开启本机只读的会话标题与已读同步（不读取提示词和源码，不联网）。",
        "Also enables local-only conversation titles and read status (no prompts, source code, or network).",
      );
    case "codex_trust_required":
      return t(
        "连接后，请在 Codex 的「Settings → Hooks」（或对话框输入 /hooks）点一次信任。出于安全考虑，这一步由你在 Codex 中亲自确认。",
        "After connecting, open Codex Settings → Hooks (or run /hooks) and trust Coding Lights. Only you can grant trust inside Codex.",
      );
    case "uninstall_all_hooks":
      return t(
        "停止桌面状态灯，并移除所有已连接工具的 Coding Lights 设置。",
        "Stop monitoring and remove Coding Lights settings from all connected tools.",
      );
    case "disable_custom_connectors":
      return t(
        "移至废纸篓前，请先通过 connect 工具禁用已启用的其他 AI 连接器。",
        "Disable enabled custom connectors via the connect CLI before moving Coding Lights to Trash.",
      );
    case "disconnect_host_hooks":
      return t(
        "只移除这个工具里由 Coding Lights 添加的连接设置，保留你的其他原有配置。",
        "Remove only Coding Lights settings from this tool and leave your other settings untouched.",
      );
    case "check_other_hosts":
      return t(
        "检查其他工具是否存在残留引用（不修改）。",
        "Check other tools for remaining references without changing them.",
      );
    case "remove_unused_helper":
      return t(
        "如果没有其他连接仍在使用，一并清理本地支持组件。",
        "Remove the shared support component if nothing else still needs it.",
      );
    case "enable_host_quota":
      if (notice.host === "codex") {
        return t(
          "允许使用本机已登录的 Codex 凭证向 OpenAI 查询当前用量额度（不修改 Codex hooks）。",
          "Use your local Codex sign-in to query OpenAI usage quota (does not modify Codex hooks).",
        );
      }
      return t(
        `通过 ${name} 的 statusLine 读取本机用量额度（如果你已自定义 statusLine，将原样保留）。`,
        `Read ${name} usage via local statusLine (any custom statusLine is kept untouched).`,
      );
    case "disable_host_quota":
      if (notice.host === "codex") {
        return t(
          "关闭 Codex 用量额度显示，并停止向 OpenAI 查询用量。",
          "Disable Codex quota display and stop querying OpenAI usage.",
        );
      }
      return t(
        `关闭 ${name} 用量额度显示，并移除 Coding Lights 添加的 statusLine（保留普通连接和你的自定义设置）。`,
        `Disable ${name} quota display and remove Coding Lights’s statusLine (keeps hooks and custom settings).`,
      );
    case "custom_status_line_preserved":
      return t(
        `检测到你已配置自定义 ${name} statusLine，开启后不会覆盖你的原有配置。`,
        `Detected your existing custom ${name} statusLine — it will be kept untouched.`,
      );
    case "conflicting_host_hooks":
      return t(
        `${name} 的设置文件里存在无法自动合并的内容，请先打开检查后再试。`,
        `${name}’s settings file has a conflict. Please review it and try again.`,
      );
    case "conflicting_antigravity_cli_status_line":
      return t(
        "Antigravity CLI 的 statusLine 配置存在冲突，请先检查后再试。",
        "Antigravity CLI statusLine settings have a conflict. Please review before retrying.",
      );
    case "missing_codex_receipt":
      return t(
        "找不到当初连接 Codex 时的备份记录。为避免误删你的其他设置，已暂停自动清除。",
        "The original Codex setup backup is missing, so automatic removal was paused to protect your other settings.",
      );
    case "review_host_hooks":
      if (notice.host === "codex") {
        return t(
          "Codex 的连接设置或原始备份记录不匹配，已保留备份，请检查后重试。",
          "Codex settings didn’t match the original backup record. Backups were kept—please review and retry.",
        );
      }
      return t(
        `${name} 里有部分设置需要手动检查后重试，备份已保留。`,
        `Some ${name} settings need manual review before retrying. Backups were kept.`,
      );
    case "review_antigravity_cli_status_line":
      return t(
        "Antigravity CLI 的 statusLine 配置需手动检查后重试，备份已保留。",
        "Review Antigravity CLI statusLine settings and retry. Backups were kept.",
      );
    case "remove_login_item_manually":
      return t(
        "请前往「系统设置 → 通用 → 登录项」中移除 Coding Lights。",
        "Remove Coding Lights from System Settings → General → Login Items.",
      );
    case "monitoring_not_confirmed_stopped":
      return t(
        "尚未确认后台同步已完全停止，请在退出前先检查一下状态。",
        "Couldn’t confirm monitoring has stopped yet. Please check before quitting.",
      );
    case "review_helper_references":
      return t(
        "检测到电脑上可能还有其他位置在使用支持组件，移至废纸篓前请先核对。",
        "Another tool may still reference the support component. Please check before moving the app to Trash.",
      );
    case "helper_verification_failed":
      return t(
        "支持组件校验未通过，请检查残留设置后重试清理。",
        "Support component check failed. Review remaining settings and try cleaning up again.",
      );
    case "host_settings_changed_during_removal":
      return t(
        "清理过程中工具设置发生了变化，请重新预览后再试。",
        "Tool settings changed during cleanup. Please preview again.",
      );
    case "hooks_installed":
      return t("已连接并通过检查，现在照常使用原工具即可。", "Connected and verified. Use your tool as usual.");
    case "host_disconnected":
      return t("已断开连接。", "Disconnected.");
    case "authorization_revoked_review_hooks":
      return t("已停止连接，还有部分设置项需要你顺手检查。", "Connection stopped. A few settings need a quick manual check.");
    case "host_quota_enabled":
      return t(`已开启 ${name} 用量额度显示。`, `${name} quota display enabled.`);
    case "host_quota_disabled":
      return t(`已关闭 ${name} 用量额度显示。`, `${name} quota display disabled.`);
    case "interrupted_rolled_back":
      return t(
        "已恢复到上次中断前的状态，点击「重新预览」即可继续。",
        "Restored to before the interruption. Click Preview again to continue.",
      );
    case "unsafe_paths":
      return t(
        "部分文件或文件夹权限异常，暂时无法安全修改，请检查后重试。",
        "File permissions or folder locations couldn’t be verified safely. Please check and try again.",
      );
    case "files_or_confirmation_changed":
      return t(
        "设置文件刚刚有变化，或这次确认已超时，请点击「重新预览」刷新。",
        "Settings changed or this confirmation expired. Click Preview again to refresh.",
      );
    case "settings_changed_or_unclear":
      return t(
        "设置文件刚刚有变动，为了安全起见本次操作已取消，原有备份已保留。",
        "Settings changed unexpectedly, so the update was cancelled safely and backups were kept.",
      );
    case "helper_integrity_failed":
      return t(
        "应用组件完整性校验未通过，建议重新下载并移入「应用程序」。",
        "App component check failed. Please reinstall Coding Lights in Applications.",
      );
    case "move_off_dmg":
      return t(
        "请先将应用拖进「应用程序」文件夹，再从那里打开进行设置。",
        "Move Coding Lights into your Applications folder before setting up.",
      );
    case "unsupported_platform":
      return t("应用内连接管理当前仅支持 macOS 桌面版。", "In-app connection setup is currently available on macOS.");
    case "operation_interrupted":
      return t("操作意外中断，请重试。", "Operation was interrupted. Please try again.");
    case "connect_host_before_quota":
      return t("请先连接这个工具，再调整用量额度开关。", "Connect this tool before changing quota settings.");
    case "unsupported_quota_host":
      return t("该工具暂不需要单独开启用量额度。", "Quota display is not available for this tool.");
    case "invalid_connections_config":
      return t("本地连接配置文件损坏，请点击「修复」或「卸载清理」。", "Local connection config is damaged. Preview a repair or cleanup.");
    case "invalid_runtime_config":
      return t("本机能力配置文件损坏，请点击「修复」或「卸载清理」。", "Local capability config is damaged. Preview a repair or cleanup.");
    case "login_item_installed_app_only":
      return t("仅从已安装的应用打开时可设置开机自启。", "Launch at login is only available from the installed app.");
    case "login_item_requires_macos_13":
      return t("开机自启需要 macOS 13 及以上系统。", "Launch at login requires macOS 13 or later.");
    case "login_item_enable_failed":
      return t("未能开启开机自启，请检查「系统设置 → 登录项」。", "Could not enable launch at login. Check System Settings → Login Items.");
    case "login_item_disable_failed":
      return t("未能关闭开机自启，请检查「系统设置 → 登录项」。", "Could not disable launch at login. Check System Settings → Login Items.");
    case "use_setup_window":
    case "use_prepare_uninstall":
    case "invalid_host_for_action":
      return t("操作请求无效，请重新打开设置窗口重试。", "Invalid setup request. Reopen Connection Settings and try again.");
  }
}

export function formatConnectionError(error: unknown, fallback: string): string {
  const raw = errorText(error, "");
  if (!raw) return fallback;
  const formatted = formatConnectionNotice({ code: raw as ConnectionCode });
  return formatted ?? fallback;
}

export function hostLiveSubtitle(
  host: ManagedHost,
  authorized: boolean,
  needsRepair: boolean,
  liveSignal: LiveSignalSummary | null,
  liveOffline = false,
): { dot: "green" | "yellow" | "red" | "dim"; label: string } {
  if (needsRepair) {
    return { dot: "red", label: t("需修复", "Needs repair") };
  }
  if (!authorized) {
    return { dot: "dim", label: t("未连接", "Not connected") };
  }
  if (liveOffline || (liveSignal && !liveSignal.connected)) {
    return { dot: "red", label: t("未连接", "Offline") };
  }
  const hostSignal: LiveHostSignal | undefined = liveSignal?.connected ? liveSignal.hosts[host] : undefined;
  if (!hostSignal) {
    return { dot: "dim", label: t("正在连接…", "Connecting…") };
  }
  // Separate per-host collector degradation (`degraded`), per-host initial sample readiness
  // (`ready`), and genuine task failures (`color === "red"`). Never blame healthy hosts!
  if (hostSignal.degraded) {
    return { dot: "red", label: t("同步异常", "Sync issue") };
  }
  if (hostSignal.ready === false && !hostSignal.observed) {
    return { dot: "dim", label: t("正在连接…", "Connecting…") };
  }
  if (hostSignal.color === "red") {
    return {
      dot: "red",
      label: t(
        `${hostSignal.attentionCount || 1} 项任务异常`,
        `${hostSignal.attentionCount || 1} task issue`,
      ),
    };
  }
  if (hostSignal.attentionCount > 0 || hostSignal.color === "yellow") {
    return {
      dot: "yellow",
      label: t(
        `${hostSignal.attentionCount || 1} 项待处理`,
        `${hostSignal.attentionCount || 1} pending`,
      ),
    };
  }
  if (hostSignal.activeCount > 0) {
    return {
      dot: "green",
      label: t(
        `${hostSignal.activeCount} 个对话进行中`,
        `${hostSignal.activeCount} active`,
      ),
    };
  }
  if (hostSignal.observed) {
    return { dot: "green", label: t("在线空闲", "Idle") };
  }
  return { dot: "dim", label: t("已连接 · 等待对话", "Connected · waiting") };
}
