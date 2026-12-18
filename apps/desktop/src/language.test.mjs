import assert from "node:assert/strict";
import test from "node:test";
import { applyLanguage, languageSnapshot, resolveLanguage, subscribeLanguage } from "./language.ts";
import { birdCueAt } from "./bird-cues.ts";
import { nextBreak, editTime } from "./break-times.ts";
import { getBreakCopy } from "./break-config.ts";
import { jumpSuccessText, jumpFailureText } from "./jump-acknowledgement.ts";
import { quotaBadge, statusDisplayText } from "./running-status.ts";
import { buildCollapsedSignalSummary } from "./desktop-projection.ts";

test("system tracks the preferred locale, explicit choices survive system changes", () => {
  for (const locale of ["zh", "zh-Hant-TW", "zh-CN", "ZH_HK"]) assert.equal(resolveLanguage("system", locale), "zh");
  for (const locale of ["en", "en-GB", "fr", "", "zhx"]) assert.equal(resolveLanguage("system", locale), "en");
  const changes = [];
  const stop = subscribeLanguage(() => changes.push(languageSnapshot()));
  try {
    applyLanguage("system", "fr");
    applyLanguage("en", "zh");
    applyLanguage("en", "en");
    applyLanguage("zh", "en");
    applyLanguage("system", "en");
    assert.deepEqual(changes.map(x => [x.preference, x.language]), [
      ["system", "en"], ["en", "en"], ["zh", "zh"], ["system", "en"],
    ]);
  } finally { stop(); applyLanguage("system", "zh"); }
});

test("English keeps alert meanings, local schedule and status codes intact", () => {
  applyLanguage("en", "zh");
  try {
    assert.equal(statusDisplayText("waiting_input"), "Needs input");
    assert.equal(statusDisplayText("waiting_approval"), "Approval");
    assert.equal(statusDisplayText("waiting_confirm"), "New reply");
    assert.equal(statusDisplayText("confirmed"), "Seen");
    assert.equal(statusDisplayText("provider_extension"), "provider_extension");
    assert.equal(buildCollapsedSignalSummary([], {}, false, null).label, "Offline");
    const plan = { eyeMinutes: [555], danceMinutes: [], eyeEnabled: true, danceEnabled: false };
    assert.match(nextBreak(plan, new Date(2026, 0, 1, 10)), /Tomorrow 09:15/);
    assert.throws(() => editTime(plan, "eyeMinutes", null, "09:15"), /already scheduled/);
    assert.equal(getBreakCopy("relax").modeLabel, "Eye break");
    assert.match(jumpSuccessText({ target_label: "Codex" }, { actual_precision: "window" }), /Codex.*Alert kept/);
    assert.match(jumpFailureText(new Error("unknown")), /open the session/);
    assert.equal(quotaBadge({ windows: [{ key: "seven_day", remaining_percent: 32 }] }).remaining, "7d 32%");
  } finally { applyLanguage("system", "zh"); }
});

test("both guides keep their original clock, pauses and beat numbers across language changes", () => {
  try {
    for (const dance of [true, false]) {
      const timeline = () => Array.from({ length: (dance ? 60 : 483) * 25 }, (_, i) => birdCueAt(dance, i / 25));
      applyLanguage("zh", "en");
      const original = timeline();
      applyLanguage("en", "zh");
      const translated = timeline();
      assert.deepEqual(translated.map(c => c && (c.beat ?? 0)), original.map(c => c && (c.beat ?? 0)));
      for (const cue of new Set(translated)) {
        if (cue) assert.doesNotMatch(JSON.stringify(cue), /\p{Script=Han}/u);
      }
    }
  } finally { applyLanguage("system", "zh"); }
});
