import assert from "node:assert/strict";
import test from "node:test";

import { applyLanguage } from "./language.ts";
import { CODEX_UNREAD_GUIDANCE, RUNNING_STATUSES, agentGroupQuotaState, statusOrder, projectAndTaskColors, visibleBulbColors } from "@coding-lights/shared";
import {
  issueDetailText,
  quotaBadge,
  isCodingProjectActive,
  isPassiveGreenStatus,
  redIssueKeys,
  observedRedIssues,
  redShouldBlink,
  nextRedBlinkExpiryMs,
  RED_BLINK_DURATION_MS,
  statusSummaryText,
} from "./running-status.ts";

test("status and unread guidance follow the selected desktop language", t => {
  t.after(() => applyLanguage("system", "zh"));
  applyLanguage("zh", "en");
  assert.equal(statusSummaryText("yellow", "waiting_confirm"), "有回复·待查看");
  assert.match(issueDetailText("adapter_failed", CODEX_UNREAD_GUIDANCE), /未读结果识别暂不可用/u);
  applyLanguage("en", "zh");
  assert.equal(statusSummaryText("yellow", "waiting_confirm"), "New reply");
  assert.equal(issueDetailText("adapter_failed", CODEX_UNREAD_GUIDANCE), CODEX_UNREAD_GUIDANCE);
});

test("shared running statuses drive summaries, sorting, and active projects", () => {
  for (const status of RUNNING_STATUSES) {
    assert.equal(statusSummaryText("green", status), "运行中", status);
    assert.equal(statusOrder(status), 2, status);
    assert.equal(
      isCodingProjectActive({ current_status: status, tasks: [] }),
      true,
      `${status} project`,
    );
    assert.equal(
      isCodingProjectActive({
        current_status: "idle",
        tasks: [{ current_status: status }],
      }),
      true,
      `${status} task`,
    );
  }
});

test("red summary does not extinguish independent yellow and green bulbs", () => {
  const colors = projectAndTaskColors([
    {
      current_color: "red",
      tasks: [{ current_color: "red" }, { current_color: "yellow" }, { current_color: "green" }],
    },
  ]);
  assert.deepEqual([...visibleBulbColors(colors, "red")], ["red", "yellow", "green"]);
  assert.deepEqual([...visibleBulbColors(["red", "yellow", "green"], "red")], [
    "red", "yellow", "green",
  ]);
  assert.deepEqual([...visibleBulbColors(["yellow", "green"], "red", true)], [
    "yellow", "green", "red",
  ]);
  assert.deepEqual([...visibleBulbColors(["yellow", "green"], "red", false, false)], ["red"]);
});

test("tool quota affects the first-level label without replacing stronger task status", () => {
  assert.deepEqual(agentGroupQuotaState("green", "idle", "quota_blocked"), {
    color: "red", status: "quota_blocked",
  });
  assert.deepEqual(agentGroupQuotaState("green", "running", "quota_limited"), {
    color: "yellow", status: "quota_limited",
  });
  assert.deepEqual(agentGroupQuotaState("red", "failed", "quota_limited"), {
    color: "red", status: "failed",
  });
});

test("explicit tool quota block adds red without recoloring running tasks and stops blinking after five minutes", () => {
  const project = {
    project_id: "project-a",
    current_status: "running",
    current_color: "green",
    tasks: [{ task_id: "task-a", current_status: "running", current_color: "green" }],
  };
  const quota = {platform: "codex-desktop", status: "quota_blocked", windows: [], blocked: true};
  assert.deepEqual(projectAndTaskColors([project]), ["green", "green"]);
  const keys = redIssueKeys([project], true, null, [quota]);
  const firstSeen = observedRedIssues(new Map(), keys, 1_000);
  assert.equal(keys.length, 1);
  assert.equal(redShouldBlink(firstSeen, keys, 1_000), true);
  assert.equal(redShouldBlink(firstSeen, keys, 1_000 + RED_BLINK_DURATION_MS), false);
  assert.equal(redIssueKeys([project], true, null).length, 0);
});

test("non-running and malformed statuses retain idle behavior", () => {
  assert.equal(statusSummaryText("green", "idle"), "空闲");
  assert.equal(statusSummaryText("yellow", "running"), "运行中");
  assert.equal(statusSummaryText("green", null), "");
  assert.equal(statusOrder("confirmed"), 1.5);
  assert.equal(statusOrder("idle"), 1);
  assert.ok(statusOrder("waiting_input") > statusOrder("waiting_confirm"));
  assert.ok(statusOrder("waiting_confirm") > statusOrder("paused_by_user"));
  assert.equal(statusOrder(null), 0);
  assert.equal(
    isCodingProjectActive({
      current_status: "idle",
      tasks: [{ current_status: "confirmed" }],
    }),
    false,
  );
  assert.equal(isPassiveGreenStatus("green", "running"), false);
  assert.equal(isPassiveGreenStatus("green", "working"), false);
  assert.equal(isPassiveGreenStatus("green", "confirmed"), true);
  assert.equal(isPassiveGreenStatus("green", "idle"), true);
  assert.equal(isPassiveGreenStatus("green", "running", true), true);
  assert.equal(isPassiveGreenStatus("yellow", "waiting_confirm"), false);
  assert.equal(isPassiveGreenStatus("red", "failed"), false);
});

