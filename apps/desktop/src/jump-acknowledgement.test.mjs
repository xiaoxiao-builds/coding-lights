import assert from "node:assert/strict";
import test from "node:test";
import { openSession } from "./open-session.ts";
import { applyLanguage } from "./language.ts";

const HANDLE = "a".repeat(64);
const baseTask = {
  task_id: "t-1",
  project_id: "p-1",
  agent: "codex-desktop",
  current_status: "waiting_confirm",
  current_color: "yellow",
  opaque_jump_handle: HANDLE,
};
const baseProject = {
  project_id: "p-1",
  project_name: "Demo",
  current_status: "waiting_confirm",
  current_color: "yellow",
  tasks: [baseTask],
};

test("openSession sends ONLY opaqueJumpHandle + confirmCompletion over pure Tauri IPC", async (t) => {
  t.after(() => applyLanguage("system", "zh"));
  applyLanguage("zh", "zh-CN");
  const calls = [];
  const notices = [];
  let refreshed = 0;
  const jumpInFlightRef = { current: false };

  await openSession(baseProject, baseTask, {
    windowRole: "panel",
    jumpInFlightRef,
    setJumpNotice: (n) => notices.push(n),
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      return {
        outcome: "focused",
        target_label: "Codex",
        actual_precision: "exact_session",
        action: "focused_terminal_session",
        marked_seen: true,
      };
    },
    refreshView: () => {
      refreshed += 1;
    },
  });

  assert.deepEqual(calls, [
    {
      cmd: "open_session",
      args: { opaqueJumpHandle: HANDLE, confirmCompletion: true },
    },
  ]);
  assert.equal(refreshed, 1);
  assert.equal(jumpInFlightRef.current, false);
  assert.match(notices.at(-1), /已切回 Codex，该回复已标记为已读/u);
});

test("openSession handles stale handle, unavailable target, deep links, accessibility, and browser preview cleanly", async (t) => {
  t.after(() => applyLanguage("system", "zh"));
  applyLanguage("en", "en-US");

  // 1. Browser preview never calls IPC
  const noticesBrowser = [];
  let called = false;
  await openSession(baseProject, baseTask, {
    windowRole: "browser",
    jumpInFlightRef: { current: false },
    setJumpNotice: (n) => noticesBrowser.push(n),
    invoke: async () => {
      called = true;
      return { outcome: "focused", marked_seen: false };
    },
    refreshView: () => {},
  });
  assert.equal(called, false);
  assert.match(noticesBrowser.at(-1), /Preview can’t open desktop sessions/u);

  // 2. Stale handle triggers refresh and preserves alert
  let staleRefreshes = 0;
  const staleNotices = [];
  await openSession(baseProject, undefined, {
    windowRole: "panel",
    jumpInFlightRef: { current: false },
    setJumpNotice: (n) => staleNotices.push(n),
    invoke: async (_cmd, args) => {
      assert.equal(args.confirmCompletion, false);
      return { outcome: "stale", marked_seen: false };
    },
    refreshView: () => {
      staleRefreshes += 1;
    },
  });
  assert.equal(staleRefreshes, 1);
  assert.match(staleNotices.at(-1), /Session changed\. Alert kept\./u);

  // 3. Deep link requested reflects task kind honestly (reply vs approval vs question)
  const deepNotices = [];
  await openSession(baseProject, baseTask, {
    windowRole: "panel",
    jumpInFlightRef: { current: false },
    setJumpNotice: (n) => deepNotices.push(n),
    invoke: async () => ({
      outcome: "focused",
      target_label: "Codex",
      actual_precision: "requested",
      action: "requested_deep_link",
      marked_seen: false,
    }),
    refreshView: () => {},
  });
  assert.match(deepNotices.at(-1), /Opening Codex\. The alert clears once you view the reply\./u);

  const approvalNotices = [];
  await openSession(
    { ...baseProject, current_status: "waiting_approval", tasks: [{ ...baseTask, current_status: "waiting_approval" }] },
    { ...baseTask, current_status: "waiting_approval" },
    {
      windowRole: "panel",
      jumpInFlightRef: { current: false },
      setJumpNotice: (n) => approvalNotices.push(n),
      invoke: async () => ({
        outcome: "focused",
        target_label: "Claude Code",
        actual_precision: "requested",
        action: "requested_deep_link",
        marked_seen: false,
      }),
      refreshView: () => {},
    },
  );
  assert.match(approvalNotices.at(-1), /after you approve in the app/u);
  assert.doesNotMatch(approvalNotices.at(-1), /view the reply/u);

  const inputNotices = [];
  await openSession(
    { ...baseProject, current_status: "waiting_input", tasks: [{ ...baseTask, current_status: "waiting_input" }] },
    { ...baseTask, current_status: "waiting_input" },
    {
      windowRole: "panel",
      jumpInFlightRef: { current: false },
      setJumpNotice: (n) => inputNotices.push(n),
      invoke: async () => ({
        outcome: "focused",
        target_label: "Codex",
        actual_precision: "requested",
        action: "requested_deep_link",
        marked_seen: false,
      }),
      refreshView: () => {},
    },
  );
  assert.match(inputNotices.at(-1), /after you answer in the app/u);
  assert.doesNotMatch(inputNotices.at(-1), /view the reply/u);

  const runningNotices = [];
  await openSession(
    { ...baseProject, current_status: "running", current_color: "green", tasks: [{ ...baseTask, current_status: "running", current_color: "green" }] },
    { ...baseTask, current_status: "running", current_color: "green" },
    {
      windowRole: "panel",
      jumpInFlightRef: { current: false },
      setJumpNotice: (n) => runningNotices.push(n),
      invoke: async () => ({
        outcome: "focused",
        target_label: "Codex",
        actual_precision: "requested",
        action: "requested_deep_link",
        marked_seen: false,
      }),
      refreshView: () => {},
    },
  );
  assert.match(runningNotices.at(-1), /Requested Codex\. Alert kept until confirmed\./u);
  assert.doesNotMatch(runningNotices.at(-1), /view the reply/u);

  // 4. Native error maps safely via jumpFailureText
  const errNotices = [];
  await openSession(baseProject, baseTask, {
    windowRole: "panel",
    jumpInFlightRef: { current: false },
    setJumpNotice: (n) => errNotices.push(n),
    invoke: async () => {
      throw { code: "automation_permission_required", target: "iTerm2" };
    },
    refreshView: () => {},
  });
  assert.match(errNotices.at(-1), /Allow Coding Lights to control iTerm2/u);
});

