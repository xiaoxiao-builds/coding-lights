import assert from "node:assert/strict";
import test from "node:test";
import * as displayHelpers from "./agent-group-visibility.ts";

import {
  compactAgentSummary,
  compactAttentionProjectCount,
  compactBadgeCount,
  compactRailLabel,
  formatDelegatedAgentsSuffix,
  isProjectPresenceOnly,
  isProviderPresenceOnlyProject,
  projectAgentDisplayTasks,
  visibleAgentIds,
} from "./agent-group-visibility.ts";

test("does not create fixed first-level groups for an empty snapshot", () => {
  assert.deepEqual(visibleAgentIds(new Map()), []);
});

test("row kinds separate open hosts, mapped projects and independently numbered terminal sessions", () => {
  const host = {agent: "fixture", row_kind: "host_presence", task_id: "app"};
  const workspace = {...host, row_kind: "project_presence", task_id: "workspace"};
  const session = {...workspace, row_kind: "session", task_id: "session", current_color: "yellow", current_status: "waiting_confirm"};
  const terminal = {...session, task_id: "terminal", terminal_tty: "ttys009"};
  const other = {...terminal, task_id: "other", terminal_tty: "ttys001"};
  const rows = [host, workspace, session, terminal, other];
  const display = projectAgentDisplayTasks(rows, agent => agent);
  assert.deepEqual([...display.presentAgents], ["fixture"]);
  assert.deepEqual(display.groups.get("fixture").groupedTasks, [workspace, session]);
  assert.deepEqual(display.groups.get("fixture").terminalTasks, [{task: terminal, displayNumber: 2}, {task: other, displayNumber: 1}]);
  assert.deepEqual(displayHelpers.projectConversationTasks(rows), [session]);
  assert.equal(isProjectPresenceOnly({tasks: [workspace]}), true);
  assert.equal(isProjectPresenceOnly({current_status: "presence", current_color: "green", tasks: [workspace]}), true);
  assert.equal(isProjectPresenceOnly({current_status: "running", current_color: "green", tasks: [workspace]}), false);
  assert.equal(isProviderPresenceOnlyProject({tasks: [host]}, t => t.row_kind === "host_presence"), true);
  assert.equal(displayHelpers.projectClickCompletionTask({current_status: "waiting_confirm", tasks: [host, workspace, session]}), session);
  assert.equal(displayHelpers.projectClickCompletionTask({current_status: "waiting_confirm", tasks: rows}), undefined);
});

test("a shared group label applies only when every row carries it", () => {
  const task = {group_label: "Fixture CLI"};
  assert.equal(displayHelpers.providerDisplayLabel([task, task], "Fixture"), "Fixture CLI");
  assert.equal(displayHelpers.providerDisplayLabel([task, {}], "Fixture"), "Fixture");
  assert.equal(displayHelpers.providerDisplayLabel([], "Fixture"), "Fixture");
});

test("active session rows include running and attention states", () => {
  for (const [current_status, current_color, expected] of [
    ["processing", "green", true], ["waiting_approval", "yellow", true], ["failed", "red", true],
    ["idle", "green", false], ["confirmed", "green", false],
  ]) assert.equal(displayHelpers.isActiveProjectTask({row_kind: "session", current_status, current_color}), expected);
  assert.equal(formatDelegatedAgentsSuffix(["codex-desktop", "grok-build"]), " · 调 Codex / Grok Build");
});

test("returns only agents that currently have displayable tasks", () => {
  const groups = new Map([
    ["claude-code", []],
    ["codex-desktop", [{ task_id: "thread-1" }]],
    ["grok-build", []],
  ]);

  assert.deepEqual(visibleAgentIds(groups), ["codex-desktop"]);
});

test("keeps a first-level agent while only its application presence is current", () => {
  const groups = new Map([["codex-desktop", [{ task_id: "thread-1" }]]]);
  assert.deepEqual(
    visibleAgentIds(groups, new Set(["grok-build"])),
    ["codex-desktop", "grok-build"],
  );
});

test("compact summary keeps each recognized app visible", () => {
  assert.equal(compactAgentSummary([
    { agent: "claude-code", label: "Claude Code", projects: [{ current_color: "yellow" }] },
    { agent: "codex-desktop", label: "Codex", projects: Array.from({ length: 4 }, () => ({ current_color: "red" })) },
    { agent: "grok-build", label: "Grok Build", projects: [{ current_color: "yellow" }] },
  ]), "Claude 1 · Codex 4 · Grok 1");
});

test("compact summary omits green projects for every agent", () => {
  assert.equal(compactAgentSummary([
    { agent: "claude-code", label: "Claude Code", projects: [{ current_color: "green" }] },
    { agent: "codex-desktop", label: "Codex", projects: [{ current_color: "green" }] },
  ]), "");
});

test("compact summary counts only yellow and red projects", () => {
  assert.equal(compactAgentSummary([
    {
      agent: "claude-code",
      label: "Claude Code",
      projects: [
        { current_color: "green" },
        { current_color: "yellow" },
        { current_color: "red" },
      ],
    },
  ]), "Claude 2");
});

