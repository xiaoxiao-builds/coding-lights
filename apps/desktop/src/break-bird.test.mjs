import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { renderSourceBirdFrame } from "./bird-fallback.ts";
import { attachBundledTrack } from "./break-reminder-mode.ts";
import { applyLanguage } from "./language.ts";

const breakBirdSource = readFileSync(new URL("./components/BreakBird.tsx", import.meta.url), "utf8");
const breakWindowSource = readFileSync(new URL("./components/BreakWindow.tsx", import.meta.url), "utf8");
const demoOverlaySource = readFileSync(new URL("./components/DemoBreakOverlay.tsx", import.meta.url), "utf8");
const demoAppSource = readFileSync(new URL("./DemoApp.tsx", import.meta.url), "utf8");
const requireFromComponents = createRequire(new URL("./components/BreakBird.tsx", import.meta.url));

function makeMockCanvasContext() {
  const ops = [];
  const gradient = { addColorStop() {} };
  return {
    ops,
    ctx: {
      canvas: { width: 640, height: 360, style: {} },
      clearRect(...args) { ops.push(["clearRect", ...args]); },
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      ellipse() { ops.push(["ellipse"]); },
      arc() { ops.push(["arc"]); },
      roundRect() {},
      fill() { ops.push(["fill"]); },
      stroke() { ops.push(["stroke"]); },
      drawImage() { ops.push(["drawImage"]); },
      createLinearGradient() { return gradient; },
    },
  };
}

function createHookRuntime() {
  let stateSlots = [];
  let refSlots = [];
  let memoSlots = [];
  let effectSlots = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let pendingRender = null;

  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const hooks = {
    ...React,
    useState(initial) {
      const idx = stateIdx++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const value = typeof next === "function" ? next(stateSlots[idx]) : next;
        if (!Object.is(value, stateSlots[idx])) {
          stateSlots[idx] = value;
          pendingRender?.();
        }
      };
      return [stateSlots[idx], setState];
    },
    useRef(initial) {
      const idx = refIdx++;
      if (!(idx in refSlots)) refSlots[idx] = { current: initial };
      return refSlots[idx];
    },
    useMemo(factory, deps) {
      const idx = memoIdx++;
      const prev = memoSlots[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        memoSlots[idx] = { deps, value: factory() };
      }
      return memoSlots[idx].value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
    useEffect(fn, deps) {
      const idx = effectIdx++;
      const prev = effectSlots[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        effectSlots[idx] = { deps, fn, cleanup: prev?.cleanup, dirty: true };
      }
    },
  };

  let currentTree = null;
  let renderFn = null;
  let flushing = false;
  let dirtyRender = false;

  function runRenderCycle() {
    if (!renderFn) return;
    if (flushing) {
      dirtyRender = true;
      return;
    }
    flushing = true;
    try {
      let guard = 0;
      do {
        dirtyRender = false;
        stateIdx = 0;
        refIdx = 0;
        memoIdx = 0;
        effectIdx = 0;
        currentTree = renderFn();
        for (const slot of effectSlots) {
          if (slot?.dirty) {
            slot.dirty = false;
            slot.cleanup?.();
            slot.cleanup = slot.fn?.() ?? undefined;
          }
        }
        if (++guard > 50) throw new Error("Hook runtime exceeded render guard");
      } while (dirtyRender);
    } finally {
      flushing = false;
    }
  }

  pendingRender = runRenderCycle;

  function unmount() {
    for (const slot of effectSlots) slot?.cleanup?.();
    effectSlots = [];
    stateSlots = [];
    refSlots = [];
    memoSlots = [];
    renderFn = null;
    currentTree = null;
  }

  return {
    hooks,
    mount(fn) {
      renderFn = fn;
      runRenderCycle();
      return currentTree;
    },
    rerender(fn) {
      renderFn = fn;
      runRenderCycle();
      return currentTree;
    },
    tree: () => currentTree,
    refSlots: () => refSlots,
    unmount,
  };
}

