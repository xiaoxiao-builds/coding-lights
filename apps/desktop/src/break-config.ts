import { t } from "./language.ts";
import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import type { BreakMode } from "./break-reminder-mode";

export const BREAK_DELAY_OPTIONS_MINUTES = [3, 15, 30] as const;
export const DANCE_DELAY_OPTIONS_MINUTES = [3, 15, 20] as const;
export const BREAK_FRONTEND_READY_RETRY_MS = 5_000;
export const BREAK_FRONTEND_READY_MAX_ATTEMPTS = 24;

export interface RuntimeFeatureConfigPayload {
  configState: "missing" | "ready" | "invalid";
  customMediaCapability: "available" | "custom_media_unavailable";
  breakVideoPath: string | null;
  breakVideoConfigured: boolean;
  videoMuted: boolean;
  danceEnabled: boolean;
}

export interface BreakVideoActionResult {
  outcome: "selected" | "cancelled" | "bundled";
}

export interface BreakWindowIdentity {
  expectedGeneration: number;
  windowIncarnation: number;
}

export interface BreakFrontendReadyTimerOptions {
  setTimeoutImpl?: (callback: () => void, delayMs: number) => number;
  clearTimeoutImpl?: (timer: number) => void;
}

export interface BreakFrontendReadyOptions<T> {
  listenForStart: () => Promise<() => void>;
  readRuntimeConfig: () => Promise<T>;
  applyRuntimeConfig: (config: T) => void;
  notify: () => Promise<unknown>;
  wait: (delayMs: number, signal: AbortSignal) => Promise<void>;
  signal: AbortSignal;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export const SAFE_RUNTIME_FEATURE_DEFAULTS: RuntimeFeatureConfigPayload = {
  configState: "missing",
  customMediaCapability: "custom_media_unavailable",
  breakVideoPath: null,
  breakVideoConfigured: false,
  videoMuted: false,
  danceEnabled: false,
};

export interface BreakCopy {
  modeLabel: string;
  stageAriaLabel: string;
}

export function waitForBreakFrontendReadyRetry(
  delayMs: number,
  signal: AbortSignal,
  {
    setTimeoutImpl = (callback, delay) => window.setTimeout(callback, delay),
    clearTimeoutImpl = (timer) => window.clearTimeout(timer),
  }: BreakFrontendReadyTimerOptions = {},
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    let settled = false;
    let timer = 0;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      clearTimeoutImpl(timer);
      finish();
    };
    timer = setTimeoutImpl(finish, delayMs);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export async function establishBreakFrontendReady<T>({
  listenForStart,
  readRuntimeConfig,
  applyRuntimeConfig,
  notify,
  wait,
  signal,
  maxAttempts = BREAK_FRONTEND_READY_MAX_ATTEMPTS,
  retryDelayMs = BREAK_FRONTEND_READY_RETRY_MS,
}: BreakFrontendReadyOptions<T>): Promise<(() => void) | null> {
  const stopListeningImpl = await listenForStart();
  let listenerActive = true;
  const stopListening = () => {
    if (!listenerActive) return;
    listenerActive = false;
    stopListeningImpl();
  };
  const stopListeningOnAbort = () => stopListening();
  signal.addEventListener("abort", stopListeningOnAbort, { once: true });
  if (signal.aborted) {
    stopListening();
    signal.removeEventListener("abort", stopListeningOnAbort);
    return null;
  }

  const config = await readRuntimeConfig();
  if (signal.aborted) {
    stopListening();
    signal.removeEventListener("abort", stopListeningOnAbort);
    return null;
  }
  applyRuntimeConfig(config);

  const attemptLimit = Math.max(1, Math.trunc(maxAttempts));
  for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
    if (signal.aborted) {
      stopListening();
      signal.removeEventListener("abort", stopListeningOnAbort);
      return null;
    }
    try {
      await notify();
      break;
    } catch (error) {
      if (signal.aborted) break;
      if (attempt === attemptLimit) {
        signal.removeEventListener("abort", stopListeningOnAbort);
        stopListening();
        throw error;
      }
      await wait(retryDelayMs, signal);
    }
  }