test("a persistent red issue stops blinking after five minutes without turning green", () => {
  const keys = redIssueKeys([{
    project_id: "project-a",
    current_color: "red",
    current_status: "failed",
    tasks: [{ task_id: "task-a", generation: "generation-a", current_color: "red", current_status: "failed" }],
  }], true, null);
  const firstSeen = observedRedIssues(new Map(), keys, 1_000);
  assert.equal(redShouldBlink(firstSeen, keys, 1_000), true);
  assert.equal(nextRedBlinkExpiryMs(firstSeen, keys, 1_000), RED_BLINK_DURATION_MS);
  assert.equal(redShouldBlink(firstSeen, keys, 1_000 + RED_BLINK_DURATION_MS), false);
  assert.equal(nextRedBlinkExpiryMs(firstSeen, keys, 1_000 + RED_BLINK_DURATION_MS), null);
  assert.deepEqual([...visibleBulbColors(["red", "yellow", "green"], "red")], ["red", "yellow", "green"]);
});

test("unchanged red issue does not restart its timer, but a new generation does", () => {
  const makeKeys = (generation) => redIssueKeys([{
    project_id: "project-a",
    current_color: "red",
    current_status: "failed",
    tasks: [{ task_id: "task-a", generation, current_color: "red", current_status: "failed" }],
  }], true, null);
  const oldKeys = makeKeys("generation-a");
  const firstSeen = observedRedIssues(new Map(), oldKeys, 1_000);
  const refreshed = observedRedIssues(firstSeen, oldKeys, 1_000 + RED_BLINK_DURATION_MS);
  assert.equal(redShouldBlink(refreshed, oldKeys, 1_000 + RED_BLINK_DURATION_MS), false);
  const newKeys = makeKeys("generation-b");
  const next = observedRedIssues(refreshed, newKeys, 1_000 + RED_BLINK_DURATION_MS);
  assert.equal(next.has(oldKeys[0]), false);
  assert.equal(redShouldBlink(next, newKeys, 1_000 + RED_BLINK_DURATION_MS), true);
});

test("missing quota leaves an opened tool without a badge", () => {
  assert.deepEqual(quotaBadge({status: "unknown", windows: []}), {
    label: "", remaining: "", recovery: "", title: "",
  });
});

test("quota badges keep both reset times, exact warning boundaries and period-only labels", () => {
  const window = (key, remaining_percent, reset_at) => ({key, remaining_percent, reset_at});
  const badge = quotaBadge({status: "quota_limited", windows: [
    window("five_hour", 0.000001, 2_000_000_000), window("seven_day", 10.1, 2_000_003_600),
  ]});
  assert.equal(badge.label, "5h <1% · 周 >10%");
  assert.match(badge.title, /0.000001%/u);
  assert.equal(badge.title.match(/重置/gu).length, 2);
  const antigravity = quotaBadge({status: "normal", windows: [window("gemini-weekly", 94), window("claude", 100)]});
  assert.equal(antigravity.label, "周 94%");
  assert.match(antigravity.title, /gemini-weekly · 剩 94%/u);
  assert.match(antigravity.title, /claude · 剩 100%/u);
  assert.match(quotaBadge({status: "quota_blocked", windows: [window("five_hour", 0, 2_000_000_000)]}).label, /预计.*重置/u);
});

test("compact pool badges omit model names, show lowest quota, and preserve all exact model readings in tooltip", () => {
  const badge = quotaBadge({platform: "antigravity", status: "quota_limited", windows: [
    {key: "gemini-3.8-flash-high", remaining_percent: 89},
    {key: "claude-opus-5-5-high", remaining_percent: 42},
    {key: "gemini-3.1-flash-lite", remaining_percent: 8},
  ]});
  assert.equal(badge.remaining, "剩 8%");
  assert.doesNotMatch(badge.label, /Gemini|Claude|Gpt/iu);
  assert.match(badge.title, /gemini-3\.8-flash-high · 剩 89%/u);
  assert.match(badge.title, /claude-opus-5-5-high · 剩 42%/u);
  assert.match(badge.title, /gemini-3\.1-flash-lite · 剩 8%/u);
});

test("standard weekly quota and reset labels distinguish a near reset from a later date", () => {
  const now = new Date(2026, 10, 29, 14, 12).getTime();
  const badge = (value, hours) => quotaBadge({
    status: value === 0 ? "quota_blocked" : "normal",
    windows: [{key: "seven_day", remaining_percent: value, reset_at: now / 1000 + hours * 3600}],
  }, now);
  assert.equal(badge(39, 96).label, "周 39%");
  assert.equal(badge(0, 1).label, "周 0% · 预计 15:12 重置");
  assert.equal(badge(0, 24).recovery, "预计 14:12 重置");
  assert.equal(badge(0, 96).recovery, "预计 12/3 14:12 重置");
  assert.match(badge(0, 96).title, /seven_day · 剩 0% · 12\/3 14:12 重置/u);
});