function compileModule(source, { hooks, stubs = {}, hasMediaDefault = false } = {}) {
  const exports = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const factory = new Function("exports", "require", "__CODING_LIGHTS_MEDIA__", compiled);
  factory(exports, (specifier) => {
    if (specifier === "react") return hooks;
    if (specifier === "react-dom") return { flushSync: (fn) => fn() };
    if (specifier.endsWith(".css")) return {};
    if (Object.hasOwn(stubs, specifier)) return stubs[specifier];
    return requireFromComponents(specifier.startsWith(".") && !specifier.endsWith(".ts") ? `${specifier}.ts` : specifier);
  }, hasMediaDefault);
  return exports;
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children) findElements(node.props.children, predicate, out);
  return out;
}

test("source-drawn zero-media Spaces bird draws visible geometry across flight, perch, and dance without media", () => {
  for (const state of [
    { elapsed: 0.4, flying: true, dance: false },
    { elapsed: 2.5, flying: false, dance: false },
    { elapsed: 3.5, flying: false, dance: true },
  ]) {
    const { ctx, ops } = makeMockCanvasContext();
    const metrics = renderSourceBirdFrame(ctx, state);
    assert.equal(metrics.center, 320);
    assert.ok(metrics.bottom >= 260 && metrics.bottom <= 295);
    assert.equal(ops[0][0], "clearRect");
    assert.ok(ops.filter(([name]) => name === "fill").length >= 5);
    assert.ok(ops.filter(([name]) => name === "stroke").length >= 2);
  }
});

test("zero-media BreakBird executes real effect end-to-end with zero media fetches, snooze actions, and return flight", async (t) => {
  t.after(() => applyLanguage("system", "zh-CN"));
  applyLanguage("zh", "zh-CN");

  let fetchCount = 0;
  let loadBirdCalls = 0;
  let attachTrackCalls = 0;
  const previousGlobals = Object.getOwnPropertyDescriptors(globalThis);
  const { ctx: mainCtx, ops: mainOps } = makeMockCanvasContext();
  const { ctx: sourceCtx, ops: sourceOps } = makeMockCanvasContext();
  let rafQueue = [];
  let now = 1_000;
  globalThis.fetch = async () => { fetchCount += 1; throw new Error("unexpected fetch in zero-media mode"); };
  globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
  globalThis.document = {
    documentElement: { lang: "zh-CN" },
    createElement: (tag) => tag === "canvas" ? { width: 0, height: 0, getContext: () => sourceCtx } : {},
  };
  globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  globalThis.cancelAnimationFrame = () => { rafQueue = []; };
  const origPerfNow = performance.now;
  performance.now = () => now;
  t.after(() => {
    performance.now = origPerfNow;
    for (const key of ["fetch", "window", "document", "requestAnimationFrame", "cancelAnimationFrame"]) {
      if (previousGlobals[key]) Object.defineProperty(globalThis, key, previousGlobals[key]);
      else delete globalThis[key];
    }
  });

  const rt = createHookRuntime();
  const { BreakBird } = compileModule(breakBirdSource, {
    hooks: rt.hooks,
    hasMediaDefault: false,
    stubs: {
      "@tauri-apps/api/core": { invoke: async () => null, isTauri: () => false },
      "../bird-motion": { loadBird: async () => { loadBirdCalls += 1; }, guideRenderer: () => () => {} },
      "../break-reminder-mode": { attachBundledTrack: async () => { attachTrackCalls += 1; } },
    },
  });

  const delayed = [];
  let returned = 0;
  let returning = false;
  let props = {
    identity: null,
    dance: false,
    muted: false,
    custom: false,
    customMediaUnavailable: false,
    error: "",
    hasMedia: false,
    returning: false,
    onReturned: () => { returned += 1; },
    onVideo() {},
    onChooseVideo() {},
    onDelay: (minutes) => delayed.push(minutes),
    onClose() {},
    onMute() {},
    onDismissError() {},
  };

  // Pre-seed refs for canvas (0), track (1), stage (2) right after initial render.
  const stageEl = { style: { opacity: "1", setProperty() {} }, parentElement: { style: { setProperty() {} } } };
  const origUseRef = rt.hooks.useRef;
  let seeded = false;
  rt.hooks.useRef = (initial) => {
    const ref = origUseRef(initial);
    if (!seeded) {
      if (rt.refSlots().length === 1) ref.current = { getContext: () => mainCtx, style: {} };
      if (rt.refSlots().length === 3) { ref.current = stageEl; seeded = true; }
    }
    return ref;
  };

  rt.mount(() => BreakBird(props));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchCount, 0, "zero-media effect must not call fetch");
  assert.equal(loadBirdCalls, 0, "zero-media effect must not load .motion files");
  assert.equal(attachTrackCalls, 0, "zero-media effect must not load bundled MP4");
  assert.ok(sourceOps.filter(([op]) => op === "fill").length >= 5, "source bird actually drew onto offscreen canvas");
  assert.ok(mainOps.some(([op]) => op === "drawImage"), "source bird painted onto main canvas");

  // Advance clock past landing (2.05s) so bird lands and exposes tools.
  now += 2_050;
  const nextFrame = rafQueue.shift();
  assert.ok(nextFrame, "animation loop scheduled next frame");
  await nextFrame(now);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const landedHtml = renderToStaticMarkup(rt.tree());
  assert.doesNotMatch(landedHtml, /<video\b|>原片<|>静音</u);
  assert.match(landedHtml, />选视频<|>稍后<|>收起</u);

  // Open snooze menu via "稍后" button and click "+15m".
  const snoozeToggle = findElements(rt.tree(), (el) => el.type === "button" && el.props?.children === "稍后")[0];
  assert.ok(snoozeToggle, "zero-media tools must include snooze button");
  snoozeToggle.props.onClick();
  const snooze15 = findElements(rt.tree(), (el) => el.type === "button" && el.props?.children === "稍后提醒（+15m）")[0];
  assert.ok(snooze15, "snooze menu must expose +15m option");
  snooze15.props.onClick();
  assert.deepEqual(delayed, [15]);

  // Transition to returning phase and advance past returnFrames (33 frames = 1.1s) -> calls onReturned().
  returning = true;
  props = { ...props, returning };
  rt.rerender(() => BreakBird(props));
  await new Promise((resolve) => setTimeout(resolve, 10));
  now += 1_200;
  const returnStep = rafQueue.shift();
  assert.ok(returnStep);
  await returnStep(now);
  assert.equal(returned, 1, "zero-media return flight must invoke onReturned()");
  assert.equal(fetchCount, 0);
  rt.unmount();
});