  if (signal.aborted) {
    stopListening();
    signal.removeEventListener("abort", stopListeningOnAbort);
    return null;
  }
  signal.removeEventListener("abort", stopListeningOnAbort);
  return stopListening;
}

export function currentBreakWindowIdentity(): BreakWindowIdentity | null {
  const value = (window as typeof window & {
    __CODING_LIGHTS_BREAK_IDENTITY__?: unknown;
  }).__CODING_LIGHTS_BREAK_IDENTITY__;
  if (!value || typeof value !== "object") return null;
  const { expectedGeneration, windowIncarnation } = value as Partial<BreakWindowIdentity>;
  if (
    typeof expectedGeneration !== "number"
    || !Number.isSafeInteger(expectedGeneration)
    || expectedGeneration <= 0
  ) return null;
  if (
    typeof windowIncarnation !== "number"
    || !Number.isSafeInteger(windowIncarnation)
    || windowIncarnation <= 0
  ) return null;
  return { expectedGeneration, windowIncarnation };
}

export function notifyFrontendReady(identity?: BreakWindowIdentity) {
  return invoke("frontend_ready", identity ? { identity } : undefined);
}

export function localFileUrl(path: string): string {
  if (/^(?:break-media:\/\/|https?:\/\/break-media\.localhost\/)/u.test(path)) {
    return path;
  }
  if (isTauri()) {
    return convertFileSrc(path);
  }

  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

export function completeBreakWindow(identity: BreakWindowIdentity | null) {
  if (!isTauri()) return Promise.resolve();
  if (!identity) return Promise.reject(new Error("break WebView identity is unavailable"));
  return invoke("complete_break_window", { identity });
}

export function delayBreakWindow(identity: BreakWindowIdentity | null, minutes: number) {
  if (!identity) return Promise.reject(new Error("break WebView identity is unavailable"));
  return invoke("delay_break_window", { identity, minutes });
}

export function chooseAndImportBreakVideo() {
  return invoke<BreakVideoActionResult>("choose_and_import_break_video");
}

export function restoreBundledBreakVideo() {
  return invoke<BreakVideoActionResult>("restore_bundled_break_video");
}

export function requestBreakDrag() {
  return invoke("start_break_drag").catch(() => {});
}

export function normalizeRuntimeFeatureConfig(value: unknown): RuntimeFeatureConfigPayload {
  if (!value || typeof value !== "object") return SAFE_RUNTIME_FEATURE_DEFAULTS;
  const config = value as Partial<RuntimeFeatureConfigPayload>;
  if (
    !["missing", "ready", "invalid"].includes(config.configState ?? "")
    || !["available", "custom_media_unavailable"].includes(config.customMediaCapability ?? "")
    || (config.breakVideoPath !== null && typeof config.breakVideoPath !== "string")
    || typeof config.breakVideoConfigured !== "boolean"
    || (config.videoMuted !== undefined && typeof config.videoMuted !== "boolean")
    || typeof config.danceEnabled !== "boolean"
  ) return SAFE_RUNTIME_FEATURE_DEFAULTS;
  return {
    configState: config.configState!,
    customMediaCapability: config.customMediaCapability!,
    breakVideoPath: config.customMediaCapability === "available" ? config.breakVideoPath! : null,
    breakVideoConfigured: config.breakVideoConfigured,
    videoMuted: config.videoMuted === true,
    danceEnabled: config.danceEnabled,
  };
}

export async function readRuntimeFeatureConfig(
  retryCustomMedia = false,
): Promise<RuntimeFeatureConfigPayload> {
  if (!isTauri()) return SAFE_RUNTIME_FEATURE_DEFAULTS;

  try {
    const value = await invoke<RuntimeFeatureConfigPayload>("runtime_feature_config", {
      retryCustomMedia,
    });
    return normalizeRuntimeFeatureConfig(value);
  } catch {
    return SAFE_RUNTIME_FEATURE_DEFAULTS;
  }
}

export function getBreakCopy(mode: BreakMode = "relax"): BreakCopy {
  if (mode === "dance") return {
    modeLabel: t("运动提醒", "Movement"),
    stageAriaLabel: t("运动提醒", "Movement"),
  };
  return {
    modeLabel: t("护眼", "Eye break"),
    stageAriaLabel: t("休息提醒", "Break reminder"),
  };
}
