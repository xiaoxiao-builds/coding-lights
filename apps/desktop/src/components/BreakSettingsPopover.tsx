import { t } from "../language.ts";
export function BreakSettingsPopover({
  customMediaUnavailable,
  customVideoPath,
  breakVideoConfigured,
  customVideoFailed,
  onSelectCustomVideo,
  onUseBundledVideo,
  onRetryCustomMedia,
}: {
  customMediaUnavailable: boolean;
  customVideoPath: string | null;
  breakVideoConfigured: boolean;
  customVideoFailed: boolean;
  onSelectCustomVideo: () => void;
  onUseBundledVideo: () => void;
  onRetryCustomMedia: () => void;
}) {
  return (
    <div id="break-video-settings" className="break-video-popover" role="group" aria-label={t("眼睛放松视频设置", "Eye break settings")}>
      <div className="break-popover-heading">{t("护眼方式 · 只在本机生效", "Eye breaks · This device")}</div>
      <span className="break-video-popover-status">
        {customMediaUnavailable
          ? t("自定义视频权限不可用", "Video access unavailable")
          : customVideoPath
            ? t("当前使用自定义本地视频", "Using your local video")
            : __CODING_LIGHTS_MEDIA__
              ? t("当前使用内置眼操", "Using built-in exercises")
              : t("当前使用空格轻量提醒", "Using Spaces reminder")}
      </span>
      <div className="break-video-popover-actions">
        <button className="break-control-button" type="button" onClick={onSelectCustomVideo}>
          {t("选择自己的本地视频…", "Choose a local video…")}
        </button>
        <button
          className="break-control-button"
          type="button"
          disabled={!breakVideoConfigured && !customVideoFailed}
          onClick={onUseBundledVideo}
        >
          {__CODING_LIGHTS_MEDIA__ ? t("恢复内置眼操", "Use built-in exercises") : t("恢复默认空格提醒", "Use default Spaces reminder")}
        </button>
        {customMediaUnavailable && (
          <button className="break-control-button" type="button" onClick={onRetryCustomMedia}>
            {t("重试自定义视频权限", "Retry video access")}
          </button>
        )}
      </div>
    </div>
  );
}