test("period aliases omit model names, aggregate minimums by period, and keep short-before-week order", () => {
  const badge = (...windows) => quotaBadge({status: "normal", windows: windows.map(
    ([key, remaining_percent]) => ({key, remaining_percent}),
  )}).label;
  for (const week of ["gemini-weekly", "gemini_weekly", "gemini-7d"]) {
    assert.equal(badge([week, 49]), "周 49%");
    for (const short of ["gemini-5h", "gemini_5h"]) {
      assert.equal(badge([short, 97]), "5h 97%");
      assert.equal(badge([week, 49], [short, 97]), "5h 97% · 周 49%");
      assert.equal(badge(["claude-5h", 40], [short, 97], [week, 49]), "5h 40% · 周 49%");
      assert.equal(badge(["claude-opus-5-5-high", 0], [short, 97], [week, 49]), "5h 97% · 周 49% · 另有 0%");
      assert.equal(badge(["claude-opus-5-5-high", 60], [short, 97], [week, 49]), "5h 97% · 周 49%");
    }
  }
  const dualPool = quotaBadge({
    platform: "antigravity",
    status: "normal",
    windows: [
      { key: "3p-weekly", remaining_percent: 0, reset_at: 1796397304 },
      { key: "gemini-5h", remaining_percent: 98.4, reset_at: 1796295757 },
      { key: "gemini-weekly", remaining_percent: 77.1, reset_at: 1796709833 },
    ],
  });
  assert.equal(dualPool.label, "5h 98% · 周 77%");
  assert.equal(dualPool.secondaryAlert, "exhausted");
  assert.equal(dualPool.secondarySummary, "3p 周 0%");
  assert.match(dualPool.title, /3p-weekly · 剩 0%/u);
  const dualPoolLimited = quotaBadge({
    platform: "antigravity",
    status: "normal",
    windows: [
      { key: "3p-weekly", remaining_percent: 8 },
      { key: "gemini-5h", remaining_percent: 90 },
    ],
  });
  assert.equal(dualPoolLimited.secondaryAlert, "limited");
  assert.equal(dualPoolLimited.secondarySummary, "3p 周 8%");
  const dualPoolNormal = quotaBadge({
    platform: "antigravity",
    status: "normal",
    windows: [
      { key: "3p-weekly", remaining_percent: 65 },
      { key: "gemini-5h", remaining_percent: 90 },
    ],
  });
  assert.equal(dualPoolNormal.secondaryAlert, "normal");
  assert.equal(dualPoolNormal.secondarySummary, "3p 周 65%");
  const dualPoolTie = quotaBadge({
    platform: "antigravity",
    status: "normal",
    windows: [
      { key: "3p-5h", remaining_percent: 0, reset_at: 1796295757 },
      { key: "3p-weekly", remaining_percent: 0, reset_at: 1796709833 },
      { key: "gemini-5h", remaining_percent: 90 },
    ],
  });
  assert.equal(dualPoolTie.secondaryAlert, "exhausted");
  assert.equal(dualPoolTie.secondarySummary, "3p 周 0%");
});

test("muted quota suppresses red group color and red blink issue keys while preserving non-quota failures", () => {
  assert.deepEqual(agentGroupQuotaState("green", "idle", "quota_blocked", false), {
    color: "red",
    status: "quota_blocked",
  });
  assert.deepEqual(agentGroupQuotaState("green", "running", "quota_limited", true), {
    color: "green", status: "running",
  });
  assert.deepEqual(agentGroupQuotaState("yellow", "waiting_input", "quota_blocked", true), {
    color: "yellow", status: "waiting_input",
  });
  assert.deepEqual(agentGroupQuotaState("green", "idle", "quota_blocked", true), {
    color: "green",
    status: "idle",
  });
  const quotas = [{ platform: "claude-code", status: "quota_blocked", windows: [{ key: "five_hour", remaining_percent: 0 }] }];
  assert.deepEqual(
    redIssueKeys([], true, null, quotas, [{ agent: "claude-code", quota_phase: "quota_muted" }]),
    [],
  );
  assert.deepEqual(
    redIssueKeys(
      [{
        project_id: "p1",
        current_color: "red",
        current_status: "failed",
        tasks: [
          { agent: "grok-build", task_id: "t1", current_color: "red", current_status: "rate_limit_blocked", generation: "a".repeat(32) },
          { agent: "grok-build", task_id: "t2", current_color: "red", current_status: "failed", generation: "b".repeat(32) },
        ],
      }],
      true,
      null,
      [],
      [{ agent: "grok-build", quota_phase: "quota_muted" }],
    ),
    [JSON.stringify(["task", "p1", "t2", "b".repeat(32), "failed"])],
  );
});
