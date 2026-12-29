import type { RefObject } from "react";
import { languageSnapshot, t } from "../../language";
import { buildCustomAgentPrompt, type CustomConnectorInfo } from "../../setup-connections";

export function CustomConnectorsModal({
  dialogRef,
  titleId,
  open,
  customConnectors,
  connectCliPath,
  connectGuideCommand,
  copiedKind,
  busy,
  onClose,
  onCopy,
  onDoneRecheck,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  titleId: string;
  open: boolean;
  customConnectors: CustomConnectorInfo[];
  connectCliPath: string;
  connectGuideCommand: string;
  copiedKind: "prompt" | "cmd" | "diagnostics" | null;
  busy: boolean;
  onClose: () => void;
  onCopy: (text: string, kind: "prompt" | "cmd") => void;
  onDoneRecheck: () => void;
}) {
  return (
    <dialog
      ref={dialogRef}
      className="setup-dialog"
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
      onClose={() => {
        if (dialogRef.current?.open) return;
        onClose();
      }}
    >
      {open && (
        <div className="setup-dialog-panel">
          <div className="setup-dialog-header">
            <h1 id={titleId} className="setup-dialog-title">
              {t("接入其他 AI 工具", "Connect another AI tool")}
            </h1>
            <button
              type="button"
              className="setup-dialog-close"
              aria-label={t("关闭", "Close")}
              onClick={onClose}
            >
              ×
            </button>
          </div>

          <section className="setup-dialog-scroll" aria-label={t("通用接入方式", "Universal connector setup")}>
            <p className="setup-dialog-lead">
              {t(
                "支持任意支持 Hook 或事件回调的 AI Agent（如 OpenCode、Windsurf、Cline、Aider 或自研工具）。只传递状态与项目路径，不读对话或源码。",
                "Supports any AI agent with hooks or event callbacks (such as OpenCode, Windsurf, Cline, Aider, or custom agents). Sends status and project path only—never prompts or code.",
              )}
            </p>

            {customConnectors.length > 0 && (
              <div className="setup-callout setup-callout-ok" role="status">
                <strong>{t("已启用的其他 AI 工具", "Active custom connectors")}</strong>
                <span>{customConnectors.map((item) => item.name).join(" · ")}</span>
              </div>
            )}

            <button
              type="button"
              className="setup-btn setup-btn-primary setup-copy-primary"
              onClick={() => {
                const lang = languageSnapshot().language;
                onCopy(buildCustomAgentPrompt(connectCliPath, lang), "prompt");
              }}
            >
              {copiedKind === "prompt"
                ? t("✓ 已复制，直接粘贴给你的 AI 工具即可", "✓ Copied — paste into your AI agent")
                : t("复制提示词，让你的 AI 自动接入", "Copy prompt for your AI agent")}
            </button>

            <div className="setup-cmd-box">
              <div className="setup-cmd-head">
                <span className="setup-cmd-label">{t("或手动在终端查看协议", "Or run in Terminal")}</span>
                <button
                  type="button"
                  className="setup-row-btn"
                  onClick={() => onCopy(connectGuideCommand, "cmd")}
                >
                  {copiedKind === "cmd" ? t("已复制", "Copied") : t("复制命令", "Copy")}
                </button>
              </div>
              <code className="setup-cmd-code">{connectGuideCommand}</code>
            </div>
          </section>

          <div className="setup-dialog-actions">
            <button
              type="button"
              className="setup-btn setup-btn-ghost"
              onClick={onClose}
            >
              {t("关闭", "Close")}
            </button>
            <button
              type="button"
              className="setup-btn setup-btn-primary"
              disabled={busy}
              onClick={onDoneRecheck}
            >
              {t("已配置，重新检查", "Done, re-check")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
