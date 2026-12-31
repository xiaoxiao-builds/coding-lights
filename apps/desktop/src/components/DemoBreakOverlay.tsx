import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../language";
import { attachBundledTrack } from "../break-reminder-mode";
import { guideRenderer, loadBird } from "../bird-motion";
import { birdCueAt, type BirdCue } from "../bird-cues";
import {
  arrive,
  clamp,
  entryFrames,
  flyBack,
  landing,
  paintBird,
  previewHome,
  returnFrames,
  type Pose,
} from "../bird-flight";
import "./break-bird.css";

export type DemoBreakMode = "relax" | "dance";
type BirdPhase = "loading" | "bird" | "returning";

const DEMO_MEDIA_BASE = "./media";
const DEMO_STAGE_WIDTH = 520;
const DEMO_LOAD_TIMEOUT_MS = 15_000;

function BirdCaption({ cue }: { cue: BirdCue }) {
  const { beat } = cue;
  return (
    <div className={cue.section ? "bird-caption" : "bird-caption bird-dialogue"}>
      {cue.section && (
        <div className="bird-section">
          <b>{cue.section}</b>
          {cue.phase !== cue.title && <span>{cue.phase}</span>}
        </div>
      )}
      <strong>{cue.title}</strong>
      {cue.lines && <span>{cue.lines}</span>}
      {beat && (
        <div className="bird-beats" role="img" aria-label={t(`第 ${beat} 拍`, `Beat ${beat}`)}>
          {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
            <span key={n} aria-hidden="true" className={n === beat ? "current" : n < beat ? "past" : ""}>
              {n}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function DemoBreakOverlay({
  mode,
  onClose,
}: {
  mode: DemoBreakMode;
  onClose: () => void;
}) {
  const dance = mode === "dance";
  const [phase, setPhase] = useState<BirdPhase>("loading");
  const [birdReady, setBirdReady] = useState(false);
  const [birdHover, setBirdHover] = useState(false);
  const [playback, setPlayback] = useState<"idle" | "playing" | "paused">("idle");
  const [cueTime, setCueTime] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [playbackError, setPlaybackError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const audioTrackRef = useRef<HTMLVideoElement>(null);
  const mutedRef = useRef(false);
  const poseRef = useRef<Pose | null>(null);
  const activeRef = useRef(false);
  const startingRef = useRef(false);
  const mediaFailedRef = useRef(false);
  const playRequestRef = useRef(0);
  const playSettledRef = useRef(0);
  const playTimeoutRef = useRef<number | null>(null);
  const attemptRef = useRef(0);

  const active = playback !== "idle";
  const paused = playback === "paused";
  mutedRef.current = muted;
  activeRef.current = active;
  attemptRef.current = attempt;

  const clearPlayTimeout = useCallback(() => {
    if (playTimeoutRef.current !== null) {
      window.clearTimeout(playTimeoutRef.current);
      playTimeoutRef.current = null;
    }
  }, []);

  const startPlayback = useCallback((player: HTMLVideoElement) => {
    player.muted = mutedRef.current;
    setPlaybackError("");
    startingRef.current = true;
    const requestId = ++playRequestRef.current;
    const capturedAttempt = attemptRef.current;
    clearPlayTimeout();
    playTimeoutRef.current = window.setTimeout(() => {
      if (playRequestRef.current !== requestId) return;
      playRequestRef.current += 1;
      playTimeoutRef.current = null;
      startingRef.current = false;
      mediaFailedRef.current = true;
      player.pause();
      setPlayback("idle");
      setCueTime(null);
      setPlaybackError(t("演示媒体就绪超时，请重试或收起。", "Demo media timed out before playback started. Retry or close."));
    }, DEMO_LOAD_TIMEOUT_MS);

    const handleStarted = () => {
      if (playSettledRef.current === requestId) return;
      if (playRequestRef.current !== requestId) {
        if (attemptRef.current === capturedAttempt) player.pause();
        return;
      }
      playSettledRef.current = requestId;
      clearPlayTimeout();
      startingRef.current = false;
      setPlayback("playing");
    };

    const handleFailed = () => {
      if (playRequestRef.current !== requestId) return;
      clearPlayTimeout();
      startingRef.current = false;
      mediaFailedRef.current = true;
      setPlayback("idle");
      setCueTime(null);
      setPlaybackError(t("当前浏览器无法播放演示音频，请重试或收起。", "Unable to play demo audio in this browser. Retry or close."));
    };

    void player.play()
      .then(handleStarted)
      .catch(() => {
        if (playRequestRef.current !== requestId) return;
        // If browser autoplay policy blocks unmuted playback on a non-gesture edge case, retry muted; surface failure if playback still fails.
        if (!player.muted) {
          player.muted = true;
          setMuted(true);
          return player.play().then(handleStarted).catch(handleFailed);
        }
        handleFailed();
      });
  }, [clearPlayTimeout]);

  const retryLoad = useCallback(() => {
    playRequestRef.current += 1;
    clearPlayTimeout();
    startingRef.current = false;
    mediaFailedRef.current = false;
    const track = audioTrackRef.current;
    if (track) {
      track.pause();
      track.currentTime = 0;
    }
    setPlayback("idle");
    setCueTime(null);
    setPlaybackError("");
    setLoadError("");
    setBirdReady(false);
    setPhase("loading");
    setAttempt((count) => count + 1);
  }, [clearPlayTimeout]);

  // Keep the fixed 520x416 bird coordinate stage scaled cleanly inside narrow/mobile viewports.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const syncScale = () => {
      const width = viewport.clientWidth;
      const scale = width > 0 ? Math.min(1, width / DEMO_STAGE_WIDTH) : 1;
      viewport.style.setProperty("--demo-bird-scale", String(scale));
    };
    syncScale();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncScale);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  const triggerClose = useCallback(() => {
    playRequestRef.current += 1;
    clearPlayTimeout();
    startingRef.current = false;
    mediaFailedRef.current = false;
    const track = audioTrackRef.current;
    if (track) {
      track.pause();
      track.currentTime = 0;
    }
    setPlayback("idle");
    setCueTime(null);
    setPlaybackError("");
    setLoadError("");
    if (phase === "bird" && birdReady && !loadError) {
      setPhase("returning");
      return;
    }
    onClose();
  }, [birdReady, clearPlayTimeout, loadError, onClose, phase]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        triggerClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [triggerClose]);

  const returning = phase === "returning";

  useEffect(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    const player = audioTrackRef.current;
    if (!canvas || !stage || !player) return;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    const controller = new AbortController();
    const { signal } = controller;
    let guide: ReturnType<typeof guideRenderer> | undefined;
    let rafHandle = 0;
    let lastFrameKey = "";
    let landed = returning;
    let firstFramePainted = false;
    let shownCue: BirdCue | null = null;
    if (!returning) {
      playRequestRef.current += 1;
      clearPlayTimeout();
      startingRef.current = false;
      mediaFailedRef.current = false;
      setBirdReady(false);
      setCueTime(null);
      setPlaybackError("");
      setLoadError("");
      stage.style.opacity = "0";
    } else {
      playRequestRef.current += 1;
      clearPlayTimeout();
      startingRef.current = false;
      player.pause();
      setPlayback("idle");
    }

    function fail() {
      if (signal.aborted) return;
      player?.pause();
      clearTimeout(timeout);
      cancelAnimationFrame(rafHandle);
      if (returning) {
        onClose();
        return;
      }
      setPlayback("idle");
      setCueTime(null);
      setBirdReady(false);
      setPhase("loading");
      setLoadError(t("小鸟演示媒体加载超时或解码失败，请重试或收起。", "Demo media timed out or failed to decode. Retry or close."));
    }

    const timeout = window.setTimeout(() => {
      fail();
      controller.abort();
    }, DEMO_LOAD_TIMEOUT_MS);

    const home = { ...previewHome, x: 430, y: 12 };
    const perch = landing(home);
    const [guideX, captionX] = perch.x >= 260 ? [375, 145] : [145, 375];
    const startPose: Pose = poseRef.current ?? { x: perch.x, y: perch.feet - 76, scale: 0.54, angle: 0, opacity: 1 };
    const trackPath = dance ? `${DEMO_MEDIA_BASE}/dance-break.mp4` : `${DEMO_MEDIA_BASE}/eye-guide.mp4`;

    void Promise.all([
      loadBird("flight", signal, DEMO_MEDIA_BASE),
      returning ? Promise.resolve(null) : loadBird(dance ? "dance" : "eye", signal, DEMO_MEDIA_BASE),
      returning ? Promise.resolve() : attachBundledTrack(player, trackPath, signal, startPlayback),
    ]).then(([flight, routine]) => {
      if (signal.aborted) return;
      if (!ctx) throw new Error("Missing canvas");
      setPhase((current) => (current === "loading" ? "bird" : current));
      stage.style.setProperty("--caption-x", `${captionX}px`);
      stage.style.setProperty("--feet", `${perch.feet}px`);
      let center = perch.x;
      stage.parentElement?.style.setProperty("--menu-x", `${center}px`);
      stage.parentElement?.style.setProperty("--menu-y", `${perch.feet - 219}px`);
      const began = performance.now();

      const step = async (now: number) => {
        if (signal.aborted) return;
        const elapsed = Math.max(0, (now - began) / 1000);
        const frame = Math.floor(elapsed * 30);
        if (returning && frame >= returnFrames) {
          stage.style.opacity = "0";
          onClose();
          return;
        }
        const isActive = !returning && activeRef.current;
        const flying = returning || (!isActive && frame < entryFrames);
        const guiding = isActive && !dance;
        const tSec = isActive ? player.currentTime : Math.max(0, elapsed - entryFrames / 30);
        const eyeTime = tSec + 1.35;
        const idx = flying
          ? (returning ? entryFrames + frame : frame)
          : guiding
            ? Math.floor(tSec * 25)
            : dance
              ? Math.min(1799, Math.floor((isActive ? tSec : tSec % 12) * 30))
              : Math.min(239, Math.floor((eyeTime < 8 ? eyeTime : 5.45 + ((eyeTime - 8) % 2.55)) * 30));
        const key = `${flying}/${isActive}/${idx}`;
        if (lastFrameKey !== key && (!guiding || player.readyState >= 2)) {
          const sample = guiding ? null : await (flying ? flight : routine!)(idx);
          try {
            if (signal.aborted) return;
            const scale = guiding ? 0.65 : isActive ? 0.625 : dance ? 0.59 : 0.54;
            const x = guiding
              ? perch.x + (guideX - perch.x) * clamp(tSec / 0.32)
              : perch.x;
            if (center !== x) {
              center = x;
              stage.parentElement?.style.setProperty("--menu-x", `${x}px`);
            }
            const lead = dance ? 118 * (1 - clamp((tSec - 1.1) / 2.1)) : 0;
            const current = returning
              ? flyBack(home, startPose, elapsed)
              : flying
                ? arrive(home, elapsed)
                : { x: x - lead * scale, y: perch.feet - 142 * scale, scale, angle: 0, opacity: 1 };
            const image = sample?.image ?? (guide ??= guideRenderer())(player);
            paintBird(ctx, image, home, current, flying && home.side < 0);
            const offset = flying || !sample ? 0 : (sample.center - 320 - lead) * scale;
            poseRef.current = flying ? current : { ...current, x: x + offset };
            const nextCue = isActive ? birdCueAt(dance, tSec) : null;
            if (nextCue !== shownCue) {
              shownCue = nextCue;
              setCueTime(nextCue ? tSec : null);
            }
            stage.style.setProperty("--bird-x", `${offset}px`);
            const contact = returning ? 0 : clamp((elapsed - 1.87) / 0.13);
            stage.style.setProperty(
              "--contact",
              String(contact * (1 - clamp((293 - (sample?.bottom ?? 293)) / 52) * 0.75)),
            );
            stage.style.opacity = String(current.opacity);
            if (!firstFramePainted) {
              firstFramePainted = true;
              clearTimeout(timeout);
            }
            if (!landed && !returning && (!flying || elapsed >= 2.02)) {
              landed = true;
              setBirdReady(true);
            }
            lastFrameKey = key;
          } finally {
            sample?.image.close();
          }
        }
        rafHandle = requestAnimationFrame((ts) => {
          void step(ts).catch(fail);
        });
      };
      return step(began);
    }).catch(fail);

    return () => {
      playRequestRef.current += 1;
      clearPlayTimeout();
      startingRef.current = false;
      clearTimeout(timeout);
      controller.abort();
      cancelAnimationFrame(rafHandle);
    };
  }, [attempt, clearPlayTimeout, dance, onClose, returning, startPlayback]);

  const togglePlay = useCallback(() => {
    if (!birdReady || phase !== "bird" || startingRef.current) return;
    if (mediaFailedRef.current) {
      retryLoad();
      return;
    }
    const player = audioTrackRef.current;
    if (!player || !player.src) {
      retryLoad();
      return;
    }
    if (!player.paused) {
      player.pause();
      return;
    }
    if (player.ended) player.currentTime = 0;
    startPlayback(player);
  }, [birdReady, phase, retryLoad, startPlayback]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (audioTrackRef.current) audioTrackRef.current.muted = next;
  };

  const cue = cueTime === null ? null : birdCueAt(dance, cueTime);
  const dialogue = Boolean(cue && !cue.section);
  const actionLabel = active
    ? (paused ? t("继续", "Resume") : t("暂停", "Pause"))
    : dance
      ? t("开跳一分钟", "Dance · 1 min")
      : t("跟空格做眼操", "Start eye exercises");
  const birdLabel = active
    ? (paused ? t("点我继续", "Resume") : t("点我暂停", "Pause"))
    : dance
      ? t("点我，在桌面跳一分钟", "Dance for a minute")
      : t("点我做眼操 · 空格领操", "Eye exercises with Spaces");
  const birdWords = birdHover || active
    ? birdLabel
    : dance
      ? t("起来，跟我跳一分钟！", "Dance with me!")
      : t("眼睛累了吧？换我值班。", "Tired eyes? I’ll keep watch.");

  return (
    <div
      className="demo-break-backdrop"
      role="dialog"
      aria-modal="false"
      aria-label={dance ? t("空格运动提醒", "Spaces movement break") : t("空格眼保健操提醒", "Spaces eye exercises")}
    >
      <div ref={viewportRef} className="demo-bird-viewport">
        <button
          type="button"
          className="demo-bird-dismiss"
          aria-label={t("收起", "Close")}
          title={t("收起 · Esc", "Close · Esc")}
          onClick={triggerClose}
        >
          ✕
        </button>
        <div className="demo-bird-frame">
          <video
            ref={audioTrackRef}
            className="bird-track"
            aria-hidden="true"
            tabIndex={-1}
            muted={muted}
            playsInline
            onPlay={() => {
              // The DOM `play` event fires before media is ready; keep the start timeout armed until `playing` or play() settles.
              if (mediaFailedRef.current || startingRef.current) return;
              setPlayback("playing");
              setPlaybackError("");
            }}
            onPlaying={() => {
              const track = audioTrackRef.current;
              if (mediaFailedRef.current || !track?.src || track.paused) return;
              if (startingRef.current) {
                playSettledRef.current = playRequestRef.current;
              }
              clearPlayTimeout();
              startingRef.current = false;
              setPlayback("playing");
              setPlaybackError("");
            }}
            onPause={() => setPlayback((state) => (state === "playing" ? "paused" : state))}
            onEnded={() => {
              setPlayback("idle");
              setCueTime(null);
            }}
            onError={() => {
              if (phase === "returning" || !audioTrackRef.current?.src) return;
              playRequestRef.current += 1;
              clearPlayTimeout();
              startingRef.current = false;
              mediaFailedRef.current = true;
              setPlayback("idle");
              setCueTime(null);
              setPlaybackError(t("演示媒体加载或解码失败，请重试或收起。", "Demo media failed to load or decode. Retry or close."));
            }}
          />
          {phase === "loading" && !loadError && (
            <div className="demo-bird-loading" role="status">
              <span>{t("正在唤出空格…", "Calling Spaces…")}</span>
              <button type="button" className="demo-bird-loading-close" onClick={triggerClose}>
                {t("取消", "Cancel")}
              </button>
            </div>
          )}
          {loadError && (
            <div className="demo-bird-loading demo-bird-load-error" role="alert">
              <span>{loadError}</span>
              <div className="demo-bird-load-actions">
                <button type="button" className="demo-bird-loading-close" onClick={retryLoad}>
                  {t("重试", "Retry")}
                </button>
                <button type="button" className="demo-bird-loading-close" onClick={onClose}>
                  {t("收起", "Close")}
                </button>
              </div>
            </div>
          )}
          {playbackError && phase === "bird" && (
            <div className="demo-bird-error" role="alert">
              <span>{playbackError}</span>
              <div className="demo-bird-load-actions">
                <button type="button" className="demo-bird-loading-close" onClick={retryLoad}>
                  {t("重试", "Retry")}
                </button>
                <button type="button" className="demo-bird-loading-close" onClick={triggerClose}>
                  {t("收起", "Close")}
                </button>
              </div>
            </div>
          )}
          <main className="bird-window">
            <div ref={stageRef} className="bird-stage">
              <button
                type="button"
                disabled={phase === "returning" || !birdReady}
                className="bird-handle"
                aria-label={birdLabel}
                onClick={togglePlay}
              >
                <canvas
                  ref={canvasRef}
                  width="640"
                  height="360"
                  aria-hidden="true"
                  tabIndex={-1}
                  onMouseEnter={() => setBirdHover(true)}
                  onMouseLeave={() => setBirdHover(false)}
                />
                {birdReady && phase === "bird" && !dialogue && (!active || paused || birdHover) && (
                  <span className="bird-words">{birdWords}</span>
                )}
              </button>
              {active && cue && phase === "bird" && <BirdCaption cue={cue} />}
            </div>
            {birdReady && phase === "bird" && (
              <div className="bird-tools">
                <button type="button" onClick={togglePlay}>
                  {actionLabel}
                </button>
                <button type="button" onClick={toggleMute}>
                  {muted ? t("开声", "Unmute") : t("静音", "Mute")}
                </button>
                <button type="button" onClick={triggerClose}>
                  {t("收起", "Close")}
                </button>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