test("BreakWindow end-to-end flows: choose local video -> play -> return -> complete, and snooze -> delay_break_window", async (t) => {
  t.after(() => applyLanguage("system", "zh-CN"));
  applyLanguage("zh", "zh-CN");

  const previousGlobals = Object.getOwnPropertyDescriptors(globalThis);
  const ipcCalls = [];
  let startListener = null;
  let configuredVideoPath = null;
  const identity = { expectedGeneration: 4, windowIncarnation: 9 };
  const handleInvoke = async (command, args) => {
    ipcCalls.push({ command, args });
    if (command === "runtime_feature_config") {
      return {
        configState: "ready",
        customMediaCapability: "available",
        breakVideoPath: configuredVideoPath,
        breakVideoConfigured: Boolean(configuredVideoPath),
        videoMuted: false,
        danceEnabled: true,
      };
    }
    if (command === "choose_and_import_break_video") {
      configuredVideoPath = "/managed/custom-eye.mp4";
      return { outcome: "selected" };
    }
    return null;
  };

  globalThis.isTauri = true;
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: handleInvoke,
      convertFileSrc: (p) => `asset://localhost${p}`,
    },
    __CODING_LIGHTS_BREAK_IDENTITY__: identity,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
    location: { search: "" },
  };
  t.after(() => {
    for (const key of ["window", "isTauri"]) {
      if (previousGlobals[key]) Object.defineProperty(globalThis, key, previousGlobals[key]);
      else delete globalThis[key];
    }
  });

  const rt = createHookRuntime();
  const MockBreakBird = () => null;
  const birdProps = () => {
    const el = findElements(rt.tree(), (node) => node.type === MockBreakBird)[0];
    assert.ok(el, "BreakWindow should render BreakBird");
    return el.props;
  };
  const { BreakWindow } = compileModule(breakWindowSource, {
    hooks: rt.hooks,
    hasMediaDefault: false,
    stubs: {
      "@tauri-apps/api/core": {
        isTauri: () => true,
        convertFileSrc: (p) => `asset://localhost${p}`,
        invoke: handleInvoke,
      },
      "@tauri-apps/api/event": {
        listen: async (name, cb) => {
          if (name === "coding-lights-break-start") startListener = cb;
          return () => {};
        },
      },
      "../daemon-health": { readDesktopProjects: async () => ({ connected: false }) },
      "../daemon-client": { daemonFetch: async () => ({ ok: false }) },
      "./SignalTower": { SIGNAL_COLORS: ["red", "yellow", "green"] },
      "./BreakSettingsPopover": { BreakSettingsPopover: () => null },
      "./BreakBird": { BreakBird: MockBreakBird },
    },
  });

  rt.mount(() => BreakWindow());
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(startListener, "BreakWindow registered coding-lights-break-start listener");
  assert.ok(ipcCalls.some((c) => c.command === "frontend_ready"), "BreakWindow reported frontend_ready");

  // Flow 1: Start eye break -> bird appears -> choose local video -> play video -> close -> return flight -> complete_break_window
  startListener({ payload: { mode: "relax" } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(birdProps().returning, false);
  assert.equal(birdProps().custom, false);

  birdProps().onChooseVideo();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(birdProps().custom, true, "importing local video enables custom playback on bird");

  birdProps().onVideo();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const videoEl = findElements(rt.tree(), (el) => el.type === "video")[0];
  assert.ok(videoEl, "video phase renders local video element");
  assert.equal(videoEl.props.src, "asset://localhost/managed/custom-eye.mp4");

  const closeBtn = findElements(rt.tree(), (el) => el.type === "button" && el.props?.["aria-label"] === "结束休息")[0];
  assert.ok(closeBtn, "video phase renders close button");
  closeBtn.props.onClick();
  assert.equal(birdProps().returning, true, "closing video enters returning bird phase");
  birdProps().onReturned();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    ipcCalls.filter((c) => c.command === "complete_break_window"),
    [{ command: "complete_break_window", args: { identity } }],
  );

  // Flow 2: Start dance break -> bird appears -> snooze +15m -> return flight -> delay_break_window with exact identity
  startListener({ payload: { mode: "dance" } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(birdProps().dance, true);
  assert.equal(typeof birdProps().onDelay, "function", "BreakBird receives onDelay when snooze is enabled");
  birdProps().onDelay(15);
  assert.equal(birdProps().returning, true, "snoozing enters returning bird phase");
  birdProps().onReturned();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    ipcCalls.filter((c) => c.command === "delay_break_window"),
    [{ command: "delay_break_window", args: { identity, minutes: 15 } }],
  );
  rt.unmount();
});