test("compact summary counts duplicate provider project rows once", () => {
  const groups = [
    {
      agent: "claude-code",
      label: "Claude Code",
      projects: [{ project_id: "shared-claude-project", current_color: "yellow" }],
    },
    {
      agent: "claude",
      label: "Claude",
      projects: [{ project_id: "shared-claude-project", current_color: "red" }],
    },
    {
      agent: "codex",
      label: "Codex",
      projects: [{ project_id: "shared-codex-project", current_color: "yellow" }],
    },
    {
      agent: "codex-desktop",
      label: "Codex",
      projects: [{ project_id: "shared-codex-project", current_color: "red" }],
    },
  ];

  assert.equal(compactAgentSummary(groups), "Claude 1 · Codex 1");
  assert.equal(compactAttentionProjectCount(groups), 2);
});

test("mixed-provider attention summary and trailing total use the same count", () => {
  const groups = [
    {
      agent: "claude-code",
      label: "Claude Code",
      projects: [{ project_id: "same-project", current_color: "yellow" }],
    },
    {
      agent: "codex-desktop",
      label: "Codex",
      projects: [{ project_id: "same-project", current_color: "red" }],
    },
  ];

  assert.equal(compactAgentSummary(groups), "Claude 1 · Codex 1");
  const total = compactAttentionProjectCount(groups);
  assert.equal(total, 2);
  assert.equal(compactBadgeCount(total, "red"), 2);
});

test("compact badge shows the total yellow and red project count", () => {
  assert.equal(compactBadgeCount(2, "yellow"), 2);
  assert.equal(compactBadgeCount(2, "red"), 2);
  assert.equal(compactBadgeCount(0, "red"), undefined);
  assert.equal(compactBadgeCount(3, "green"), undefined);
});

test("compact rail prioritizes faults, project attention, quota alerts, samples and then status", () => {
  const sample = (platform, status, ...values) => ({ platform, status, windows: values.map(remaining_percent => ({ remaining_percent })) });
  const normal = [sample("antigravity", "normal", 48, 32), sample("codex-desktop", "normal", 14)];
  const groups = [
    { agent: "antigravity", label: "Antigravity", projects: [{current_color: "yellow"}, {current_color: "red"}] },
    { agent: "codex-desktop", label: "Codex", projects: [{current_color: "yellow"}] },
  ];
  const alerts = [sample("claude-code", "quota_limited", 0.4), sample("codex-desktop", "quota_blocked", 0)];
  for (const failure of ["监测异常", "未连接"]) assert.equal(compactRailLabel(groups, alerts, failure, false), failure);
  for (const quotas of [normal, alerts]) assert.equal(compactRailLabel(groups, quotas, "待办", true), "Anti 2 · Codex 1");
  assert.equal(compactAttentionProjectCount(groups), 3);
  assert.equal(compactRailLabel([], [...alerts, normal[0]], "额度提醒", true), "Claude <1% · Codex 0%");
  assert.equal(compactRailLabel([], [sample("codex-desktop", "quota_limited", 64)], "额度提醒", true), "Codex 受限");
  assert.equal(compactRailLabel([], [sample("codex-desktop", "quota_blocked")], "额度受限", true), "Codex 用尽");
  const activeGreenGroups = [
    { agent: "antigravity", label: "Antigravity", projects: [{ current_color: "green" }] },
    { agent: "codex-desktop", label: "Codex", projects: [{ current_color: "green" }] },
  ];
  const allActiveGreenGroups = [
    ...activeGreenGroups,
    { agent: "claude-code", label: "Claude", projects: [{ current_color: "green" }] },
  ];
  assert.equal(compactRailLabel([], normal, "运行中", true), "运行中");
  assert.equal(compactRailLabel(activeGreenGroups, normal, "运行中", true), "Anti 32% · Codex 14%");
  assert.equal(compactRailLabel(allActiveGreenGroups, [...normal, sample("claude-code", "normal", 87)], "运行中", true), "Anti 32%·Codex 14%·+1");
  for (const label of ["运行中", "空闲", "已打开", "暂无项目"]) {
    assert.equal(compactRailLabel(activeGreenGroups, [sample("antigravity", "unknown", 5), sample("codex-desktop", "normal", NaN)], label, true), label);
  }
  assert.equal(
    compactRailLabel(
      [{ agent: "codex-desktop", label: "Codex", projects: [{ current_color: "green" }] }],
      [sample("claude-code", "quota_blocked", 0), sample("codex-desktop", "normal", 60)],
      "空闲",
      true,
      [{ agent: "claude-code", quota_phase: "quota_muted" }],
    ),
    "Codex 60%",
  );
  assert.equal(
    compactRailLabel(
      [],
      [sample("claude-code", "normal", 100)],
      "额度已恢复",
      true,
      [{ agent: "claude-code", quota_phase: "quota_recovered" }],
    ),
    "Claude 可用",
  );
});
