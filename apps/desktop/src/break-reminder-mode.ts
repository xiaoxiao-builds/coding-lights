import type { RuntimeFeatureConfigPayload } from "./break-config";
import { languageSnapshot, subscribeLanguage } from "./language.ts";

export type BreakMode = "relax" | "dance";

// The native scheduler resolves automatic reminders before opening a window.
// The local exercise selected by the user belongs only to eye breaks.
export function breakVideoFor(mode: BreakMode, config: RuntimeFeatureConfigPayload, customFailed: boolean) {
  if (mode === "dance") return { customPath: null, bundledUrl: "/media/dance-break.mp4" };
  const customPath = config.customMediaCapability === "available" && !customFailed
    ? config.breakVideoPath : null;
  return { customPath, bundledUrl: "/media/eye-break.mp4" };
}

// Keep narration, animation and controls on one media clock.
function moviePath(path: string) {
  if (languageSnapshot().language === "en") {
    if (path.endsWith("/media/eye-guide.mp4")) return `${path.slice(0, -4)}.en.mp4`;
    if (path.endsWith("/media/eye-break.mp4")) return `${path.slice(0, -4)}.en.mp4`;
  }
  return path;
}

// Tauri returns the full resource even for byte ranges. Give WebKit a seekable blob.
async function readMovie(path: string, signal: AbortSignal) {
  const response = await fetch(path, { signal });
  if (!response.ok) throw Error("Missing break media");
  return response.blob();
}

export async function attachBundledTrack(
  player: HTMLVideoElement,
  path: string,
  signal: AbortSignal,
  resumePlayback?: (player: HTMLVideoElement) => void,
) {
  let current = moviePath(path);
  let data = await readMovie(current, signal);
  while (!signal.aborted && current !== moviePath(path)) {
    current = moviePath(path);
    data = await readMovie(current, signal);
  }
  if (signal.aborted) return;
  let url = URL.createObjectURL(data);
  player.src = url;

  // Read the new edition before replacing the playing one. A rapid change
  // back to the current language cancels the pending read without seeking.
  let pending: AbortController | undefined;
  let requested = current;
  const unsubscribe = subscribeLanguage(() => {
    const next = moviePath(path);
    if (next === requested) return;
    requested = next;
    pending?.abort();
    if (current === next) return;
    const request = new AbortController();
    pending = request;
    // WebKit can revise currentTime just after pause. Keep the user's
    // visible frame unless they seek or restart while the file loads.
    let pausedAt = player.paused ? player.currentTime : undefined;
    const discardPosition = () => { pausedAt = undefined; };
    if (pausedAt !== undefined) {
      player.addEventListener("seeking", discardPosition, { once: true, signal: request.signal });
      player.addEventListener("play", discardPosition, { once: true, signal: request.signal });
    }
    void readMovie(next, request.signal).then(movie => {
      if (request.signal.aborted || player.src !== url) return;
      const { paused, ended, playbackRate } = player;
      const position = pausedAt ?? player.currentTime;
      const previous = url;
      current = next;
      url = URL.createObjectURL(movie);
      player.src = url;
      URL.revokeObjectURL(previous);
      player.currentTime = position;
      player.playbackRate = playbackRate;
      if (!paused && !ended) {
        if (resumePlayback) {
          resumePlayback(player);
        } else {
          void player.play().catch(() => {
            if (!request.signal.aborted && player.src === url) player.pause();
          });
        }
      }
    }).catch(() => {
      if (request.signal.aborted || player.src !== url) return;
      player.pause();
      player.dispatchEvent(new Event("error"));
    });
  });
  signal.addEventListener("abort", () => {
    unsubscribe();
    pending?.abort();
    if (player.src === url) {
      player.pause();
      player.removeAttribute("src");
      player.load();
    }
    URL.revokeObjectURL(url);
  }, { once: true });
}
