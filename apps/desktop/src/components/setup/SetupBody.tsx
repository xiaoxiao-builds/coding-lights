import type { ReactNode } from "react";
import { t } from "../../language";
import {
  connectionNoticeKey,
  MANAGED_HOSTS,
  type ConnectionNotice,
  type SetupStatus,
  type UninstallReport,
} from "../../setup-connections";
import { formatConnectionNotice, localizeSetupDetail, type PreviewLight } from "./notices";

export function SetupBody({
  status,
  isDmg,
  isCorrupt,
  isNeedsSetup,
  isReady,
  readyServiceNotice,
  liveOffline,
  liveIncompleteNotice,
  previewMode,
  previewLight,
  codexTrustNotice,
  manualSteps,
  uninstallReport,
  actionNotice,
  updateCallout,
  uninstallReportCallout,
  hostDeck,
  otherAiTrigger,
  onSelectPreviewLight,
  onExitPreviewMode,
  onDismissCodexTrust,
}: {
  status: SetupStatus;
  isDmg: boolean;
  isCorrupt: boolean;
  isNeedsSetup: boolean;
  isReady: boolean;
  readyServiceNotice: string | null;
  liveOffline: boolean;
  liveIncompleteNotice: string | null;
  previewMode: boolean;
  previewLight: PreviewLight;
  codexTrustNotice: boolean;
  manualSteps: readonly ConnectionNotice[];
  uninstallReport: UninstallReport | null;
  actionNotice: string | null;
  updateCallout: ReactNode;
  uninstallReportCallout: ReactNode;
  hostDeck: ReactNode;
  otherAiTrigger: ReactNode;
  onSelectPreviewLight: (light: PreviewLight) => void;
  onExitPreviewMode: () => void;
  onDismissCodexTrust: () => void;
}) {
  const manualStepsCallout = manualSteps.length > 0 && !uninstallReport ? (
    <div className="setup-callout setup-callout-warn" role="status">
      <strong>{t("待确认项", "Manual check")}</strong>
      <ul className="setup-plain-list" role="list">
        {manualSteps.map((step) => (
          <li key={connectionNoticeKey(step)}>{formatConnectionNotice(step)}</li>
        ))}
      </ul>
    </div>
  ) : null;

  return (
    <div className="setup-body">
      {updateCallout}
      {isDmg && (
        <>
          <h2 className="setup-heading">
            {t("请拖入「应用程序」文件夹", "Move Coding Lights to Applications")}
          </h2>
          <p className="setup-copy">
            {t(
              "退出后将 Coding Lights 拖进「应用程序」，再从那里打开。",
              "Quit, drag Coding Lights into Applications, then open it from there.",
            )}
          </p>
        </>
      )}

      {isCorrupt && (
        <>
          <h2 className="setup-heading setup-heading-alert">
            {t("连接设置需要修复", "Setup needs repair")}
          </h2>
          {status.detail ? (
            <div className="setup-callout setup-callout-alert" role="alert">
              <strong>{t("原因", "Details")}</strong>
              <span>{localizeSetupDetail(status.detail)}</span>
            </div>
          ) : (
            <p className="setup-copy">
              {t("部分配置无法读取，请点击下方「修复」或「重新检查」。", "Some settings couldn’t be read. Repair or Re-check below.")}
            </p>
          )}
          {uninstallReportCallout}
          {manualStepsCallout}
          {hostDeck}
          {actionNotice && <p className="setup-inline-notice" role="status">{actionNotice}</p>}
        </>
      )}

      {isNeedsSetup && (
        <>
          <div className="setup-section-head">
            <h2 className="setup-heading">
              {t("AI 有上下文，人也有。", "AI has context. So do you.")}
            </h2>
            {otherAiTrigger}
          </div>
          <p className="setup-lead-copy">
            {t(
              "连接这些 AI 工具，然后彻底忘记他们，直到他们真的需要你。",
              "Connect your AI tools, then forget about them until they actually need you.",
            )}
          </p>

          {uninstallReportCallout}

          {previewMode ? (
            <div className="setup-preview-box">
              <div className="setup-preview-tabs" role="group" aria-label={t("信号灯状态说明", "Signal light states")}>
                <button
                  type="button"
                  aria-pressed={previewLight === "green"}
                  className={`setup-chip${previewLight === "green" ? " is-active" : ""}`}
                  onClick={() => onSelectPreviewLight("green")}
                >
                  {t("绿灯 · 运行中", "Green · Working")}
                </button>
                <button
                  type="button"
                  aria-pressed={previewLight === "yellow"}
                  className={`setup-chip${previewLight === "yellow" ? " is-active" : ""}`}
                  onClick={() => onSelectPreviewLight("yellow")}
                >
                  {t("黄灯 · 需要你", "Yellow · Needs you")}
                </button>
                <button
                  type="button"
                  aria-pressed={previewLight === "red"}
                  className={`setup-chip${previewLight === "red" ? " is-active" : ""}`}
                  onClick={() => onSelectPreviewLight("red")}
                >
                  {t("红灯 · 异常", "Red · Issue")}
                </button>
              </div>
              <p className="setup-preview-caption">
                {previewLight === "green" && t("AI 正在运行。", "Agents are working.")}
                {previewLight === "yellow" && t("有对话等待审批、回答或查看。", "Waiting for your approval, reply, or review.")}
                {previewLight === "red" && t("同步中断或连接异常。", "Sync disconnected or degraded.")}
              </p>
              <button className="setup-link-btn" type="button" onClick={onExitPreviewMode}>
                {t("← 返回", "← Back")}
              </button>
            </div>
          ) : (
            hostDeck
          )}

          {manualStepsCallout}

          {actionNotice && <p className="setup-inline-notice" role="status">{actionNotice}</p>}
        </>
      )}

      {isReady && (
        <>
          <div className="setup-section-head">
            <h2 className={`setup-heading${readyServiceNotice || liveOffline || liveIncompleteNotice ? " setup-heading-alert" : ""}`}>
              {readyServiceNotice
                ? t("后台服务异常", "Background service issue")
                : liveOffline
                  ? t("监测未连接", "Monitoring offline")
                  : liveIncompleteNotice
                    ? t("部分同步受限", "Limited sync")
                    : t("已连接", "Ready")}
            </h2>
            <div className="setup-section-meta">
              {!readyServiceNotice && !liveOffline && !liveIncompleteNotice && (
                <span className="setup-count-pill">
                  {status.enabled_hosts.length} / {MANAGED_HOSTS.length}
                </span>
              )}
              {otherAiTrigger}
            </div>
          </div>

          {readyServiceNotice ? (
            <div className="setup-callout setup-callout-alert" role="alert">
              <strong>{t("后台服务", "Background service")}</strong>
              <span>{readyServiceNotice}</span>
            </div>
          ) : liveOffline ? (
            <div className="setup-callout setup-callout-alert" role="alert">
              <strong>{t("监测连接", "Monitoring connection")}</strong>
              <span>{t("无法获取当前监测状态，请点击「重新检查」或复制排查信息。", "Monitoring status is unavailable. Click Re-check or copy troubleshooting info.")}</span>
            </div>
          ) : liveIncompleteNotice ? (
            <div className="setup-callout setup-callout-alert" role="alert">
              <strong>{t("同步提示", "Sync notice")}</strong>
              <span>{liveIncompleteNotice}</span>
            </div>
          ) : null}

          {uninstallReportCallout}

          {codexTrustNotice && (
            <div className="setup-callout setup-callout-warn" role="status">
              <div className="setup-callout-head">
                <strong>{t("请在 Codex 中确认信任", "Trust in Codex")}</strong>
                <button
                  type="button"
                  className="setup-link-btn"
                  onClick={onDismissCodexTrust}
                >
                  {t("关闭", "Dismiss")}
                </button>
              </div>
              <span>{t("打开 Codex「Settings → Hooks」或输入 /hooks 确认一次。", "Open Codex Settings → Hooks or run /hooks to approve.")}</span>
            </div>
          )}

          {manualStepsCallout}

          {hostDeck}

          {actionNotice && <p className="setup-inline-notice" role="status">{actionNotice}</p>}
        </>
      )}
    </div>
  );
}
