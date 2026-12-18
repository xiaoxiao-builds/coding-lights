import { t } from "../language.ts";
import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  BREAK_DELAY_OPTIONS_MINUTES,
  DANCE_DELAY_OPTIONS_MINUTES,
  requestBreakDrag,
  type BreakWindowIdentity,
} from "../break-config";
import { attachBundledTrack } from "../break-reminder-mode";
import { guideRenderer, loadBird } from "../bird-motion";
import { birdCueAt, type BirdCue } from "../bird-cues";
import { renderSourceBirdFrame } from "../bird-fallback";
import {
  arrive, clamp, entryFrames, flyBack, landing, paintBird, previewHome, returnFrames,
  type BirdHome, type Pose,
} from "../bird-flight";
import "./break-bird.css";

function BirdCaption({ cue }: { cue: BirdCue }) {
  const { beat } = cue;
  return <div className={cue.section ? "bird-caption" : "bird-caption bird-dialogue"}>
    {cue.section && <div className="bird-section">
      <b>{cue.section}</b>{cue.phase !== cue.title && <span>{cue.phase}</span>}
    </div>}
    <strong>{cue.title}</strong>
    {cue.lines && <span>{cue.lines}</span>}
    {beat && <div className="bird-beats" role="img" aria-label={t(`第 ${beat} 拍`, `Beat ${beat}`)}>
      {[1, 2, 3, 4, 5, 6, 7, 8].map(n =>
        <span key={n} aria-hidden="true" className={n === beat ? "current" : n < beat ? "past" : ""}>{n}</span>)}
    </div>}
  </div>;
}

