import assert from "node:assert/strict";
import test from "node:test";
import { applyLanguage, languageSnapshot, resolveLanguage, subscribeLanguage } from "./language.ts";
import { birdCueAt } from "./bird-cues.ts";
import { nextBreak, editTime } from "./break-times.ts";
import { getBreakCopy } from "./break-config.ts";
import { jumpFailureText } from "./jump-acknowledgement.ts";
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
    assert.match(jumpFailureText(new Error("unknown")), /open the session/);
    assert.equal(quotaBadge({ windows: [{ key: "seven_day", remaining_percent: 32 }] }).remaining, "7d 32%");
  } finally { applyLanguage("system", "zh"); }
});

test("native jump failures use codes and safe fallback text in both languages", t => {
  t.after(() => applyLanguage("system", "zh"));
  const codes = [
    "unsupported_os", "invalid_target", "invalid_tty", "invalid_session_id", "invalid_project_id",
    "unsupported_app", "jump_task_aborted", "automation_permission_required", "terminal_unresponsive",
    "terminal_tab_not_found", "app_not_found", "app_unresponsive", "app_activation_failed", "open_failed", "timeout",
  ];
  for (const language of ["zh", "en"]) {
    applyLanguage(language, "en");
    const fallback = jumpFailureText(new Error("unknown"));
    for (const unknown of [undefined, null, "系统设置 自动化", new Error("等待超时"), { code: "other", target: "unknown" }]) {
      assert.equal(jumpFailureText(unknown), fallback);
    }
    for (const code of codes) {
      const text = jumpFailureText({ code });
      assert.notEqual(text, fallback, code);
      assert.equal(/\p{Script=Han}/u.test(text), language === "zh", code);
      assert.doesNotMatch(text, /undefined/);
    }
    const permission = jumpFailureText({ code: "automation_permission_required", target: "iTerm2" });
    assert.match(permission, /iTerm2/);
    assert.match(permission, language === "zh" ? /自动化/ : /Automation/);
    assert.match(jumpFailureText({ code: "app_not_found", target: "Antigravity" }), /Antigravity/);
  }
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