test("openSession retries once with refreshed handle when initial jump reports stale, across any host", async (t) => {
  t.after(() => applyLanguage("system", "zh"));
  applyLanguage("zh", "zh-CN");
  const FRESH_HANDLE = "b".repeat(64);
  const calls = [];
  const notices = [];
  let refreshes = 0;

  await openSession(baseProject, baseTask, {
    windowRole: "panel",
    jumpInFlightRef: { current: false },
    setJumpNotice: (n) => notices.push(n),
    invoke: async (_cmd, args) => {
      calls.push(args);
      if (calls.length === 1) {
        return { outcome: "stale", marked_seen: false };
      }
      return {
        outcome: "focused",
        target_label: "Antigravity",
        actual_precision: "exact_session",
        action: "focused_antigravity_conversation",
        marked_seen: true,
      };
    },
    pullPanelView: async () => ({
      projects: [
        {
          ...baseProject,
          tasks: [{ ...baseTask, opaque_jump_handle: FRESH_HANDLE }],
        },
      ],
    }),
    refreshView: () => {
      refreshes += 1;
    },
  });

  assert.deepEqual(calls, [
    { opaqueJumpHandle: HANDLE, confirmCompletion: true },
    { opaqueJumpHandle: FRESH_HANDLE, confirmCompletion: true },
  ]);
  assert.equal(refreshes, 1);
  assert.match(notices.at(-1), /已切回 Antigravity，该回复已标记为已读/u);

  // If the refreshed task moved out of completion status, retry MUST drop confirmCompletion.
  const callsChangedStatus = [];
  await openSession(baseProject, baseTask, {
    windowRole: "panel",
    jumpInFlightRef: { current: false },
    setJumpNotice: () => {},
    invoke: async (_cmd, args) => {
      callsChangedStatus.push(args);
      return callsChangedStatus.length === 1
        ? { outcome: "stale", marked_seen: false }
        : { outcome: "focused", target_label: "Codex", actual_precision: "exact_session", marked_seen: false };
    },
    pullPanelView: async () => ({
      projects: [
        {
          ...baseProject,
          tasks: [{ ...baseTask, current_status: "running", current_color: "green", opaque_jump_handle: FRESH_HANDLE }],
        },
      ],
    }),
    refreshView: () => {},
  });
  assert.deepEqual(callsChangedStatus, [
    { opaqueJumpHandle: HANDLE, confirmCompletion: true },
    { opaqueJumpHandle: FRESH_HANDLE, confirmCompletion: false },
  ]);
});