export function BreakBird({
  identity,
  dance,
  muted,
  custom,
  customMediaUnavailable = false,
  error,
  hasMedia = __CODING_LIGHTS_MEDIA__,
  onVideo,
  onChooseVideo,
  onDelay,
  returning,
  onReturned,
  onClose,
  onMute,
  onDismissError,
}: {
  identity: BreakWindowIdentity | null;
  dance: boolean;
  returning: boolean;
  onReturned: () => void;
  muted: boolean;
  custom: boolean;
  customMediaUnavailable?: boolean;
  error: string;
  hasMedia?: boolean;
  onVideo: (original?: boolean) => void;
  onChooseVideo?: () => void;
  onDelay?: (minutes: number) => void;
  onClose: () => void;
  onMute: (muted: boolean) => void;
  onDismissError: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const track = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const starting = useRef(false);
  const [menu, setMenu] = useState(false);
  const [hover, setHover] = useState(false);
  const [failed, setFailed] = useState(false);
  const [cueTime, setCueTime] = useState<number | null>(null);
  const cue = cueTime === null ? null : birdCueAt(dance, cueTime);
  const [playback, setPlayback] = useState<"idle" | "playing" | "paused">("idle");
  const active = playback !== "idle";
  const paused = playback === "paused";
  const hold = useRef(false);
  hold.current = menu || hover || !!error;
  const motion = useRef(active);
  motion.current = active;

  const pose = useRef<Pose | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (failed) {
      if (returning) onReturned();
      return;
    }
    const el = canvas.current!;
    const root = stage.current!;
    const player = track.current;
    let guide: ReturnType<typeof guideRenderer> | undefined;
    const ctx = el.getContext("2d", { willReadFrequently: true });
    const controller = new AbortController();
    const signal = controller.signal;
    let handle = 0;
    let lastFrame = "";
    let shown: BirdCue | null = null;
    let landed = false;
    setCueTime(null);
    setReady(false);
    root.style.opacity = "0";
    if (returning) {
      player?.pause();
      setMenu(false);
      setPlayback("idle");
    }
    const timeout = window.setTimeout(() => { fail(); controller.abort(); }, 12_000);
    const layout = isTauri() && identity
      ? invoke<BirdHome | null>("break_surface", { identity, bird: true, returning })
      : Promise.resolve(previewHome);
    const trackPath = dance ? "/media/dance-break.mp4" : "/media/eye-guide.mp4";
    const resources = hasMedia
      ? Promise.all([
          layout,
          loadBird("flight", signal),
          returning ? null : loadBird(dance ? "dance" : "eye", signal),
          returning || custom || !player ? null : attachBundledTrack(player, trackPath, signal),
        ])
      : Promise.all([layout, null, null, null] as const);

    void resources.then(([position, flight, routine]) => {
      if (signal.aborted) return;
      clearTimeout(timeout);
      if (!ctx) throw Error("Missing canvas");
      const home = position ?? { ...previewHome, visible: false };
      const perch = landing(home);
      const [dx, dy] = home.previous ?? [0, 0];
      const start = pose.current
        ? { ...pose.current, x: pose.current.x + dx, y: pose.current.y + dy }
        : { x: dx + 360, y: dy + 210, angle: 0, scale: 0.54, opacity: 1 };
      // Stay on the nearer side of the 520-point stage and leave the other half for instructions.
      const [guideX, captionX] = perch.x >= 260 ? [375, 145] : [145, 375];
      root.style.setProperty("--caption-x", `${captionX}px`);
      root.style.setProperty("--feet", `${perch.feet}px`);
      let center = perch.x;
      root.parentElement!.style.setProperty("--menu-x", `${center}px`);
      root.parentElement!.style.setProperty("--menu-y", `${perch.feet - 219}px`);

      let sourceCanvas: HTMLCanvasElement | undefined;
      let sourceCtx: CanvasRenderingContext2D | null = null;
      if (!hasMedia) {
        sourceCanvas = document.createElement("canvas");
        sourceCanvas.width = 640;
        sourceCanvas.height = 360;
        sourceCtx = sourceCanvas.getContext("2d");
        if (!sourceCtx) throw Error("Missing source bird canvas");
      }

      const began = performance.now();
      const step = async (now: number) => {
        if (signal.aborted) return;
        const elapsed = Math.max(0, (now - began) / 1000);
        const activeNow = hasMedia && motion.current && !returning;
        const frame = Math.floor(elapsed * 30);
        if (returning && frame >= returnFrames) {
          root.style.opacity = "0";
          onReturned();
          return;
        }
        if (!returning && !activeNow && !starting.current && !hold.current && !drag.current && elapsed > 16) {
          onClose();
          return;
        }
        const flying = returning || (!activeNow && frame < entryFrames);

        if (!hasMedia) {
          const key = `src/${flying}/${frame}`;
          if (lastFrame !== key) {
            const metrics = renderSourceBirdFrame(sourceCtx!, { elapsed, flying, dance });
            const scale = dance ? 0.59 : 0.54;
            const current = returning
              ? flyBack(home, start, elapsed)
              : flying
                ? arrive(home, elapsed)
                : { x: perch.x, y: perch.feet - 142 * scale, scale, angle: 0, opacity: 1 };
            paintBird(ctx, sourceCanvas!, home, current, flying && home.side < 0);
            pose.current = current;
            root.style.setProperty("--bird-x", "0px");
            const contact = returning ? 0 : clamp((elapsed - 1.87) / 0.13);
            root.style.setProperty("--contact", String(contact * (1 - clamp((293 - metrics.bottom) / 52) * 0.75)));
            root.style.opacity = String(current.opacity);
            if (!landed && !returning && (!flying || elapsed >= 2.02)) {
              landed = true;
              setReady(true);
            }
            lastFrame = key;
          }
          handle = requestAnimationFrame(time => { void step(time).catch(fail); });
          return;
        }

        const guiding = activeNow && !dance;
        const currentTime = activeNow && player ? player.currentTime : Math.max(0, elapsed - entryFrames / 30);
        const eyeTime = currentTime + 1.35;
        const idx = flying ? (returning ? entryFrames + frame : frame)
          : guiding ? Math.floor(currentTime * 25)
          : dance ? Math.min(1799, Math.floor((activeNow ? currentTime : currentTime % 12) * 30))
          : Math.min(239, Math.floor((eyeTime < 8 ? eyeTime : 5.45 + (eyeTime - 8) % 2.55) * 30));
        const key = [flying, activeNow, idx].join("/");
        if (lastFrame !== key && (!guiding || (player && player.readyState >= 2))) {
          const sample = guiding ? null : await (flying ? flight! : routine!)(idx);
          try {
            if (signal.aborted) return;
            const scale = guiding ? 0.65 : activeNow ? 0.625 : dance ? 0.59 : 0.54;
            const x = guiding ? perch.x + (guideX - perch.x) * clamp(currentTime / 0.32) : perch.x;
            if (center !== x) {
              center = x;
              root.parentElement!.style.setProperty("--menu-x", `${x}px`);
            }
            // The choreography starts to the right of the film's centre.
            const lead = dance ? 118 * (1 - clamp((currentTime - 1.1) / 2.1)) : 0;
            const current = returning ? flyBack(home, start, elapsed)
              : flying ? arrive(home, elapsed)
              : { x: x - lead * scale, y: perch.feet - 142 * scale, scale, angle: 0, opacity: 1 };
            const image = sample?.image ?? (guide ??= guideRenderer())(player!);
            paintBird(ctx, image, home, current, flying && home.side < 0);
            const offset = flying || !sample ? 0 : (sample.center - 320 - lead) * scale;
            pose.current = flying ? current : { ...current, x: x + offset };
            const next = activeNow ? birdCueAt(dance, currentTime) : null;
            if (next !== shown) {
              shown = next;
              setCueTime(next ? currentTime : null);
            }
            root.style.setProperty("--bird-x", `${offset}px`);
            const contact = returning ? 0 : clamp((elapsed - 1.87) / 0.13);
            root.style.setProperty("--contact", String(contact * (1 - clamp((293 - (sample?.bottom ?? 293)) / 52) * 0.75)));
            root.style.opacity = String(current.opacity);
            if (!landed && !returning && (!flying || elapsed >= 2.02)) {
              landed = true;
              setReady(true);
            }
            lastFrame = key;
          } finally { sample?.image.close(); }
        }
        handle = requestAnimationFrame(time => { void step(time).catch(fail); });
      };
      return step(began);
    }).catch(fail);

    function fail() {
      if (signal.aborted) return;
      player?.pause();
      clearTimeout(timeout);
      cancelAnimationFrame(handle);
      if (returning) onReturned();
      else setFailed(true);
    }
    return () => {
      clearTimeout(timeout);
      controller.abort();
      cancelAnimationFrame(handle);
    };
  }, [identity, dance, custom, hasMedia, onClose, failed, returning, onReturned]);

  // A transparent WebView can still intercept a click. Probe only while
  // the bird is on screen, and pass through pixels outside the silhouette.
  useEffect(() => {
    if (!isTauri() || !identity || returning) return;
    let stopped = false;
    let timer = 0;
    let ignoring: boolean | undefined;
    async function check(ignore?: boolean) {
      try {
        const point = await invoke<[number, number] | null>("bird_pointer", { identity, ignore: ignore ?? null });
        if (stopped) return;
        if (ignore !== undefined) ignoring = ignore;
        const el = canvas.current;
        const target = point && document.elementFromPoint(...point);
        let hit = !!target?.closest(".bird-words,.bird-menu,.bird-tools,.bird-fallback");
        if (point && target === el && el) {
          const rect = el.getBoundingClientRect();
          const x = (point[0] - rect.x) * 640 / rect.width;
          const y = (point[1] - rect.y) * 360 / rect.height;
          hit = (el.getContext("2d")?.getImageData(x, y, 1, 1).data[3] ?? 0) > 35;
        }
        setHover(hit);
        const pass = !hit && !drag.current;
        if (pass !== ignoring) { void check(pass); return; }
      } catch { if (stopped) return; }
      timer = window.setTimeout(() => void check(), 45);
    }
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [identity, returning]);

  const canPlayVideo = hasMedia || custom;

  const toggle = () => {
    setMenu(false);
    if (returning || starting.current || (!ready && !failed)) return;
    if (!hasMedia) {
      if (custom) onVideo();
      else onClose();
      return;
    }
    if (custom || failed) { onVideo(); return; }
    const player = track.current;
    if (!player || !player.src) return;
    if (!player.paused) { player.pause(); return; }
    starting.current = true;
    player.muted = muted;
    void player.play()
      .catch(() => { if (player === track.current && player.hasAttribute("src")) setFailed(true); })
      .finally(() => { starting.current = false; });
  };

  const action = paused ? t("继续", "Resume") : active ? t("暂停", "Pause") : t("播放", "Play");
  const label = !hasMedia
    ? (custom
      ? t("点我播放本地视频", "Play local video")
      : dance
        ? t("点我收起", "Close reminder")
        : t("点我收起", "Close reminder"))
    : active ? t(`点我${action}`, action)
    : dance ? t("点我，在桌面跳一分钟", "Dance for a minute")
    : custom ? t("点我播放本地视频", "Play local video")
    : t("点我做眼操 · 8 分钟", "Eye exercises · 8 min");

  const wordsNow = !hasMedia
    ? (custom
      ? t("点我播放本地视频", "Play local video")
      : hover
        ? t("点我收起 · 右键更多", "Click to close · Right-click for options")
        : dance
          ? t("起来，活动一下肩颈！", "Stand up and stretch!")
          : t("眼睛累了吧？望望远处。", "Tired eyes? Look into the distance."))
    : (hover || active || custom
      ? label
      : dance
        ? t("起来，跟我跳一分钟！", "Dance with me!")
        : t("眼睛累了吧？换我值班。", "Tired eyes? I’ll keep watch."));

  const dialogue = cue && !cue.section;
  const canChooseLocal = !hasMedia && !dance && !customMediaUnavailable && Boolean(onChooseVideo);
  const delayOptions = dance ? DANCE_DELAY_OPTIONS_MINUTES : BREAK_DELAY_OPTIONS_MINUTES;

  return <main className="bird-window" onContextMenu={e => { e.preventDefault(); if (!returning && (ready || failed)) setMenu(!menu); }}>
    {hasMedia && (
      <video className="bird-track" aria-hidden="true" tabIndex={-1} ref={track} muted={muted} preload="auto" playsInline
        onPlaying={() => setPlayback("playing")}
        onPause={e => { if (!returning && !e.currentTarget.ended && e.currentTarget.hasAttribute("src")) setPlayback("paused"); }}
        onEnded={onClose}
        onError={e => { if (e.currentTarget.hasAttribute("src")) setFailed(true); }} />
    )}
    <div ref={stage} className="bird-stage">
      {!failed && <button type="button" disabled={returning || !ready} className="bird-handle" aria-label={label}
        onClick={e => { if (menu) setMenu(false); else if (e.detail === 0 || !moved.current) toggle(); }}
        onPointerDown={e => {
          if (e.button !== 0) return;
          drag.current = { x: e.screenX, y: e.screenY };
          moved.current = false;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          const start = drag.current;
          if (!start || !(e.buttons & 1) || Math.hypot(e.screenX - start.x, e.screenY - start.y) < 5) return;
          drag.current = null;
          moved.current = true;
          void requestBreakDrag();
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}>
        <canvas ref={canvas} width="640" height="360" aria-hidden="true" tabIndex={-1}
          onMouseEnter={() => { if (!isTauri()) setHover(true); }}
          onMouseLeave={() => { if (!isTauri()) setHover(false); }} />
        {ready && !returning && !menu && !error && !dialogue && (!active || paused || hover) &&
          <span className="bird-words">{wordsNow}</span>}
      </button>}
      {active && cue && !failed && !returning && !error && !(menu && dialogue) && <BirdCaption cue={cue} />}
    </div>
    {!returning && (failed || error) && !menu && <div className="bird-fallback">
      {error && <div role="alert">{error}</div>}
      {failed && canPlayVideo && <button type="button" onClick={() => onVideo()}>{t(`播放${dance ? "运动" : "眼操"}视频`, "Play video")}</button>}
      {error && <button type="button" onClick={onDismissError}>{t("知道了", "Got it")}</button>}
      <button type="button" onClick={onClose}>{t("关闭", "Close")}</button>
    </div>}
    {ready && !returning && !failed && !error && !menu && (!active || paused || muted) && (
      <div className="bird-tools">
        {hasMedia ? (
          <>
            {dialogue && paused && <button type="button" onClick={toggle}>{t("继续", "Resume")}</button>}
            <button type="button" onClick={() => onVideo(true)} title={t("从头播放完整视频", "Play the full video from the start")}>{t("原片", "Original")}</button>
            {!custom && <button type="button" onClick={() => onMute(!muted)}>{muted ? t("开声", "Unmute") : t("静音", "Mute")}</button>}
          </>
        ) : (
          <>
            {custom && <button type="button" onClick={() => onVideo()}>{t("播放视频", "Play video")}</button>}
            {!custom && canChooseLocal && <button type="button" onClick={onChooseVideo}>{t("选视频", "Choose video")}</button>}
            {onDelay && <button type="button" onClick={() => setMenu(true)}>{t("稍后", "Snooze")}</button>}
            <button type="button" onClick={onClose}>{t("收起", "Close")}</button>
          </>
        )}
      </div>
    )}
    {!returning && menu && <div className="bird-menu" role="group" aria-label={t("休息选项", "Break options")}>
      {canPlayVideo && <button type="button" onClick={toggle}>{failed ? t("播放", "Play") : action}</button>}
      {!custom && canChooseLocal && <button type="button" onClick={() => { setMenu(false); onChooseVideo?.(); }}>{t("选择本地视频…", "Choose a local video…")}</button>}
      {onDelay && delayOptions.map((minutes) => (
        <button key={minutes} type="button" onClick={() => { setMenu(false); onDelay(minutes); }}>
          {t(`稍后提醒（+${minutes}m）`, `Snooze +${minutes}m`)}
        </button>
      ))}
      <button type="button" onClick={onClose}>{t("退出", "Exit")}</button>
    </div>}
  </main>;
}