test("DemoBreakOverlay load failure surfaces visible alert with Retry and Close without disabling DemoApp buttons", async (t) => {
  t.after(() => applyLanguage("system", "zh-CN"));
  applyLanguage("zh", "zh-CN");
  assert.doesNotMatch(demoAppSource, /setHasBirdMedia\(false\)/, "transient overlay load failure must never permanently hide demo break buttons");

  const previousGlobals = Object.getOwnPropertyDescriptors(globalThis);
  const { ctx } = makeMockCanvasContext();
  globalThis.window = {
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    for (const key of ["window", "requestAnimationFrame", "cancelAnimationFrame"]) {
      if (previousGlobals[key]) Object.defineProperty(globalThis, key, previousGlobals[key]);
      else delete globalThis[key];
    }
  });

  let loadAttempts = 0;
  let closed = 0;
  const rt = createHookRuntime();
  const { DemoBreakOverlay } = compileModule(demoOverlaySource, {
    hooks: rt.hooks,
    hasMediaDefault: true,
    stubs: {
      "../bird-motion": {
        loadBird: async () => {
          loadAttempts += 1;
          throw new Error("simulated timeout / decode failure");
        },
        guideRenderer: () => () => {},
      },
      "../break-reminder-mode": { attachBundledTrack: async () => {} },
    },
  });

  const origUseRef = rt.hooks.useRef;
  let seeded = false;
  rt.hooks.useRef = (initial) => {
    const ref = origUseRef(initial);
    if (!seeded) {
      if (rt.refSlots().length === 1) ref.current = { clientWidth: 520, style: { setProperty() {} } }; // viewportRef
      if (rt.refSlots().length === 2) ref.current = { getContext: () => ctx, style: {} }; // canvasRef
      if (rt.refSlots().length === 3) ref.current = { style: { opacity: "0", setProperty() {} }, parentElement: { style: { setProperty() {} } } }; // stageRef
      if (rt.refSlots().length === 4) { ref.current = { pause() {}, currentTime: 0 }; seeded = true; } // audioTrackRef
    }
    return ref;
  };

  const onClose = () => { closed += 1; };
  rt.mount(() => DemoBreakOverlay({ mode: "relax", onClose }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(loadAttempts >= 1, "initial load attempted");

  const errorHtml = renderToStaticMarkup(rt.tree());
  assert.match(errorHtml, /role="alert"/u);
  assert.match(errorHtml, /加载超时或解码失败/u);
  assert.match(errorHtml, />重试</u);
  assert.match(errorHtml, />收起</u);

  const retryBtn = findElements(rt.tree(), (el) => el.type === "button" && el.props?.children === "重试")[0];
  assert.ok(retryBtn, "error state must offer Retry button");
  const beforeRetry = loadAttempts;
  retryBtn.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(loadAttempts > beforeRetry, "clicking Retry must trigger a fresh media load attempt");

  const closeBtn = findElements(rt.tree(), (el) => el.type === "button" && el.props?.children === "收起")[0];
  assert.ok(closeBtn, "error state must offer Close button");
  closeBtn.props.onClick();
  assert.equal(closed, 1);
  rt.unmount();
});

test("DemoBreakOverlay video decode failure and play-start timeout cleanly revoke old media and reload on Retry or bird click", async (t) => {
  t.after(() => applyLanguage("system", "zh-CN"));
  applyLanguage("zh", "zh-CN");

  const previousGlobals = Object.getOwnPropertyDescriptors(globalThis);
  const { ctx } = makeMockCanvasContext();
  const frames = new Map();
  let nextFrameId = 1;
  const timers = new Map();
  let nextTimerId = 1;
  globalThis.window = {
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  const tickFrame = (ts) => {
    const entry = frames.entries().next().value;
    assert.ok(entry, "expected a scheduled animation frame");
    const [id, cb] = entry;
    frames.delete(id);
    cb(ts);
  };
  t.after(() => {
    for (const key of ["window", "requestAnimationFrame", "cancelAnimationFrame"]) {
      if (previousGlobals[key]) Object.defineProperty(globalThis, key, previousGlobals[key]);
      else delete globalThis[key];
    }
  });

  let attachCalls = 0;
  let abortedAttachments = 0;
  let playCalls = 0;
  let pauseCalls = 0;
  let resolveHungPlay;
  let hangNextPlay = false;

  const mockPlayer = {
    src: "",
    paused: true,
    ended: false,
    muted: false,
    readyState: 4,
    currentTime: 0,
    pause() {
      pauseCalls += 1;
      this.paused = true;
    },
    play() {
      playCalls += 1;
      if (hangNextPlay) {
        return new Promise((resolve) => {
          resolveHungPlay = resolve;
        });
      }
      this.paused = false;
      return Promise.resolve();
    },
  };

  const rt = createHookRuntime();
  const { DemoBreakOverlay } = compileModule(demoOverlaySource, {
    hooks: rt.hooks,
    hasMediaDefault: true,
    stubs: {
      "../bird-motion": {
        loadBird: async () => async () => ({
          image: { width: 640, height: 360, close() {} },
          center: 320,
          bottom: 293,
        }),
        guideRenderer: () => () => ({ width: 640, height: 360 }),
      },
      "../break-reminder-mode": {
        attachBundledTrack: async (player, _path, signal) => {
          attachCalls += 1;
          player.src = `blob:demo-track-${attachCalls}`;
          signal.addEventListener("abort", () => {
            abortedAttachments += 1;
            player.src = "";
          }, { once: true });
        },
      },
    },
  });

  const origUseRef = rt.hooks.useRef;
  let seeded = false;
  rt.hooks.useRef = (initial) => {
    const ref = origUseRef(initial);
    if (!seeded) {
      if (rt.refSlots().length === 1) ref.current = { clientWidth: 520, style: { setProperty() {} } };
      if (rt.refSlots().length === 2) ref.current = { getContext: () => ctx, style: {} };
      if (rt.refSlots().length === 3) ref.current = { style: { opacity: "0", setProperty() {} }, parentElement: { style: { setProperty() {} } } };
      if (rt.refSlots().length === 4) { ref.current = mockPlayer; seeded = true; }
    }
    return ref;
  };

  const onClose = () => {};
  rt.mount(() => DemoBreakOverlay({ mode: "relax", onClose }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(attachCalls, 1);
  assert.ok(frames.size >= 1, "animation loop started");
  tickFrame(performance.now() + 3000);
  await new Promise((resolve) => setTimeout(resolve, 20));

  // 1. Simulate <video onError> after animation landed -> alert MUST expose both Retry and Close.
  const videoEl = findElements(rt.tree(), (el) => el.type === "video")[0];
  videoEl.props.onError();
  const alertButtons = findElements(rt.tree(), (el) => el.type === "button").map((b) => b.props?.children);
  assert.ok(alertButtons.includes("重试"), "video decode failure alert must offer Retry button");
  assert.ok(alertButtons.includes("收起"), "video decode failure alert must offer Close button");

  // Clicking Retry must abort old attachment (revoking old Blob URL) and bind fresh media.
  const retryBtn = findElements(rt.tree(), (el) => el.type === "button" && el.props?.children === "重试")[0];
  retryBtn.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(abortedAttachments, 1, "Retry must abort previous track attachment");
  assert.equal(attachCalls, 2, "Retry must re-attach bundled track");

  // Advance animation so bird lands again, then trigger another decode error and click the bird handle itself.
  tickFrame(performance.now() + 6000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  findElements(rt.tree(), (el) => el.type === "video")[0].props.onError();
  const birdHandle = findElements(rt.tree(), (el) => el.type === "button" && el.props?.className === "bird-handle")[0];
  birdHandle.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(playCalls, 0, "clicking bird after video decode error must reload rather than playing dead media");
  assert.equal(abortedAttachments, 2);
  assert.equal(attachCalls, 3);

  // 2. Advance animation so bird lands, start playback that fires browser `play` while still buffering (readyState=1)
  // and hangs past readiness timeout -> timeout MUST stay armed until `playing`/resolve, surface Retry/Close on expiry,
  // and stale hung play()/playing signals after Retry must not corrupt the fresh attempt.
  tickFrame(performance.now() + 9000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  hangNextPlay = true;
  mockPlayer.readyState = 1;
  timers.clear();
  findElements(rt.tree(), (el) => el.type === "button" && el.props?.className === "bird-handle")[0].props.onClick();
  assert.equal(playCalls, 1);
  assert.equal(timers.size, 1, "starting playback arms a readiness timeout");
  // Simulate browser firing `play` immediately with readyState=1 before data is ready (`play` -> `waiting`).
  mockPlayer.paused = false;
  findElements(rt.tree(), (el) => el.type === "video")[0].props.onPlay();
  assert.equal(timers.size, 1, "DOM onPlay while play() is still pending must NOT clear the readiness timeout");
  assert.doesNotMatch(renderToStaticMarkup(rt.tree()), /暂停/u, "buffering onPlay must not prematurely mark playback active");

  const [{ fn: firePlayTimeout }] = [...timers.values()];
  firePlayTimeout();
  const timeoutHtml = renderToStaticMarkup(rt.tree());
  assert.match(timeoutHtml, /就绪超时/u);
  assert.match(timeoutHtml, />重试</u);
  const pauseBeforeStaleResolve = pauseCalls;
  findElements(rt.tree(), (el) => el.type === "button" && el.props?.children === "重试")[0].props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(attachCalls, 4);
  // Stale play() from attempt 3 resolves late after attempt 4 started -> must not clobber or pause attempt 4.
  resolveHungPlay();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pauseCalls, pauseBeforeStaleResolve + 1, "only retryLoad pauses the player, stale play resolution must be ignored");
  assert.doesNotMatch(renderToStaticMarkup(rt.tree()), /暂停/u, "stale hung play resolution must not mark new attempt as playing");

  // 3. When media genuinely reaches `onPlaying` on the fresh attempt, timeout clears and playback becomes active.
  tickFrame(performance.now() + 12000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  mockPlayer.readyState = 4;
  timers.clear();
  findElements(rt.tree(), (el) => el.type === "button" && el.props?.className === "bird-handle")[0].props.onClick();
  assert.equal(timers.size, 1, "fresh playback arms readiness timeout");
  mockPlayer.paused = false;
  findElements(rt.tree(), (el) => el.type === "video")[0].props.onPlaying();
  assert.equal(timers.size, 0, "DOM onPlaying clears readiness timeout once media actually starts playing");
  assert.match(renderToStaticMarkup(rt.tree()), /暂停/u, "onPlaying transitions UI into active playback");
  rt.unmount();
});

test("DemoBreakOverlay language switch during active eye exercise routes resume through the same readiness timeout and retry recovery", async (t) => {
  t.after(() => applyLanguage("system", "zh-CN"));
  applyLanguage("zh", "zh-CN");

  const previousGlobals = Object.getOwnPropertyDescriptors(globalThis);
  const { ctx } = makeMockCanvasContext();
  const frames = new Map();
  let nextFrameId = 1;
  const timers = new Map();
  let nextTimerId = 1;
  const fetchedUrls = [];
  const revokedUrls = [];
  let blobCounter = 0;

  globalThis.window = {
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  globalThis.fetch = async (url) => {
    fetchedUrls.push(String(url));
    return {
      ok: true,
      blob: async () => new Blob(["synthetic-mp4"]),
    };
  };
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => `blob:lang-track-${++blobCounter}`;
  URL.revokeObjectURL = (url) => { revokedUrls.push(url); };
  t.after(() => {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    for (const key of ["window", "requestAnimationFrame", "cancelAnimationFrame", "fetch"]) {
      if (previousGlobals[key]) Object.defineProperty(globalThis, key, previousGlobals[key]);
      else delete globalThis[key];
    }
  });

  const tickFrame = (ts) => {
    const entry = frames.entries().next().value;
    assert.ok(entry, "expected animation frame");
    const [id, cb] = entry;
    frames.delete(id);
    cb(ts);
  };

  let hangNextPlay = false;
  const mockPlayer = {
    src: "",
    paused: true,
    ended: false,
    muted: false,
    readyState: 4,
    currentTime: 0,
    playbackRate: 1,
    addEventListener() {},
    removeAttribute(attr) {
      if (attr === "src") this.src = "";
    },
    load() {},
    pause() {
      this.paused = true;
    },
    play() {
      if (hangNextPlay) {
        return new Promise(() => {});
      }
      this.paused = false;
      return Promise.resolve();
    },
  };

  const rt = createHookRuntime();
  const { DemoBreakOverlay } = compileModule(demoOverlaySource, {
    hooks: rt.hooks,
    hasMediaDefault: true,
    stubs: {
      "../bird-motion": {
        loadBird: async () => async () => ({
          image: { width: 640, height: 360, close() {} },
          center: 320,
          bottom: 293,
        }),
        guideRenderer: () => () => ({ width: 640, height: 360 }),
      },
      "../break-reminder-mode": { attachBundledTrack },
    },
  });

  const origUseRef = rt.hooks.useRef;
  let seeded = false;
  rt.hooks.useRef = (initial) => {
    const ref = origUseRef(initial);
    if (!seeded) {
      if (rt.refSlots().length === 1) ref.current = { clientWidth: 520, style: { setProperty() {} } };
      if (rt.refSlots().length === 2) ref.current = { getContext: () => ctx, style: {} };
      if (rt.refSlots().length === 3) ref.current = { style: { opacity: "0", setProperty() {} }, parentElement: { style: { setProperty() {} } } };
      if (rt.refSlots().length === 4) { ref.current = mockPlayer; seeded = true; }
    }
    return ref;
  };

  const onClose = () => {};
  rt.mount(() => DemoBreakOverlay({ mode: "relax", onClose }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(fetchedUrls, ["./media/eye-guide.mp4"]);
  tickFrame(performance.now() + 3000);
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Start Chinese eye exercise normally.
  timers.clear();
  findElements(rt.tree(), (el) => el.type === "button" && el.props?.className === "bird-handle")[0].props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mockPlayer.paused, false);
  assert.equal(timers.size, 0);

  // Switch language to English while playing -> new track hangs in readyState=1 after DOM `play`.
  hangNextPlay = true;
  mockPlayer.readyState = 1;
  applyLanguage("en", "en-US");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(fetchedUrls, ["./media/eye-guide.mp4", "./media/eye-guide.en.mp4"]);
  assert.equal(timers.size, 1, "language-switch resume must arm the readiness timeout");

  // Browser fires `play` while still buffering -> timeout stays armed.
  findElements(rt.tree(), (el) => el.type === "video")[0].props.onPlay();
  assert.equal(timers.size, 1, "DOM onPlay during language-switch buffering must NOT clear readiness timeout");

  // Timeout fires -> surfaces Retry/Close in English and pauses player; clicking Retry revokes old Blob and reloads EN track.
  const [{ fn: fireTimeout }] = [...timers.values()];
  fireTimeout();
  const alertHtml = renderToStaticMarkup(rt.tree());
  assert.match(alertHtml, /role="alert"/u);
  assert.match(alertHtml, />Retry</u);
  assert.equal(mockPlayer.paused, true);

  hangNextPlay = false;
  findElements(rt.tree(), (el) => el.type === "button" && el.props?.children === "Retry")[0].props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetchedUrls.at(-1), "./media/eye-guide.en.mp4", "Retry reloads current English track");
  assert.ok(revokedUrls.length >= 2, "old Blob URLs revoked on language swap and retry");
  rt.unmount();
});

test("BreakBird full-media mode exposes original/mute controls and exits cleanly when decode fails during returning", async (t) => {
  t.after(() => applyLanguage("system", "zh-CN"));
  applyLanguage("zh", "zh-CN");
  assert.match(breakWindowSource, /type BreakPhase = "bird" \| "video" \| "returning";/);
  assert.doesNotMatch(breakWindowSource, /break_rest_is_current|break-rest|break-stage-canvas|break-audio|起来走一走|把目光移到远处|DONE/);

  const previousGlobals = Object.getOwnPropertyDescriptors(globalThis);
  const { ctx } = makeMockCanvasContext();
  globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    for (const key of ["window", "requestAnimationFrame", "cancelAnimationFrame"]) {
      if (previousGlobals[key]) Object.defineProperty(globalThis, key, previousGlobals[key]);
      else delete globalThis[key];
    }
  });

  const rt = createHookRuntime();
  const { BreakBird } = compileModule(breakBirdSource, {
    hooks: rt.hooks,
    hasMediaDefault: true,
    stubs: {
      "@tauri-apps/api/core": { invoke: async () => null, isTauri: () => false },
      "../bird-motion": {
        loadBird: async () => { throw new Error("synthetic decode failure"); },
        guideRenderer: () => () => {},
      },
      "../break-reminder-mode": { attachBundledTrack: async () => {} },
    },
  });

  const origUseRef = rt.hooks.useRef;
  let seeded = false;
  rt.hooks.useRef = (initial) => {
    const ref = origUseRef(initial);
    if (!seeded) {
      if (rt.refSlots().length === 1) ref.current = { getContext: () => ctx, style: {} };
      if (rt.refSlots().length === 2) ref.current = { pause() {} };
      if (rt.refSlots().length === 3) { ref.current = { style: { opacity: "1", setProperty() {} }, parentElement: { style: { setProperty() {} } } }; seeded = true; }
    }
    return ref;
  };

  let returnedCalls = 0;
  const noop = () => {};
  const onReturned = () => { returnedCalls += 1; };
  rt.mount(() => BreakBird({
    identity: null,
    dance: false,
    muted: false,
    custom: false,
    error: "",
    hasMedia: true,
    returning: true,
    onReturned,
    onVideo: noop,
    onClose: noop,
    onMute: noop,
    onDismissError: noop,
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(returnedCalls, 1, "returning bird must exit cleanly when flight decode fails");
  rt.unmount();
});
