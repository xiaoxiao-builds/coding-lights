import type { RefObject } from "react";
import { t } from "../../language";
import {
  canSubmitConnectionPreview,
  connectionNoticeKey,
  type ConnectionAction,
  type ManagedHost,
} from "../../setup-connections";
import {
  confirmButtonLabelFor,
  dialogHeadingFor,
  dialogLeadFor,
  formatConnectionNotice,
  formatTargetFile,
  ROUTINE_PLAN_CODES,
  type ConnectionDialogState,
} from "./notices";

export function ConnectionDialog({
  dialogRef,
  titleId,
  dialogState,
  onClose,
  onNativeClose,
  onRePreview,
  onConfirm,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  titleId: string;
  dialogState: ConnectionDialogState | null;
  onClose: () => void;
  onNativeClose: () => void;
  onRePreview: (action: ConnectionAction, host: ManagedHost | null, id: number) => void;
  onConfirm: () => void;
}) {
  const isRecoveryPreview = Boolean(dialogState?.preview?.recovery_required);
  const isDestructiveDialog = !isRecoveryPreview
    && (
      dialogState?.action === "disconnect"
      || dialogState?.action === "disable_quota"
      || dialogState?.action === "prepare_uninstall"
    );
  const canConfirm = canSubmitConnectionPreview(
    dialogState?.preview,
    Boolean(dialogState?.applying || dialogState?.loadingPreview),
  );
  const needsRePreview = Boolean(
    dialogState
    && !dialogState.loadingPreview
    && !dialogState.applying
    && (!dialogState.preview || !dialogState.preview.confirmation_token),
  );
  const enablesLocalMetadata = Boolean(
    dialogState?.preview?.plan.some((step) => step.code === "enable_local_metadata"),
  );
  const dialogLead = dialogState?.preview
    ? dialogLeadFor(dialogState.action, dialogState.host, isRecoveryPreview, enablesLocalMetadata)
    : null;
  const visiblePlanSteps = dialogState?.preview
    ? dialogState.preview.plan.filter(
        (step) =>
          !ROUTINE_PLAN_CODES.has(step.code)
          && !(dialogState.preview?.codex_trust_required && step.code === "codex_trust_required"),
      )
    : [];

  return (
    <dialog
      ref={dialogRef}
      className="setup-dialog"
      data-dialog-id={dialogState?.id ?? ""}
      aria-labelledby={titleId}
      onClick={(event) => {
        const dialog = dialogRef.current;
        if (!dialog || event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const outside =
          event.clientX < rect.left
          || event.clientX > rect.right
          || event.clientY < rect.top
          || event.clientY > rect.bottom;
        if (outside) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={onNativeClose}
    >
      {dialogState && (
        <div className="setup-dialog-panel">
          <div className="setup-dialog-header">
            <h1 id={titleId} className="setup-dialog-title">
              {dialogHeadingFor(dialogState.action, dialogState.host, isRecoveryPreview)}
            </h1>
            <button
              type="button"
              className="setup-dialog-close"
              aria-label={t("关闭", "Close")}
              disabled={dialogState.applying}
              onClick={onClose}
            >
              ×
            </button>
          </div>

          <section
            className="setup-dialog-scroll"
            tabIndex={0}
            aria-label={t("变更详情", "Change details")}
          >
            {dialogState.loadingPreview && (
              <p className="setup-dialog-hint">{t("正在检查当前设置…", "Checking current settings…")}</p>
            )}

            {dialogState.recoveryNotice && (
              <div className="setup-callout setup-callout-warn" role="status">
                <strong>{t("已恢复中断前的状态", "Previous state restored")}</strong>
                <span>{dialogState.recoveryNotice}</span>
              </div>
            )}

            {dialogState.error && (
              <div className="setup-callout setup-callout-alert" role="alert">
                <strong>{t("暂时无法继续", "Cannot proceed")}</strong>
                <span>{dialogState.error}</span>
              </div>
            )}

            {dialogState.preview && (
              <>
                {dialogLead && (
                  <p className="setup-dialog-lead">
                    {dialogLead}
                  </p>
                )}

                {dialogState.preview.conflicts.length > 0 && (
                  <div className="setup-callout setup-callout-alert" role="alert">
                    <strong>{t("发现设置冲突", "Settings conflict")}</strong>
                    <ul className="setup-plain-list" role="list">
                      {dialogState.preview.conflicts.map((item) => (
                        <li key={connectionNoticeKey(item)}>{formatConnectionNotice(item)}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {dialogState.preview.codex_trust_required && (
                  <div className="setup-callout setup-callout-warn">
                    <strong>{t("连接后在 Codex 中确认信任", "Trust once inside Codex")}</strong>
                    <span>
                      {t(
                        "打开 Codex「Settings → Hooks」或输入 /hooks 确认一次即可。",
                        "Open Codex Settings → Hooks or run /hooks to approve.",
                      )}
                    </span>
                  </div>
                )}

                {visiblePlanSteps.length > 0 && (
                  <div className="setup-dialog-section">
                    <strong>{t("说明", "Details")}</strong>
                    <ol className="setup-plan-list">
                      {visiblePlanSteps.map((step) => (
                        <li key={connectionNoticeKey(step)}>{formatConnectionNotice(step)}</li>
                      ))}
                    </ol>
                  </div>
                )}

                <details className="setup-files-details">
                  <summary>
                    {t(
                      `查看涉及的 ${dialogState.preview.target_files.length} 个本机文件`,
                      `View ${dialogState.preview.target_files.length} local files`,
                    )}
                  </summary>
                  <ul className="setup-files-list" role="list">
                    {dialogState.preview.target_files.map((file) => {
                      const info = formatTargetFile(file);
                      return (
                        <li key={file} className="setup-file-row">
                          <span className="setup-file-label">{info.label}</span>
                          <code className="setup-file-path">{info.path}</code>
                        </li>
                      );
                    })}
                  </ul>
                </details>
              </>
            )}
          </section>

          <div className="setup-dialog-actions">
            <button
              type="button"
              className="setup-btn setup-btn-ghost"
              disabled={dialogState.applying}
              autoFocus={isDestructiveDialog}
              onClick={onClose}
            >
              {t("取消", "Cancel")}
            </button>

            {needsRePreview ? (
              <button
                type="button"
                className="setup-btn setup-btn-primary"
                disabled={dialogState.applying}
                onClick={() => onRePreview(dialogState.action, dialogState.host, dialogState.id)}
              >
                {t("重新预览", "Preview again")}
              </button>
            ) : (
              <button
                type="button"
                className={`setup-btn ${isDestructiveDialog ? "setup-btn-danger" : "setup-btn-primary"}`}
                disabled={!canConfirm}
                autoFocus={!isDestructiveDialog && canConfirm}
                onClick={onConfirm}
              >
                {dialogState.applying
                  ? t("正在处理…", "Applying…")
                  : confirmButtonLabelFor(dialogState.action, isRecoveryPreview)}
              </button>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
