import { t } from "../../language.ts";
import {
  hostDisplayName,
  MANAGED_HOSTS,
  type ManagedHost,
  type SetupCapabilities,
  type SetupStatus,
  type UninstallReport,
} from "../../setup-connections.ts";
import type { ConnectionDialogState } from "./notices.ts";
import { DEFAULT_PREVIEW_STATUS } from "./preview-mock.ts";

export async function copyTextToClipboard(text: string): Promise<boolean> {
  let copied = false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied && typeof document !== "undefined") {
    try {
      const input = document.createElement("textarea");
      input.value = text;
      input.setAttribute("readonly", "");
      input.style.position = "fixed";
      input.style.opacity = "0";
      document.body.appendChild(input);
      input.select();
      copied = document.execCommand("copy");
      document.body.removeChild(input);
    } catch {
      copied = false;
    }
  }
  return copied;
}

export interface BrowserPreviewConfirmOutcome {
  nextStatus?: SetupStatus;
  clearLiveSignal?: boolean;
  codexTrustNotice?: boolean;
  uninstallReport?: UninstallReport;
  nextCapabilities?: (prev: SetupCapabilities | null) => SetupCapabilities;
  actionNotice?: string;
}

/**
 * Browser-only visual preview simulation (never active inside Tauri).
 */
export function simulateBrowserConfirm(
  current: Pick<ConnectionDialogState, "action" | "host">,
  status: SetupStatus | null,
): BrowserPreviewConfirmOutcome {
  const base = status ?? DEFAULT_PREVIEW_STATUS;
  if (current.action === "prepare_uninstall") {
    const nextStatus: SetupStatus = {
      ...base,
      state: "needs_setup",
      enabled_hosts: [],
    };
    return {
      nextStatus,
      clearLiveSignal: true,
      codexTrustNotice: false,
      uninstallReport: {
        status: nextStatus,
        cleaned_hosts: [...base.enabled_hosts],
        helper_removed: true,
        manual_steps: [],
        safe_to_trash: true,
      },
    };
  }
  if (!current.host) return {};

  const targetHost = current.host;
  if (current.action === "enable_quota" || current.action === "disable_quota") {
    const enabling = current.action === "enable_quota";
    return {
      nextCapabilities: (prev) => {
        const baseFlags = prev?.quota_enabled ?? { claude: false, codex: false, antigravity: false };
        const nextFlags = {
          ...baseFlags,
          ...(targetHost === "claude" ? { claude: enabling } : {}),
          ...(targetHost === "codex" ? { codex: enabling } : {}),
          ...(targetHost === "antigravity" ? { antigravity: enabling } : {}),
        };
        return {
          detected_hosts: prev?.detected_hosts ?? [...MANAGED_HOSTS],
          quota_enabled: nextFlags,
          login_item: prev?.login_item ?? "unavailable",
        };
      },
      actionNotice: enabling
        ? t(`已开启 ${hostDisplayName(targetHost)} 用量额度显示。`, `${hostDisplayName(targetHost)} quota display enabled.`)
        : t(`已关闭 ${hostDisplayName(targetHost)} 用量额度显示。`, `${hostDisplayName(targetHost)} quota display disabled.`),
    };
  }

  const nextHosts = current.action === "disconnect"
    ? base.enabled_hosts.filter((h) => h !== targetHost)
    : Array.from(new Set<ManagedHost>([...base.enabled_hosts, targetHost])).sort();
  const nextStatus: SetupStatus = {
    ...base,
    state: nextHosts.length > 0 ? "ready" : "needs_setup",
    enabled_hosts: nextHosts,
    detail: null,
  };
  return {
    nextStatus,
    codexTrustNotice: targetHost === "codex" && current.action !== "disconnect" ? true : undefined,
    actionNotice:
      current.action === "disconnect"
        ? t(`已断开 ${hostDisplayName(targetHost)}。`, `${hostDisplayName(targetHost)} disconnected.`)
        : t(
            `已连接 ${hostDisplayName(targetHost)}，现在回到悬浮灯或照常使用原工具即可。`,
            `${hostDisplayName(targetHost)} connected. Head back to the light and use your tool as usual.`,
          ),
  };
}
