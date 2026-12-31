import { t } from "../../language";
import type {
  SetupCapabilities,
  UninstallReport,
  UpdateStatus,
} from "../../setup-connections";

export function SetupFooter({
  isDmg,
  isCorrupt,
  isNeedsSetup,
  isReady,
  canCheckUpdates,
  capabilities,
  uninstallReport,
  previewMode,
  busy,
  loginItemBusy,
  copiedKind,
  updateStatus,
  updateBusy,
  onToggleLoginItem,
  onQuit,
  onClose,
  onRecheck,
  onPrepareUninstall,
  onEnterPreviewMode,
  onCopyDiagnostics,
  onCheckUpdates,
  onToggleAutoUpdate,
}: {
  isDmg: boolean;
  isCorrupt: boolean;
  isNeedsSetup: boolean;
  isReady: boolean;
  canCheckUpdates: boolean;
  capabilities: SetupCapabilities | null;
  uninstallReport: UninstallReport | null;
  previewMode: boolean;
  busy: boolean;
  loginItemBusy: boolean;
  copiedKind: "prompt" | "cmd" | "diagnostics" | null;
  updateStatus: UpdateStatus | null;
  updateBusy: boolean;
  onToggleLoginItem: () => void;
  onQuit: () => void;
  onClose: () => void;
  onRecheck: () => void;
  onPrepareUninstall: () => void;
  onEnterPreviewMode: () => void;
  onCopyDiagnostics: () => void;
  onCheckUpdates: () => void;
  onToggleAutoUpdate: () => void;
}) {
  return (
    <div className="setup-bottom">
      {!isDmg && capabilities && capabilities.login_item !== "unavailable" && (
        <div className="setup-pref-row">
          <div className="setup-pref-text">
            <span className="setup-pref-label">{t("开机自动启动", "Launch at login")}</span>
            {capabilities.login_item === "requires_approval" && (
              <span className="setup-pref-hint">
                {t("请在「系统设置 → 通用 → 登录项」中允许", "Approve in System Settings → General → Login Items")}
              </span>
            )}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={capabilities.login_item === "enabled" || capabilities.login_item === "requires_approval"}
            aria-label={t("开机自动启动", "Launch at login")}
            className={`setup-switch${
              capabilities.login_item === "enabled" || capabilities.login_item === "requires_approval"
                ? " is-on"
                : ""
            }`}
            disabled={busy || loginItemBusy}
            onClick={onToggleLoginItem}
          >
            <span className="setup-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      )}
      {isDmg && (
        <div className="setup-actions">
          <button className="setup-btn setup-btn-primary" type="button" onClick={onQuit}>
            {t("退出应用", "Quit App")}
          </button>
        </div>
      )}

      {isCorrupt && (
        <>
          <div className="setup-actions">
            <button className="setup-btn setup-btn-primary" type="button" disabled={busy} onClick={onRecheck}>
              {busy ? t("正在检查…", "Checking…") : t("重新检查", "Re-check")}
            </button>
            <button
              className="setup-btn setup-btn-ghost"
              type="button"
              disabled={busy || loginItemBusy}
              onClick={onPrepareUninstall}
            >
              {t("卸载清理", "Clean up")}
            </button>
            <button className="setup-btn setup-btn-ghost" type="button" onClick={onQuit}>
              {t("退出", "Quit")}
            </button>
          </div>
          <div className="setup-secondary-bar">
            <button
              type="button"
              className="setup-link-btn"
              disabled={busy}
              onClick={onCopyDiagnostics}
            >
              {copiedKind === "diagnostics"
                ? t("✓ 已复制排查信息", "✓ Troubleshooting info copied")
                : t("复制排查信息", "Copy troubleshooting info")}
            </button>
          </div>
        </>
      )}

      {isNeedsSetup && (
        <div className="setup-actions">
          {uninstallReport?.safe_to_trash ? (
            <button className="setup-btn setup-btn-primary" type="button" onClick={onQuit}>
              {t("退出应用，随后拖进废纸篓", "Quit app to move to Trash")}
            </button>
          ) : (
            <>
              {!previewMode && (
                <button className="setup-btn setup-btn-ghost" type="button" onClick={onEnterPreviewMode}>
                  {t("红绿灯说明", "How lights work")}
                </button>
              )}
              <button
                className="setup-btn setup-btn-ghost"
                type="button"
                disabled={busy || loginItemBusy}
                onClick={onPrepareUninstall}
              >
                {t("卸载清理", "Clean up")}
              </button>
              <button className="setup-btn setup-btn-ghost" type="button" onClick={onQuit}>
                {t("退出", "Quit")}
              </button>
            </>
          )}
        </div>
      )}

      {isReady && (
        <>
          <div className="setup-actions">
            <button className="setup-btn setup-btn-primary" type="button" onClick={onClose}>
              {t("回到悬浮信号灯", "Back to signal light")}
            </button>
            <button className="setup-btn setup-btn-ghost" type="button" disabled={busy} onClick={onRecheck}>
              {busy ? t("正在检查…", "Checking…") : t("重新检查", "Re-check")}
            </button>
          </div>
          <div className="setup-secondary-bar">
            <button
              type="button"
              className="setup-link-btn"
              disabled={busy}
              onClick={onCopyDiagnostics}
            >
              {copiedKind === "diagnostics"
                ? t("✓ 已复制排查信息", "✓ Troubleshooting info copied")
                : t("复制排查信息", "Copy troubleshooting info")}
            </button>
            <span className="setup-version-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className="setup-link-btn setup-link-danger"
              disabled={busy || loginItemBusy}
              onClick={onPrepareUninstall}
            >
              {t("卸载前清理连接", "Clean up before uninstalling")}
            </button>
          </div>
        </>
      )}

      {canCheckUpdates && updateStatus && (
        <div className="setup-update-meta-bar">
          <div className="setup-version-group">
            <span className="setup-version-tag">v{updateStatus.current_version}</span>
            <span className="setup-version-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className="setup-link-btn"
              disabled={updateBusy || updateStatus.checking}
              onClick={onCheckUpdates}
            >
              {updateBusy || updateStatus.checking
                ? t("检查中…", "Checking…")
                : updateStatus.last_error
                  ? t("检查失败，重试", "Check failed · Retry")
                  : updateStatus.update_available && updateStatus.latest_version
                    ? t(`新版本 ${updateStatus.latest_version}`, `${updateStatus.latest_version} available`)
                    : updateStatus.checked_at_ms
                      ? t("已是最新", "Up to date")
                      : t("检查更新", "Check updates")}
            </button>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={updateStatus.auto_check}
            aria-label={t("自动检查更新", "Auto-check updates")}
            className={`setup-auto-pill${updateStatus.auto_check ? " is-on" : ""}`}
            disabled={updateBusy}
            onClick={onToggleAutoUpdate}
          >
            {updateStatus.auto_check
              ? t("自动检查: 开", "Auto-check: On")
              : t("自动检查: 关", "Auto-check: Off")}
          </button>
        </div>
      )}
    </div>
  );
}
