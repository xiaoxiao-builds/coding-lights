import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { attachBundledTrack, breakVideoFor } from "./break-reminder-mode.ts";
import { applyLanguage } from "./language.ts";

const local = { customMediaCapability: "available", breakVideoPath: "custom.mp4" };
const bundled = { customPath: null, bundledUrl: "/media/eye-break.mp4" };

test("eye exercise plays the user's video only if it is accessible and working", () => {
  assert.deepEqual(breakVideoFor("relax", local, false), { ...bundled, customPath: local.breakVideoPath });
  assert.deepEqual(breakVideoFor("relax", local, true), bundled);
  assert.deepEqual(breakVideoFor("relax", { ...local, breakVideoPath: null }, false), bundled);
  assert.deepEqual(breakVideoFor("relax", { ...local, customMediaCapability: "custom_media_unavailable" }, false), bundled);
});

test("playing a dance never reads the eye exercise or changes its preference", () => {
  const config = Object.freeze({ ...local });
  assert.deepEqual(breakVideoFor("dance", config, false), {
    customPath: null, bundledUrl: "/media/dance-break.mp4",
  });
  assert.equal(breakVideoFor("relax", config, false).customPath, local.breakVideoPath);
});

test("a bundled movie reads once, releases its URL and cannot replace a newer player", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("movie", {headers: {"Content-Type": "video/mp4"}}));
  const player = {src: "", pause() {}, load() {}, removeAttribute() {this.src = "";}};
  const first = new AbortController();
  await attachBundledTrack(player, bundled.bundledUrl, first.signal);
  const url = player.src;
  assert.match(url, /^blob:/);
  assert.equal(fetch.mock.callCount(), 1);
  first.abort();
  assert.equal(player.src, "");
  fetch.mock.restore();
  await assert.rejects(globalThis.fetch(url));

  const late = new AbortController();
  t.mock.method(globalThis, "fetch", async () => new Response("movie"));
  const loading = attachBundledTrack(player, bundled.bundledUrl, late.signal);
  late.abort();
  player.src = "newer";
  await loading;
  assert.equal(player.src, "newer");
});

function movieFixture(t) {
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    applyLanguage("system", "zh");
  });
  const player = Object.assign(new EventTarget(), {
    paused: true, currentTime: 0, muted: true, volume: 0.4, playbackRate: 1,
    pause() { this.paused = true; },
    async play() { this.paused = false; },
    removeAttribute() { this.src = ""; }, load() {},
  });
  let src = "";
  Object.defineProperty(player, "src", {
    get() { return src; },
    set(value) {
      src = value;
      this.pause();
      this.currentTime = 0;
      this.playbackRate = 1;
    },
  });
  return {player, signal: controller.signal, close: () => controller.abort()};
}

for (const film of ["eye-guide", "eye-break"]) {
  test(`${film} uses prerecorded audio and keeps the same beat, mute and speed when switching`, async t => {
    const {player, signal} = movieFixture(t);
    const reads = t.mock.method(globalThis, "fetch", async path => new Response(path));
    applyLanguage("system", "en-US");
    await attachBundledTrack(player, `/media/${film}.mp4`, signal);
    const first = player.src;
    assert.equal(player.paused, true);
    player.currentTime = 55.68;
    player.playbackRate = 1.25;
    await player.play();
    applyLanguage("zh", "en");
    await settle();
    assert.notEqual(player.src, first);
    assert.equal(player.currentTime, 55.68);
    assert.equal(player.paused, false);
    player.pause();
    player.currentTime = 295.2;
    applyLanguage("en", "zh");
    player.currentTime -= 1.25; // A late media clock update after pause.
    await settle();
    assert.equal(player.currentTime, 295.2);
    assert.equal(player.paused, true);
    assert.equal(player.playbackRate, 1.25);
    assert.equal(player.muted, true);
    assert.equal(player.volume, 0.4);
    assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [
      `/media/${film}.en.mp4`, `/media/${film}.mp4`, `/media/${film}.en.mp4`,
    ]);
  });
}

test("late reads cannot undo a language choice, reopen a closed bird or interrupt a dance", async t => {
  const {player, signal, close} = movieFixture(t);
  const dance = movieFixture(t);
  const pending = [];
  const reads = t.mock.method(globalThis, "fetch", async path => {
    if (path.endsWith(".en.mp4")) await new Promise(resolve => pending.push(resolve));
    return new Response(path);
  });
  await attachBundledTrack(dance.player, "/media/dance-break.mp4", dance.signal);
  await attachBundledTrack(player, bundled.bundledUrl, signal);
  const first = player.src;
  applyLanguage("en", "zh");
  applyLanguage("zh", "zh");
  pending.shift()();
  await settle();
  assert.equal(player.src, first);
  applyLanguage("en", "zh");
  close();
  pending.shift()();
  await settle();
  assert.equal(player.src, "");
  assert.equal(reads.mock.callCount(), 4);
});

test("a missing localized movie stops the old audio and reports the media failure", async t => {
  const {player, signal} = movieFixture(t);
  t.mock.method(globalThis, "fetch", async path => new Response("", {status: path.endsWith(".en.mp4") ? 404 : 200}));
  let failed = false;
  player.addEventListener("error", () => { failed = true; });
  await attachBundledTrack(player, bundled.bundledUrl, signal);
  await player.play();
  applyLanguage("en", "zh");
  await settle();
  assert.equal(player.paused, true);
  assert.equal(failed, true);
});
