import { t } from "../../language";
import {
  connectionNoticeKey,
  hostDisplayName,
  hostQuotaEnabled,
  hostSupportsQuota,
  type ConnectionAction,
  type LiveSignalSummary,
  type ManagedHost,
  type SetupCapabilities,
  type UninstallReport,
  type UpdateStatus,
} from "../../setup-connections";
import { formatConnectionNotice, hostLiveSubtitle, type PreviewLight } from "./notices";

export function SetupTrafficBadge({ active }: { active: PreviewLight | "all" | "none" }) {
  return (
    <div className="setup-light-badge" aria-hidden="true">
      <span className={`setup-bulb setup-bulb-red${active === "red" || active === "all" ? " is-on" : ""}`} />
      <span className={`setup-bulb setup-bulb-yellow${active === "yellow" || active === "all" ? " is-on" : ""}`} />
      <span className={`setup-bulb setup-bulb-green${active === "green" || active === "all" ? " is-on" : ""}`} />
    </div>
  );
}

export function UpdateCallout({
  isDmg,
  updateStatus,
  onOpenReleases,
}: {
  isDmg: boolean;
  updateStatus: UpdateStatus | null;
  onOpenReleases: () => void;
}) {
  if (isDmg || !updateStatus?.update_available || !updateStatus.latest_version) {
    return null;
  }
  return (
    <div className="setup-update-strip" role="status">
      <strong className="setup-update-title">
        {t(`新版本 ${updateStatus.latest_version}`, `${updateStatus.latest_version} ready`)}
      </strong>
      <div className="setup-update-actions">
        <button
          type="button"
          className="setup-update-btn setup-update-btn-primary"
          onClick={onOpenReleases}
        >
          {t("下载 DMG", "Download")}
        </button>
      </div>
    </div>
  );
}

