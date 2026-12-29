import { t } from "../language.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { PointerEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BreakWindowView } from "../generated/protocol";
import { attachBundledTrack, breakVideoFor } from "../break-reminder-mode";
import type { BreakMode } from "../break-reminder-mode";
import {
  BREAK_DELAY_OPTIONS_MINUTES,
  DANCE_DELAY_OPTIONS_MINUTES,
  SAFE_RUNTIME_FEATURE_DEFAULTS,
  chooseAndImportBreakVideo,
  completeBreakWindow,
  currentBreakWindowIdentity,
  delayBreakWindow,
  establishBreakFrontendReady,
  getBreakCopy,
  localFileUrl,
  notifyFrontendReady,
  readRuntimeFeatureConfig,
  requestBreakDrag,
  restoreBundledBreakVideo,
  waitForBreakFrontendReadyRetry,
} from "../break-config";
import type { BreakCopy, RuntimeFeatureConfigPayload } from "../break-config";
import { setupSessionKeyFor } from "../setup-connections";
import type { SetupStatus } from "../setup-connections";
import { SIGNAL_COLORS } from "./SignalTower";
import { BreakBird } from "./BreakBird";
import { BreakSettingsPopover } from "./BreakSettingsPopover";

type BreakPhase = "bird" | "video" | "returning";
type MainLightContext = "green" | "yellow" | "red" | "idle" | "unknown";

function deriveMainLightContext(view: BreakWindowView): MainLightContext {
  if (view.global_color === "red") return "red";
  if (view.global_color === "yellow" || view.has_pending_attention) return "yellow";
  if (view.all_green_running || view.has_active_tool) return "green";
  return "idle";
}

function BreakTrafficHeader({
  copy,
  mode,
  phase,
}: {
  copy: BreakCopy;
  mode: BreakMode;
  phase: BreakPhase;
}) {
  const chipLabel = mode === "dance"
    ? copy.modeLabel
    : phase === "video"
      ? t("本地视频", "Local video")
      : copy.modeLabel;
  return (
    <div className="break-window-header" role="group" aria-label="Coding Lights">
      <span className="traffic-housing break-brand-lights" aria-hidden="true">
        {SIGNAL_COLORS.map((color) => (
          <span key={color} className={`traffic-bulb bulb-${color} bulb-active break-brand-bulb`}>
            <span />
          </span>
        ))}
      </span>
      <span className="break-brand-title">Coding Lights</span>
      <span className="break-mode-chip" aria-hidden="true">
        <span className="break-mode-dot" />
        <span>{chipLabel}</span>
      </span>
    </div>
  );
}