export function UninstallReportCallout({
  uninstallReport,
}: {
  uninstallReport: UninstallReport | null;
}) {
  if (!uninstallReport) return null;
  const hasManualReview = !uninstallReport.safe_to_trash || uninstallReport.manual_steps.length > 0;
  const summaryText = uninstallReport.cleaned_hosts.length > 0
    ? t(
        `已清理 ${uninstallReport.cleaned_hosts.map(hostDisplayName).join("、")} 的连接设置${uninstallReport.helper_removed ? "，支持组件也已一并移除。" : "，共享支持组件已保留以防影响其他工具。"}`,
        `Removed connection settings for ${uninstallReport.cleaned_hosts.map(hostDisplayName).join(", ")}. ${uninstallReport.helper_removed ? "Support component removed." : "Shared support component kept for other tools."}`,
      )
    : hasManualReview
      ? t(
          "尚未完成全部自动清理，请先按下方提示核对后再移至废纸篓。",
          "Automatic cleanup could not finish everything. Review the items below before moving the app to Trash.",
        )
      : uninstallReport.helper_removed
        ? t("未发现残留连接，支持组件已清理完成。", "No leftover connections found. Support component removed.")
        : t("所有连接都已关闭，没有需要额外清理的设置。", "All connections are off. No extra settings needed cleanup.");

  return (
    <div className={`setup-callout${uninstallReport.safe_to_trash ? " setup-callout-ok" : " setup-callout-warn"}`} role="status">
      <strong>
        {uninstallReport.safe_to_trash
          ? t("清理完成，可以安全移至废纸篓了", "All clean — safe to move to Trash")
          : t("尚未完全清理，请先确认以下几项", "Cleanup incomplete — review remaining items")}
      </strong>
      <span>{summaryText}</span>
      {uninstallReport.manual_steps.length > 0 && (
        <ul className="setup-plain-list" role="list">
          {uninstallReport.manual_steps.map((step) => (
            <li key={connectionNoticeKey(step)}>{formatConnectionNotice(step)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function HostDeck({
  primaryHosts,
  otherHosts,
  showOtherHosts,
  enabledHosts,
  isCorrupt,
  isReady,
  liveSignal,
  liveOffline,
  capabilities,
  busy,
  onToggleOtherHosts,
  onOpenAction,
}: {
  primaryHosts: ManagedHost[];
  otherHosts: ManagedHost[];
  showOtherHosts: boolean;
  enabledHosts: ManagedHost[];
  isCorrupt: boolean;
  isReady: boolean;
  liveSignal: LiveSignalSummary | null;
  liveOffline: boolean;
  capabilities: SetupCapabilities | null;
  busy: boolean;
  onToggleOtherHosts: () => void;
  onOpenAction: (action: ConnectionAction, host: ManagedHost) => void;
}) {
  const renderHostRow = (host: ManagedHost) => {
    const authorized = enabledHosts.includes(host);
    const repairable = isCorrupt && authorized;
    const stateInfo = hostLiveSubtitle(
      host,
      authorized,
      repairable,
      isReady ? liveSignal : null,
      isReady && liveOffline,
    );
    const showQuotaToggle = authorized && !isCorrupt && !repairable && hostSupportsQuota(host);
    const quotaOn = hostQuotaEnabled(host, capabilities?.quota_enabled);
    const isConnectedLayout = authorized && !isCorrupt && !repairable;
    return (
      <div key={host} className={`setup-host-row${isConnectedLayout ? " is-connected" : ""}`}>
        <div className="setup-host-top">
          <div className="setup-host-identity">
            <strong>{hostDisplayName(host)}</strong>
            {!isConnectedLayout && (
              <span className={`setup-status-text is-${stateInfo.dot}`}>
                <span className="setup-status-dot" aria-hidden="true" />
                {stateInfo.label}
              </span>
            )}
          </div>
          {isConnectedLayout ? (
            <span className={`setup-status-text is-${stateInfo.dot}`}>
              <span className="setup-status-dot" aria-hidden="true" />
              {stateInfo.label}
            </span>
          ) : (
            <div className="setup-host-actions">
              {repairable || isCorrupt ? (
                <button
                  type="button"
                  className="setup-row-btn setup-row-btn-primary"
                  disabled={busy}
                  aria-label={t(`修复 ${hostDisplayName(host)}`, `Repair ${hostDisplayName(host)}`)}
                  onClick={() => onOpenAction("repair", host)}
                >
                  {t("修复", "Repair")}
                </button>
              ) : (
                <button
                  type="button"
                  className="setup-row-btn setup-row-btn-primary"
                  disabled={busy}
                  aria-label={t(`连接 ${hostDisplayName(host)}`, `Connect ${hostDisplayName(host)}`)}
                  onClick={() => onOpenAction("connect", host)}
                >
                  {t("连接", "Connect")}
                </button>
              )}
            </div>
          )}
        </div>
        {isConnectedLayout && (
          <div className="setup-host-subbar">
            {showQuotaToggle ? (
              <button
                type="button"
                className={`setup-quota-pill${quotaOn ? " is-on" : ""}`}
                disabled={busy}
                aria-pressed={quotaOn}
                aria-label={
                  quotaOn
                    ? t(`关闭 ${hostDisplayName(host)} 用量额度`, `Disable ${hostDisplayName(host)} quota`)
                    : t(`开启 ${hostDisplayName(host)} 用量额度`, `Enable ${hostDisplayName(host)} quota`)
                }
                onClick={() => onOpenAction(quotaOn ? "disable_quota" : "enable_quota", host)}
              >
                <span className="setup-quota-dot" aria-hidden="true" />
                {quotaOn ? t("用量额度 · 已开启", "Quota · On") : t("用量额度", "Quota")}
              </button>
            ) : (
              <span aria-hidden="true" />
            )}
            <div className="setup-host-actions">
              <button
                type="button"
                className="setup-row-btn"
                disabled={busy}
                aria-label={t(`修复 ${hostDisplayName(host)} 连接`, `Repair ${hostDisplayName(host)} connection`)}
                onClick={() => onOpenAction("repair", host)}
              >
                {t("修复", "Repair")}
              </button>
              <button
                type="button"
                className="setup-row-btn setup-row-btn-danger"
                disabled={busy}
                aria-label={t(`断开 ${hostDisplayName(host)}`, `Disconnect ${hostDisplayName(host)}`)}
                onClick={() => onOpenAction("disconnect", host)}
              >
                {t("断开", "Disconnect")}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="setup-host-list" aria-label={t("可连接的 AI 工具", "AI coding tools")}>
      {primaryHosts.map(renderHostRow)}
      {otherHosts.length > 0 && (
        <div className="setup-other-hosts">
          <button
            type="button"
            className="setup-other-toggle"
            aria-expanded={showOtherHosts}
            onClick={onToggleOtherHosts}
          >
            {showOtherHosts
              ? t(`收起未检测到的工具 (${otherHosts.length})`, `Hide other tools (${otherHosts.length})`)
              : t(`其他工具 (${otherHosts.length})`, `Other tools (${otherHosts.length})`)}
          </button>
          {showOtherHosts && otherHosts.map(renderHostRow)}
        </div>
      )}
    </section>
  );
}