function BreakDelayBar({
  mode,
  mainLightCtx,
  onDelay,
}: {
  mode: BreakMode;
  mainLightCtx: MainLightContext;
  onDelay: (minutes: number) => void;
}) {
  const isDance = mode === "dance";
  const isYellow = mainLightCtx === "yellow";
  const options = isDance ? DANCE_DELAY_OPTIONS_MINUTES : BREAK_DELAY_OPTIONS_MINUTES;
  const ctxText = mainLightCtx === "red"
    ? (isDance ? t("主灯有异常待排查 · 处理完再去跳", "Check the error before you move") : t("主灯有异常待排查 · 处理完再歇也不迟", "Check the error before your break"))
    : mainLightCtx === "yellow"
      ? (isDance ? t("有黄灯等你处理 · 处理完再跳也来得及", "Handle the yellow alert first, then move") : t("有黄灯等你处理 · 处理完再歇也不迟", "Handle the yellow alert first, then rest"))
      : mainLightCtx === "green"
        ? t("任务运行中", "Tasks running")
        : mainLightCtx === "unknown"
          ? (isDance ? t("主灯状态暂未同步 · 随时可活动", "Light status unavailable · Ready when you are") : t("主灯状态暂未同步 · 随时可歇", "Light status unavailable · Ready when you are"))
          : (isDance ? t("当前没有任务在跑 · 起来活动一下", "No active tasks. Time to move.") : t("当前没有任务在跑 · 现在歇最划算", "No active tasks. Time for a break."));

  return (
    <div className="break-actions-bar" role="group" aria-label={t("休息提醒操作", "Break actions")}>
      <div className="break-ctx-capsule" title={t("只读主灯状态 · 不记录", "Read-only status · Never logged")}>
        <span className={`break-ctx-dot break-ctx-${mainLightCtx === "unknown" ? "idle" : mainLightCtx}`} aria-hidden="true" />
        <span className="break-ctx-tag">{t("主灯", "Light")}</span>
        <span className="break-ctx-text">{ctxText}</span>
      </div>
      <div className="break-snooze-row">
        {options.map((minutes) => {
          const isQuickEscape = minutes === 3;
          const isDanceLast = isDance && minutes === 20;
          const quickLabel = isYellow
            ? (isDance ? t("处理完再去跳", "Handle alerts") : t("先处理黄灯", "Handle alerts"))
            : (isDance ? t("忙完这句", "Finish up") : t("发完这句", "Finish up"));
          return (
            <button
              key={minutes}
              type="button"
              className={`break-snooze-pill${isQuickEscape ? " break-snooze-hero" : ""}${isQuickEscape && isYellow ? " break-snooze-warn" : ""}`}
              onClick={() => onDelay(minutes)}
            >
              <b>+{minutes}m</b>
              {isQuickEscape && <span>{quickLabel}</span>}
              {isDanceLast && <><span className="break-snooze-moon" aria-hidden="true">☾</span><span>{t("今晚最后提醒", "Last tonight")}</span></>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function BreakIcon({ name }: { name: "settings" | "muted" | "sound" }) {
  const paths = {
    settings: "M10 3h4l.6 2.3 2 .9 2.1-.7 2 3.5-1.6 1.7v2.6l1.6 1.7-2 3.5-2.1-.7-2 .9L14 21h-4l-.6-2.3-2-.9-2.1.7-2-3.5 1.6-1.7v-2.6L3.3 9l2-3.5 2.1.7 2-.9z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
    sound: "M3 9h4l5-4v14l-5-4H3z M16 8q4 4 0 8 M19 5q7 7 0 14",
    muted: "M3 9h4l5-4v14l-5-4H3z M16 9l6 6m0-6-6 6",
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

export function BreakWindow() {
  const breakWindowIdentity = useMemo(currentBreakWindowIdentity, []);
  const [reminderActive, setReminderActive] = useState(false);
  const [phase, setPhase] = useState<BreakPhase>("bird");
  const [mode, setMode] = useState<BreakMode>("relax");
  const [mainLightCtx, setMainLightCtx] = useState<MainLightContext>("unknown");
  const [videoUnavailable, setVideoUnavailable] = useState(false);
  const [originalOnly, setOriginalOnly] = useState(false);
  const [customVideoFailed, setCustomVideoFailed] = useState(false);
  const [privateNotice, setPrivateFeatureMessage] = useState<null | [string, string]>(null);
  const privateFeatureMessage = privateNotice ? t(...privateNotice) : "";
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeFeatureConfigPayload>(SAFE_RUNTIME_FEATURE_DEFAULTS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const startVideoRequestedRef = useRef(false);
  const runtimeConfigRef = useRef<RuntimeFeatureConfigPayload>(SAFE_RUNTIME_FEATURE_DEFAULTS);
  const videoElement = useRef<HTMLVideoElement>(null);
  const mutePending = useRef(false);
  const lastVideoInteraction = useRef(-Infinity);
  const retiring = useRef(false);
  const flowGenerationRef = useRef(0);

  const copy = getBreakCopy(mode);

  // Only the native close/snooze below may retire a reminder. If animation
  // frames stop (sleep, hidden WebView, missing media), still honor the request.
  const pendingFlight = useRef<(() => void) | null>(null);
  const finishFlight = useCallback(() => pendingFlight.current?.(), []);
  const returnToLights = useCallback(() => {
    setSettingsOpen(false);
    setPhase("returning");
    startVideoRequestedRef.current = false;
    return new Promise<void>((resolve) => {
      const timer = window.setTimeout(finishFlight, 1800);
      pendingFlight.current = () => {
        window.clearTimeout(timer);
        pendingFlight.current = null;
        resolve();
      };
    });
  }, [finishFlight]);

  const resetBreakFlow = useCallback((nextMode: BreakMode = "relax") => {
    finishFlight();
    startVideoRequestedRef.current = false;
    retiring.current = false;
    setOriginalOnly(false);
    setMode(nextMode);
    setSettingsOpen(false);
    setPhase("bird");
    setVideoUnavailable(false);
    setCustomVideoFailed(false);
    setPrivateFeatureMessage(null);
  }, [finishFlight]);

  const startBreakFlow = useCallback((payload: { mode?: unknown } = {}) => {
    const nextMode = payload.mode === "dance" ? "dance" : "relax";
    flowGenerationRef.current += 1;
    resetBreakFlow(nextMode);
    setReminderActive(true);
  }, [resetBreakFlow]);

  const stopBreakFlow = useCallback((expectedGeneration: number) => {
    if (flowGenerationRef.current !== expectedGeneration) return;
    flowGenerationRef.current += 1;
    setReminderActive(false);
    resetBreakFlow();
  }, [resetBreakFlow]);

  useEffect(() => {
    if (!isTauri()) return;
    const controller = new AbortController();
    let stopListening: (() => void) | undefined;

    void establishBreakFrontendReady({
      listenForStart: () => listen<{ mode?: unknown } | null>("coding-lights-break-start", (event) => startBreakFlow(event.payload ?? {})),
      readRuntimeConfig: readRuntimeFeatureConfig,
      applyRuntimeConfig(config) {
        runtimeConfigRef.current = config;
        setRuntimeConfig(config);
      },
      notify: () => breakWindowIdentity
        ? notifyFrontendReady(breakWindowIdentity)
        : Promise.reject(new Error("break WebView identity is unavailable")),
      wait: waitForBreakFrontendReadyRetry,
      signal: controller.signal,
    })
      .then((cleanup) => {
        if (!cleanup) return;
        if (controller.signal.aborted) {
          cleanup();
          return;
        }
        stopListening = cleanup;
        // The native ready reply and the start event travel independently.
        // Stay transparent until the event selects the surface to display.
      })
      .catch(() => {
        if (!controller.signal.aborted && !flowGenerationRef.current) {
          setPrivateFeatureMessage(["无法连接提醒，请从托盘重新打开", "Connection lost. Reopen from the tray."]);
        }
      });

    return () => {
      controller.abort();
      stopListening?.();
    };
  }, [breakWindowIdentity, startBreakFlow]);

  // Browser-only visual preview hook (never active inside Tauri).
  useEffect(() => {
    if (isTauri()) return;
    const params = new URLSearchParams(window.location.search);
    const previewMode = params.get("breakPreview");
    if (previewMode !== "relax" && previewMode !== "dance") return;
    const previewCtx = params.get("breakCtx");
    if (previewCtx === "green" || previewCtx === "yellow" || previewCtx === "red" || previewCtx === "idle") {
      setMainLightCtx(previewCtx);
    }
    const previewConfig: RuntimeFeatureConfigPayload = {
      ...SAFE_RUNTIME_FEATURE_DEFAULTS,
      danceEnabled: previewMode === "dance",
    };
    runtimeConfigRef.current = previewConfig;
    setRuntimeConfig(previewConfig);
    startBreakFlow({ mode: previewMode });
    if (params.get("breakPhase") === "video") {
      setPhase("video");
    }
  }, [startBreakFlow]);

  // One-shot read-only main-light context fetch when reminder appears (zero polling, zero history).
  // Subscribe to authorization & backend status changes so revoking or switching hosts immediately
  // aborts in-flight requests, clears the WebView token cache, and resets stale host context.
  const setupContextKeyRef = useRef<string>("blocked");
  const [setupContextKey, setSetupContextKey] = useState<string>("blocked");
  const [portOccupied, setPortOccupied] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let setupSeq = 0;
    let backendSeq = 0;
    let unlistenSetup: (() => void) | undefined;
    let unlistenBackend: (() => void) | undefined;

    const applySetup = (status: SetupStatus | null | undefined, seq: number) => {
      if (!active || seq < setupSeq) return;
      setupSeq = seq;
      const nextKey = setupSessionKeyFor(status) ?? "blocked";
      if (setupContextKeyRef.current !== nextKey) {
        setupContextKeyRef.current = nextKey;
        setMainLightCtx("unknown");
        setSetupContextKey(nextKey);
      }
    };

    const applyBackend = (notice: string, seq: number) => {
      if (!active || seq < backendSeq) return;
      backendSeq = seq;
      const occupied = notice === "port-occupied";
      setPortOccupied(occupied);
      if (occupied) {
        setMainLightCtx("unknown");
      }
    };

    const syncBackendStatus = async () => {
      const seq = ++backendSeq;
      try {
        const notice = await invoke<string>("backend_status");
        applyBackend(typeof notice === "string" ? notice : "", seq);
      } catch {
        applyBackend("port-occupied", seq);
      }
    };

    void (async () => {
      try {
        unlistenSetup = await listen<SetupStatus>("setup-status-changed", (event) => {
          setupSeq += 1;
          applySetup(event.payload, setupSeq);
        });
        // Rust emits `backend-status-changed` with a unit `()` / `null` payload;
        // always re-read the authoritative string via `backend_status`.
        unlistenBackend = await listen("backend-status-changed", () => {
          void syncBackendStatus();
        });
        const initialSetupSeq = setupSeq;
        const [status] = await Promise.all([
          invoke<SetupStatus>("get_setup_status"),
          syncBackendStatus(),
        ]);
        applySetup(status, initialSetupSeq);
      } catch {
        if (active) {
          setupContextKeyRef.current = "blocked";
          setSetupContextKey("blocked");
          setMainLightCtx("unknown");
        }
      }
    })();

    return () => {
      active = false;
      unlistenSetup?.();
      unlistenBackend?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    if (!reminderActive || setupContextKey === "blocked" || portOccupied) {
      if (setupContextKey === "blocked" || portOccupied) {
        setMainLightCtx("unknown");
      }
      return;
    }
    let cancelled = false;
    void invoke<BreakWindowView | null>("get_break_view")
      .then((view) => {
        if (cancelled) return;
        setMainLightCtx(view ? deriveMainLightContext(view) : "unknown");
      })
      .catch(() => {
        if (!cancelled) setMainLightCtx("unknown");
      });
    return () => {
      cancelled = true;
    };
  }, [reminderActive, setupContextKey, portOccupied]);

  const finishBreak = useCallback(async (minutes?: number) => {
    if (retiring.current) return;
    retiring.current = true;
    const generation = flowGenerationRef.current;
    setPrivateFeatureMessage(null);
    if (reminderActive) await returnToLights();
    if (generation !== flowGenerationRef.current) return;
    try {
      if (minutes === undefined) await completeBreakWindow(breakWindowIdentity);
      else await delayBreakWindow(breakWindowIdentity, minutes);
      stopBreakFlow(generation);
    } catch {
      if (generation !== flowGenerationRef.current) return;
      retiring.current = false;
      setPhase("bird");
      setPrivateFeatureMessage(minutes === undefined
        ? ["无法关闭当前提醒，窗口保持可操作，应用不会后台重试", "Couldn’t close. Try again when ready."]
        : ["无法确认延后，当前提醒仍保留，应用不会自动重复写入", "Snooze unconfirmed. Reminder kept."]);
    }
  }, [breakWindowIdentity, stopBreakFlow, returnToLights, reminderActive]);
  const closeBreak = useCallback(() => finishBreak(), [finishBreak]);

  const startVideo = useCallback((original = false) => {
    if (startVideoRequestedRef.current || retiring.current) return;
    startVideoRequestedRef.current = true;
    // Local files have a URL immediately. Bundled films start when their blob is ready.
    flushSync(() => {
      setPrivateFeatureMessage(null);
      setVideoUnavailable(false);
      setOriginalOnly(original);
      setPhase("video");
    });
    const player = videoElement.current;
    if (player?.hasAttribute("src")) void player.play().catch(() => {
      if (videoElement.current === player && player.paused && !player.error) {
        setPrivateFeatureMessage(["播放被暂停，请点播放继续", "Paused. Press play to resume."]);
      }
    });
  }, []);

  const selectCustomVideo = useCallback(() => {
    setPrivateFeatureMessage(["请选择一个本地视频", "Choose a local video"]);
    void chooseAndImportBreakVideo()
      .then(async (result) => {
        if (result.outcome === "cancelled") {
          setPrivateFeatureMessage(runtimeConfigRef.current.breakVideoPath
            ? ["未更改，继续使用自定义视频", "Still using your video"]
            : ["未更改休息设置", "Break settings unchanged"]);
          return;
        }
        const config = await readRuntimeFeatureConfig();
        runtimeConfigRef.current = config;
        setRuntimeConfig(config);
        setOriginalOnly(false);
        setCustomVideoFailed(false);
        setVideoUnavailable(false);
        if (config.breakVideoPath) setSettingsOpen(false);
        setPrivateFeatureMessage(config.breakVideoPath
          ? ["已选择自定义视频", "Local video selected"]
          : ["视频未能安全导入，请重试", "Video import failed. Try again."]);
      })
      .catch(() => {
        setPrivateFeatureMessage(["无法保存该视频；请确认文件格式、大小和私有配置权限", "Check video format, size and permissions."]);
      });
  }, []);

  const useBundledVideo = useCallback(() => {
    void restoreBundledBreakVideo()
      .then(async () => {
        const config = await readRuntimeFeatureConfig();
        runtimeConfigRef.current = config;
        setRuntimeConfig(config);
        setOriginalOnly(false);
        setCustomVideoFailed(false);
        setVideoUnavailable(false);
        setSettingsOpen(false);
        if (!__CODING_LIGHTS_MEDIA__) {
          startVideoRequestedRef.current = false;
          setPhase("bird");
        }
        setPrivateFeatureMessage(__CODING_LIGHTS_MEDIA__
          ? ["已恢复使用内置眼操", "Built-in exercises restored"]
          : ["已恢复默认空格提醒", "Default Spaces reminder restored"]);
      })
      .catch(() => {
        setPrivateFeatureMessage(["暂时无法恢复默认设置，原视频设置未改变", "Couldn’t reset. Video settings unchanged."]);
      });
  }, []);

  const bird = phase === "bird" || phase === "returning";
  useEffect(() => {
    if (bird || !isTauri() || !reminderActive || !breakWindowIdentity) return;
    void invoke("break_surface", { identity: breakWindowIdentity, bird: false, returning: false }).catch(() => {
      setPrivateFeatureMessage(["无法调整窗口大小，按 Esc 退出", "Can’t resize. Press Esc to close."]);
    });
  }, [bird, reminderActive, breakWindowIdentity]);

  useEffect(() => {
    if (!reminderActive && !privateFeatureMessage) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "Escape") { event.preventDefault(); if (!event.repeat) closeBreak(); return; }
      if (!reminderActive || (event.key !== "Enter" && event.key !== " ")) return;
      if (event.target instanceof Element && event.target.closest("button,input,select,textarea,video,a,[contenteditable=true],[role=button]")) return;
      event.preventDefault();
      if (event.repeat) return;
      if (phase === "bird") { document.querySelector<HTMLButtonElement>(".bird-handle")?.click(); }
      else if (phase === "video" && videoElement.current) {
        const video = videoElement.current;
        if (video.paused) void video.play().catch(() => setPrivateFeatureMessage(["请点击播放按钮重试", "Press play to retry"]));
        else video.pause();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [reminderActive, privateFeatureMessage, phase, closeBreak]);

  const changeMute = async (muted: boolean) => {
    if ((isTauri() && !breakWindowIdentity) || mutePending.current || muted === runtimeConfigRef.current.videoMuted) return;
    mutePending.current = true;
    const generation = flowGenerationRef.current;
    try {
      if (isTauri()) await invoke("set_break_video_muted", { identity: breakWindowIdentity, muted });
      if (generation !== flowGenerationRef.current) return;
      const config = { ...runtimeConfigRef.current, videoMuted: muted };
      runtimeConfigRef.current = config;
      setRuntimeConfig(config);
      if (videoElement.current) videoElement.current.muted = muted;
    } catch {
      if (generation !== flowGenerationRef.current) return;
      if (videoElement.current) videoElement.current.muted = runtimeConfigRef.current.videoMuted;
      setPrivateFeatureMessage(["无法保存静音偏好，请检查私有配置后重试", "Can’t save mute setting. Check permissions."]);
    } finally { mutePending.current = false; }
  };

  const startBreakDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;

    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, select, input, textarea, video, .break-video-frame, .break-actions-bar, .break-top-actions, .break-video-popover")) {
      return;
    }

    event.preventDefault();
    void requestBreakDrag();
  }, []);

  const retryCustomMedia = useCallback(() => {
    setPrivateFeatureMessage(["正在重试自定义视频权限", "Checking video access…"]);
    void readRuntimeFeatureConfig(true).then((config) => {
      runtimeConfigRef.current = config;
      setRuntimeConfig(config);
      setCustomVideoFailed(false);
      setVideoUnavailable(false);
      setPrivateFeatureMessage(config.customMediaCapability === "available"
        ? ["自定义视频权限已恢复", "Video access restored"]
        : ["自定义视频权限不可用；请检查权限后重试", "Check video access and try again."]);
    });
  }, []);

  const customMediaUnavailable = runtimeConfig.customMediaCapability !== "available";
  const { customPath: customVideoPath, bundledUrl } = breakVideoFor(mode, runtimeConfig, customVideoFailed);
  const localSource = !originalOnly && customVideoPath ? localFileUrl(customVideoPath) : undefined;
  useEffect(() => {
    const player = videoElement.current;
    if (!__CODING_LIGHTS_MEDIA__ || phase !== "video" || !player || localSource || videoUnavailable) return;
    const controller = new AbortController();
    const { signal } = controller;
    void attachBundledTrack(player, bundledUrl, signal).then(() => {
      if (!signal.aborted) void player.play().catch(() => {
        if (!signal.aborted && player.paused && !player.error) setPrivateFeatureMessage(["播放被暂停，请点播放继续", "Paused. Press play to resume."]);
      });
    }, () => { if (!signal.aborted) setVideoUnavailable(true); });
    return () => controller.abort();
  }, [phase, bundledUrl, localSource, videoUnavailable]);
  const canDelay = mode === "relax" || runtimeConfig.danceEnabled;

  if (bird && reminderActive) {
    return <BreakBird
      key={flowGenerationRef.current}
      identity={breakWindowIdentity}
      dance={mode === "dance"}
      returning={phase === "returning"}
      onReturned={finishFlight}
      muted={runtimeConfig.videoMuted}
      custom={!!customVideoPath}
      customMediaUnavailable={customMediaUnavailable}
      error={privateFeatureMessage}
      onClose={closeBreak}
      onDelay={canDelay ? finishBreak : undefined}
      onVideo={startVideo}
      onChooseVideo={selectCustomVideo}
      onMute={changeMute}
      onDismissError={() => setPrivateFeatureMessage(null)}
    />;
  }
  if (!reminderActive && !privateFeatureMessage) return null;

  return (
    <main className={`break-window-shell break-mode-${mode} break-phase-${phase}`}>
      <section
        className="break-stage break-drag-surface"
        aria-label={copy.stageAriaLabel}
        onPointerDown={startBreakDrag}
      >
        {reminderActive && <BreakTrafficHeader copy={copy} mode={mode} phase={phase} />}
        {!reminderActive && privateFeatureMessage && (
          <p className="break-private-feature-note" role="status">{privateFeatureMessage}</p>
        )}

        <div className="break-top-actions">
          {phase === "video" && (
            <button
              className="break-icon-button"
              type="button"
              aria-label={runtimeConfig.videoMuted ? t("取消静音", "Unmute") : t("静音", "Mute")}
              aria-pressed={runtimeConfig.videoMuted}
              onClick={() => void changeMute(!runtimeConfig.videoMuted)}
            >
              <BreakIcon name={runtimeConfig.videoMuted ? "muted" : "sound"} />
            </button>
          )}
          {phase === "video" && mode === "relax" && (
            <button
              className="break-icon-button"
              type="button"
              aria-label={t("换视频设置", "Video settings")}
              aria-expanded={settingsOpen}
              aria-controls="break-video-settings"
              onClick={() => setSettingsOpen(!settingsOpen)}
            >
              <BreakIcon name="settings" />
            </button>
          )}
          <button
            className="break-icon-button"
            type="button"
            aria-label={t("结束休息", "End break")}
            title={t("结束休息 · Esc", "End break · Esc")}
            onClick={closeBreak}
          >
            ✕
          </button>
        </div>

        {phase === "video" && (
          <div className="break-video-view">
            <div className="break-video-frame">
              {videoUnavailable ? (
                <div className="break-video-fallback">
                  {mode === "dance" ? (
                    <strong>{t("运动视频暂时无法播放", "Movement video unavailable")}</strong>
                  ) : (
                    <>
                      <strong>{customVideoFailed ? t("自定义视频与内置眼操均暂时不可用", "No videos available") : t("内置眼操暂时无法播放", "Built-in video unavailable")}</strong>
                      <span>{t("可以选择自己的 MOV、MP4、M4V 或 WebM 视频", "Choose MOV, MP4, M4V or WebM.")}</span>
                    </>
                  )}
                </div>
              ) : (
                <video
                  key={localSource ?? bundledUrl}
                  src={localSource}
                  ref={videoElement}
                  muted={runtimeConfig.videoMuted}
                  onPointerDownCapture={() => { lastVideoInteraction.current = performance.now(); }}
                  onKeyDownCapture={() => { lastVideoInteraction.current = performance.now(); }}
                  onVolumeChange={(event) => {
                    // Ignore media initialization and programmatic volume events.
                    if (performance.now() - lastVideoInteraction.current < 1500) {
                      void changeMute(event.currentTarget.muted);
                    }
                  }}
                  controls
                  autoPlay={!!localSource}
                  playsInline
                  onEnded={closeBreak}
                  onError={() => {
                    if (!originalOnly && customVideoPath) {
                      setCustomVideoFailed(true);
                      if (!__CODING_LIGHTS_MEDIA__) {
                        startVideoRequestedRef.current = false;
                        setPhase("bird");
                        setPrivateFeatureMessage(["本地视频无法播放，可以换一个视频", "Can’t play this video. Choose another."]);
                      } else {
                        setPrivateFeatureMessage(["自定义视频不可用，已切换为内置眼操", "Using built-in exercises. Local video unavailable."]);
                      }
                      return;
                    }
                    setVideoUnavailable(true);
                  }}
                />
              )}
            </div>
            {privateFeatureMessage && (
              <p className="break-private-feature-note break-video-feature-note" role="status">
                {privateFeatureMessage}
              </p>
            )}
          </div>
        )}

        {phase === "video" && mode === "relax" && settingsOpen && (
          <BreakSettingsPopover
            customMediaUnavailable={customMediaUnavailable}
            customVideoPath={originalOnly ? null : customVideoPath}
            breakVideoConfigured={runtimeConfig.breakVideoConfigured}
            customVideoFailed={customVideoFailed}
            onSelectCustomVideo={selectCustomVideo}
            onUseBundledVideo={useBundledVideo}
            onRetryCustomMedia={retryCustomMedia}
          />
        )}

        {reminderActive && canDelay && (
          <BreakDelayBar
            mode={mode}
            mainLightCtx={mainLightCtx}
            onDelay={finishBreak}
          />
        )}
      </section>
    </main>
  );
}
