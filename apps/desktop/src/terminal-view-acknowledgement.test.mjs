import assert from "node:assert/strict";
import test from "node:test";

import { createForegroundViewPoller } from "./foreground-view.ts";
import { createSnapshotRecovery } from "./daemon-client.ts";
import {
  exactVisibleTerminalCompletion,
  hasCompletionWithTerminal,
} from "@coding-lights/shared";

const generation = "a".repeat(32);

function projectWithTasks(tasks, projectId = "project-a") {
  return {
    project_id: projectId,
    project_name: "Project A",
    current_status: tasks[0]?.current_status ?? "idle",
    current_color: "yellow",
    tasks,
  };
}

function liveProcess(overrides = {}) {
  return {
    project_id: "project-a",
    agent: "claude-code",
    task_id: "claude-cli-process-42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    source: "claude_code_watcher",
    platform: "macos",
    current_status: "idle",
    current_color: "green",
    terminal_tty: "ttys007",
    generation: "b".repeat(32),
    ...overrides,
  };
}

function completion(overrides = {}) {
  return {
    project_id: "project-a",
    agent: "claude-code",
    task_id: "claude-session-a",
    source: "claude_code_stop_hook",
    platform: "macos",
    current_status: "waiting_confirm",
    current_color: "yellow",
    terminal_tty: "ttys007",
    generation,
    ...overrides,
  };
}

test("selects one completed Claude session only when its live TTY is visibly exact", () => {
  const project = projectWithTasks([completion(), liveProcess()]);
  assert.deepEqual(exactVisibleTerminalCompletion([project], "/dev/ttys007"), {
    project,
    task: project.tasks[0],
  });
  assert.equal(hasCompletionWithTerminal([project]), true);
  assert.equal(exactVisibleTerminalCompletion([project], "ttys008"), null);
});

test("fails closed without live process evidence or with stale and ambiguous identities", () => {
  const withoutProcess = projectWithTasks([completion()]);
  assert.equal(exactVisibleTerminalCompletion([withoutProcess], "ttys007"), null);
  assert.equal(hasCompletionWithTerminal([withoutProcess]), false);
  assert.equal(exactVisibleTerminalCompletion([
    projectWithTasks([completion({ platform: "windows" }), liveProcess()]),
  ], "ttys007"), null);
  const otherProjectProcess = liveProcess({ project_id: "project-b" });
  assert.equal(exactVisibleTerminalCompletion([
    projectWithTasks([completion()]),
    projectWithTasks([otherProjectProcess], "project-b"),
  ], "ttys007"), null);
  assert.equal(hasCompletionWithTerminal([
    projectWithTasks([completion()]),
    projectWithTasks([otherProjectProcess], "project-b"),
  ]), false);
  assert.equal(exactVisibleTerminalCompletion([
    projectWithTasks([completion({ generation: "invalid" }), liveProcess()]),
  ], "ttys007"), null);
  assert.equal(exactVisibleTerminalCompletion([
    projectWithTasks([
      completion(),
      completion({ task_id: "claude-session-b" }),
      liveProcess(),
    ]),
  ], "ttys007"), null);
});

test("ignores approval, input, idle, unsupported agents and malformed terminal rows", () => {
  for (const task of [
    completion({ current_status: "waiting_approval" }),
    completion({ current_status: "waiting_input" }),
    completion({ current_status: "idle" }),
    completion({ agent: "manual" }),
    completion({ terminal_tty: "../private" }),
    completion({ source: "ui_user_ack" }),
  ]) {
    const project = projectWithTasks([task, liveProcess()]);
    assert.equal(exactVisibleTerminalCompletion([project], "ttys007"), null);
    assert.equal(hasCompletionWithTerminal([project]), false);
  }
});

const otherTerminalAgents = [
  { agent: "codex-desktop", source: "codex-cli-adapter", current_status: "completed" },
  { agent: "grok-build", source: "grok_build_hook_stop", current_status: "done" },
  { agent: "antigravity", source: "antigravity_hook_stop", current_status: "success" },
];

test("Codex, Grok Build and Antigravity CLI completions require a direct exact macOS TTY and generation", () => {
  for (const cli of otherTerminalAgents) {
    const task = completion({ ...cli, client_surface: "terminal" });
    const project = projectWithTasks([task]);
    assert.equal(hasCompletionWithTerminal([project]), true);
    assert.deepEqual(exactVisibleTerminalCompletion([project], "/dev/ttys007"), { project, task });
    assert.equal(exactVisibleTerminalCompletion([project], "ttys008"), null);
    for (const override of [
      { current_status: "waiting_input" }, { current_status: "waiting_approval" },
      { generation: "invalid" }, { terminal_tty: null }, { terminal_tty: "x".repeat(65) },
      { platform: "windows" }, { client_surface: "desktop" },
    ]) {
      const invalid = projectWithTasks([{ ...task, ...override }]);
      assert.equal(hasCompletionWithTerminal([invalid]), false);
      assert.equal(exactVisibleTerminalCompletion([invalid], "ttys007"), null);
    }
  }
});

test("a TTY shared by multiple completed CLI conversations is ambiguous across agents and projects", () => {
  const cursor = projectWithTasks([completion({ ...otherTerminalAgents[1] })]);
  const agy = projectWithTasks([completion({
    ...otherTerminalAgents[2], project_id: "project-b", task_id: "agy-1",
  })], "project-b");
  assert.equal(exactVisibleTerminalCompletion([cursor, agy], "ttys007"), null);
  const claude = projectWithTasks([completion(), liveProcess()]);
  assert.equal(exactVisibleTerminalCompletion([claude, agy], "ttys007"), null);
});

test("a different active conversation in the same tab blocks passive confirmation", () => {
  for (const current_status of ["running", "waiting_approval", "waiting_input", "failed"]) {
    const other = completion({...otherTerminalAgents[0], task_id: "other", current_status});
    const project = projectWithTasks([completion(), liveProcess(), other]);
    assert.equal(exactVisibleTerminalCompletion([project], "ttys007"), null);
  }
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function pollerFixture() {
  const state = {
    projects: [projectWithTasks([
      completion(), liveProcess(),
      completion({ task_id: "claude-session-b", terminal_tty: "ttys008" }),
      liveProcess({ task_id: "process-b", terminal_tty: "ttys008" }),
    ])],
    tty: "ttys007",
    observations: 0,
    acknowledgements: [],
    refreshes: 0,
    observe: null,
    acknowledge: null,
    refresh: null,
  };
  const timers = new Map();
  let nextTimer = 0;
  const poller = createForegroundViewPoller({
    projects: () => state.projects,
    invoke: async (command, args) => {
      state.observations += 1;
      if (command === "visible_desktop_session") return state.observe(command, args);
      assert.equal(command, "visible_terminal_session");
      return { action: "observed_terminal_session", detail: state.observe ? await state.observe() : state.tty };
    },
    acknowledge: async ({ project, task }, signal) => {
      state.acknowledgements.push({ taskId: task.task_id, generation: task.generation, signal });
      if (state.acknowledge) await state.acknowledge(task, signal);
      state.projects = state.projects.map((row) => row.project_id === project.project_id
        ? { ...row, tasks: row.tasks.filter((current) => current.task_id !== task.task_id || current.generation !== task.generation) }
        : row);
    },
    refresh: async () => {
      state.refreshes += 1;
      if (state.refresh) await state.refresh();
    },
    schedule: (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    cancel: (id) => timers.delete(id),
    intervalMs: 5_000,
    maxBackoffMs: 60_000,
  });
  return {
    state, timers, poller,
    async tick(expectedDelay = 5_000) {
      assert.equal(timers.size, 1, "exactly one retry may be scheduled");
      const [id, timer] = [...timers][0];
      assert.equal(timer.delay, expectedDelay);
      timers.delete(id);
      timer.callback();
      await settle();
    },
  };
}

test("a reply changing during observation cannot inherit the earlier view", async () => {
  const { state, poller } = pollerFixture();
  const pending = deferred();
  state.observe = () => pending.promise;
  poller.setEnabled(true);
  state.projects = [projectWithTasks([completion({completion_id: "c".repeat(64)}), liveProcess()])];
  pending.resolve("ttys007");
  await settle();
  assert.deepEqual(state.acknowledgements, []);
  poller.setEnabled(false);
});

test("production poller confirms two visible TTYs serially without a true-to-false candidate transition", async () => {
  const fixture = pollerFixture();
  const { state, poller, timers } = fixture;
  poller.setEnabled(true);
  await settle();
  assert.equal(hasCompletionWithTerminal(state.projects), true);
  assert.deepEqual(state.acknowledgements.map((entry) => entry.taskId), ["claude-session-a"]);
  state.tty = "ttys008";
  await fixture.tick();
  assert.deepEqual(state.acknowledgements.map((entry) => entry.taskId), ["claude-session-a", "claude-session-b"]);
  assert.equal(state.observations, 2);
  assert.equal(state.refreshes, 2);
  assert.equal(hasCompletionWithTerminal(state.projects), false);
  assert.equal(timers.size, 0);
});

test("the production poller confirms each non-Claude CLI only after its tab is observed", async () => {
  const fixture = pollerFixture();
  const { state, poller } = fixture;
  state.projects = [projectWithTasks(otherTerminalAgents.map((cli, index) => completion({
    ...cli, task_id: cli.agent, terminal_tty: `ttys00${index + 1}`,
  })))];
  state.tty = "ttys003";
  poller.setEnabled(true);
  await settle();
  state.tty = "ttys002";
  await fixture.tick();
  state.tty = "ttys001";
  await fixture.tick();
  assert.deepEqual(state.acknowledgements.map(({ taskId, generation: observed }) => [taskId, observed]), [
    ["antigravity", generation], ["grok-build", generation], ["codex-desktop", generation],
  ]);
  assert.equal(hasCompletionWithTerminal(state.projects), false);
});

test("candidate arriving during acknowledgement is retained and no observation overlaps the request", async () => {
  const fixture = pollerFixture();
  const { state, poller, timers } = fixture;
  const pending = deferred();
  state.acknowledge = () => pending.promise;
  poller.setEnabled(true);
  await settle();
  state.projects = [projectWithTasks([...state.projects[0].tasks,
    completion({ task_id: "claude-session-c", terminal_tty: "ttys009" }),
    liveProcess({ task_id: "process-c", terminal_tty: "ttys009" }),
  ])];
  poller.setEnabled(true);
  assert.equal(state.observations, 1);
  assert.equal(timers.size, 0);
  state.acknowledge = null;
  pending.resolve();
  await settle();
  state.tty = "ttys008";
  await fixture.tick();
  state.tty = "ttys009";
  await fixture.tick();
  assert.deepEqual(state.acknowledgements.map((entry) => entry.taskId), ["claude-session-a", "claude-session-b", "claude-session-c"]);
  assert.equal(timers.size, 0);
});

test("a generation appearing during a native observation needs its own fresh observation", async () => {
  const fixture = pollerFixture();
  const { state, poller } = fixture;
  const pending = deferred();
  state.observe = () => pending.promise;
  poller.setEnabled(true);
  state.projects = state.projects.map((row) => ({ ...row, tasks: row.tasks.map((task) => task.task_id === "claude-session-a"
    ? { ...task, generation: "c".repeat(32) } : task) }));
  pending.resolve("ttys007");
  await settle();
  assert.equal(state.acknowledgements.length, 0);
  state.observe = null;
  await fixture.tick();
  assert.equal(state.acknowledgements[0].generation, "c".repeat(32));
  poller.setEnabled(false);
});

test("effect interruption and immediate re-enable neither overlap nor acknowledge the old observation", async () => {
  const fixture = pollerFixture();
  const { state, poller, timers } = fixture;
  const pending = deferred();
  state.observe = () => pending.promise;
  poller.setEnabled(true);
  poller.setEnabled(false);
  poller.setEnabled(true);
  assert.equal(state.observations, 1);
  pending.resolve("ttys007");
  await settle();
  assert.equal(state.acknowledgements.length, 0);
  state.observe = null;
  await fixture.tick();
  assert.equal(state.observations, 2);
  assert.equal(state.acknowledgements.length, 1);
  poller.setEnabled(false);
  assert.equal(timers.size, 0);
});

test("409 refreshes current generation and backs off without pretending the stale task was confirmed", async () => {
  const fixture = pollerFixture();
  const { state, poller } = fixture;
  state.acknowledge = async () => { throw new Error("Acknowledgement rejected with HTTP 409"); };
  state.refresh = async () => {
    state.projects = state.projects.map((row) => ({ ...row, tasks: row.tasks.map((task) => task.task_id === "claude-session-a"
      ? { ...task, generation: "d".repeat(32) } : task) }));
  };
  poller.setEnabled(true);
  await settle();
  assert.equal(state.refreshes, 1);
  assert.equal(hasCompletionWithTerminal(state.projects), true);
  state.acknowledge = null;
  await fixture.tick(10_000);
  assert.deepEqual(state.acknowledgements.map((entry) => entry.generation), [generation, "d".repeat(32)]);
  poller.setEnabled(false);
});

test("unmount aborts acknowledgement and suppresses late refresh and timer work", async () => {
  const { state, poller, timers } = pollerFixture();
  const pending = deferred();
  state.acknowledge = () => pending.promise;
  poller.setEnabled(true);
  await settle();
  poller.setEnabled(false);
  assert.equal(state.acknowledgements[0].signal.aborted, true);
  pending.reject(new Error("aborted"));
  await settle();
  assert.equal(state.refreshes, 0);
  assert.equal(timers.size, 0);
});

test("no candidates and unmount during observation stop further work", async () => {
  const { state, poller, timers } = pollerFixture();
  const pending = deferred();
  state.observe = () => pending.promise;
  poller.setEnabled(true);
  state.projects = [];
  poller.setEnabled(false);
  pending.resolve("ttys007");
  await settle();
  assert.equal(state.acknowledgements.length, 0);
  assert.equal(timers.size, 0);
  poller.setEnabled(true);
  assert.equal(state.observations, 1);
});

test("repeated observation failure uses capped exponential backoff and recovers to five seconds", async () => {
  const fixture = pollerFixture();
  const { state, poller } = fixture;
  state.observe = async () => { throw new Error("native observation unavailable"); };
  poller.setEnabled(true);
  await settle();
  for (const delay of [10_000, 20_000, 40_000, 60_000]) await fixture.tick(delay);
  state.observe = null;
  state.tty = null;
  await fixture.tick(60_000);
  await fixture.tick(5_000);
  poller.setEnabled(false);
});

const grokId = "12345678-1234-4000-8000-000000000001";
function grokCompletion(overrides = {}) {
  return completion({
    row_kind: "session", agent: "grok-build", source: "grok_build_hook_stop",
    task_id: `grok-build-hook-${grokId}`, conversation: { id: grokId, title: "Fixture" },
    terminal_tty: undefined, ...overrides,
  });
}

test("only an opted-in pending Grok desktop result triggers a session ID check", async () => {
  const { state, poller, timers } = pollerFixture();
  state.projects = [projectWithTasks([
    { current_status: "waiting_input" }, { current_status: "waiting_approval" }, { current_status: "confirmed" },
    { current_status: "running" }, { platform: "windows" }, { client_surface: "terminal" },
    { source: "other" }, { conversation: undefined }, { task_id: "other" }, { row_kind: "host_presence" },
    { terminal_tty: "ttys007", client_surface: "desktop" }, { generation: undefined },
  ].map(grokCompletion))];
  poller.setEnabled(true);
  await settle();
  assert.equal(state.observations, 0);
  assert.equal(timers.size, 0);
});

test("opening Grok directly only confirms a unique foreground match for the original generation", async () => {
  for (const scenario of ["exact", "background", "other", "duplicate", "new-turn", "approval", "disabled"]) {
    const { state, poller, timers } = pollerFixture();
    const task = grokCompletion();
    state.projects = [projectWithTasks([task])];
    if (scenario === "duplicate") state.projects.push(projectWithTasks([{...task, project_id: "other"}], "other"));
    const calls = [];
    state.observe = async (command, args) => {
      calls.push([command, args]);
      if (scenario === "new-turn") state.projects = [projectWithTasks([grokCompletion({ generation: "f".repeat(32) })])];
      if (scenario === "approval") state.projects = [projectWithTasks([grokCompletion({ current_status: "waiting_approval" })])];
      if (scenario === "disabled") poller.setEnabled(false);
      return scenario === "background" ? null : {kind: "chat_tab", id: scenario === "other" ? "other" : grokId};
    };
    poller.setEnabled(true);
    await settle();
    assert.deepEqual(calls, scenario === "duplicate" ? [] : [["visible_desktop_session", {targets: {chat_tab: [grokId]}}]]);
    assert.deepEqual(state.acknowledgements.map(row => [row.taskId, row.generation]),
      scenario === "exact" ? [[task.task_id, generation]] : [], scenario);
    if (scenario === "exact") assert.equal(timers.size, 0);
    poller.setEnabled(false);
  }
});

test("a shared terminal cannot prove a view and does not start native polling", async () => {
  for (const status of ["waiting_confirm", "waiting_input", "running"]) {
    const {state, poller, timers} = pollerFixture();
    state.projects = [projectWithTasks([liveProcess(), completion(), completion({task_id: "other", current_status: status})])];
    poller.setEnabled(true);
    await settle();
    assert.equal(state.observations, 0);
    assert.equal(timers.size, 0);
  }
});

test("Codex requires the current foreground route after the same reply, even across two open threads", async () => {
  const other = "12345678-1234-4000-8000-000000000002";
  const now = Date.now();
  const task = completion({
    agent: "codex-desktop", task_id: grokId, row_kind: "session", client_surface: "desktop",
    source: "codex_hook_stop", terminal_tty: undefined, completion_id: "1".repeat(64),
    updated_at: new Date(now - 3000).toISOString(),
  });
  for (const scenario of ["current", "not-focused", "before", "future", "expired", "wrong", "new-reply", "other-generation"]) {
    const {state, poller} = pollerFixture();
    const clicked = scenario === "expired" ? {...task, updated_at: new Date(now - 60_000).toISOString()} : task;
    const sibling = {...task, task_id: other};
    state.projects = [projectWithTasks([clicked, sibling])];
    const calls = [];
    state.observe = async (command, args) => {
      calls.push([command, args]);
      if (scenario === "not-focused") return null;
      if (scenario === "new-reply") state.projects = [projectWithTasks([{...task, completion_id: "2".repeat(64)}, sibling])];
      if (scenario === "other-generation") state.projects = [projectWithTasks([{...task, generation: "b".repeat(32)}, sibling])];
      const delta = {"before": -4000, "expired": -20_000, "future": 60_000}[scenario] ?? -1000;
      return {kind: "thread_route", id: scenario === "wrong" ? "other" : task.task_id,
        observed_at: new Date(now + delta).toISOString()};
    };
    poller.setEnabled(true);
    await settle();
    assert.deepEqual(calls, [["visible_desktop_session", {targets: {thread_route: [task.task_id, other]}}]]);
    assert.deepEqual(state.acknowledgements.map(r => r.taskId), scenario === "current" ? [task.task_id] : [], scenario);
    assert.ok(state.projects[0].tasks.includes(sibling));
    poller.setEnabled(false);
  }
});

test("Codex never probes pending questions, approvals or ambiguous thread identities", async () => {
  const {state, poller} = pollerFixture();
  const task = completion({
    agent: "codex-desktop", task_id: grokId, row_kind: "session", client_surface: "desktop",
    source: "codex_hook_stop", terminal_tty: undefined, completion_id: "1".repeat(64), updated_at: new Date().toISOString(),
  });
  state.projects = [projectWithTasks([{}, {}, {current_status: "waiting_input"}, {current_status: "waiting_approval"},
    {client_surface: "unknown"}, {platform: "windows"}, {completion_id: undefined}, {updated_at: undefined}]
    .map((overrides, i) => ({...task, task_id: i < 2 ? grokId : grokId.slice(0, -1) + i, ...overrides})))];
  poller.setEnabled(true);
  await settle();
  assert.equal(state.observations, 0);
  poller.setEnabled(false);
});

test("one focused host cannot clear another host using the same conversation ID", async () => {
  const codex = completion({
    agent: "codex-desktop", task_id: grokId, row_kind: "session", client_surface: "desktop",
    source: "codex_hook_stop", terminal_tty: undefined, completion_id: "1".repeat(64),
    updated_at: new Date(Date.now() - 1000).toISOString(),
  });
  const grok = grokCompletion();
  const malformed = grokCompletion({task_id: "grok-build-hook-invalid", conversation: {id: "invalid"}});
  const {state, poller, tick} = pollerFixture();
  state.projects = [projectWithTasks([grok, codex, malformed])];
  let result = {kind: "unrecognized", id: grokId};
  const probes = [];
  state.observe = async (_, {targets}) => { probes.push(targets); return result; };
  poller.setEnabled(true);
  await settle();
  assert.deepEqual(probes[0], {thread_route: [grokId], chat_tab: [grokId]});
  assert.equal(state.acknowledgements.length, 0);
  result = {kind: "thread_route", id: grokId, observed_at: new Date().toISOString()};
  await tick();
  assert.deepEqual(state.acknowledgements.map(r => r.taskId), [codex.task_id]);
  result = {kind: "chat_tab", id: grokId};
  await tick();
  assert.deepEqual(probes.at(-1), {chat_tab: [grokId]});
  assert.deepEqual(state.projects[0].tasks, [malformed]);
  poller.setEnabled(false);
});

test("nudge accelerates post-jump observation briefly without overlapping or persisting fast polling", async () => {
  const codex = completion({
    agent: "codex-desktop", task_id: grokId, row_kind: "session", client_surface: "desktop",
    source: "codex_hook_stop", terminal_tty: undefined, completion_id: "1".repeat(64),
    updated_at: new Date(Date.now() - 1000).toISOString(),
  });
  const { state, poller, timers, tick } = pollerFixture();
  state.projects = [projectWithTasks([codex])];
  state.observe = async () => null;
  poller.nudge();
  assert.equal(timers.size, 0);
  poller.setEnabled(true);
  await settle();
  assert.equal(state.observations, 1);
  assert.deepEqual([...timers.values()].map((t) => t.delay), [5000]);

  poller.nudge(400);
  assert.deepEqual([...timers.values()].map((t) => t.delay), [400]);
  await tick(400);
  assert.equal(state.observations, 2);
  assert.deepEqual([...timers.values()].map((t) => t.delay), [800]);
  await tick(800);
  assert.equal(state.observations, 3);
  assert.deepEqual([...timers.values()].map((t) => t.delay), [5000]);

  poller.setEnabled(false);
});

test("nudge during an in-flight probe is never wiped out by completion, error, or 409 conflict", async () => {
  const threadA = "11111111-1111-4111-8111-111111111111";
  const threadB = "22222222-2222-4222-8222-222222222222";
  const makeCodex = (taskId, generation) => completion({
    agent: "codex-desktop", task_id: taskId, row_kind: "session", client_surface: "desktop",
    source: "codex_hook_stop", terminal_tty: undefined, completion_id: "1".repeat(64),
    generation,
    updated_at: new Date(Date.now() - 1000).toISOString(),
  });

  // Case 1: in-flight probe confirms another session A while user clicks B -> still schedules fast 400ms probe for B
  {
    const { state, poller, timers, tick } = pollerFixture();
    state.projects = [projectWithTasks([
      makeCodex(threadA, "a".repeat(32)),
      makeCodex(threadB, "b".repeat(32)),
    ])];
    const inflight = deferred();
    state.observe = async () => inflight.promise;
    poller.setEnabled(true);
    await settle();
    poller.nudge(400, threadB);
    inflight.resolve({ kind: "thread_route", id: threadA, observed_at: new Date().toISOString() });
    await settle();
    assert.deepEqual(state.acknowledgements.map((r) => r.taskId), [threadA]);
    assert.deepEqual([...timers.values()].map((t) => t.delay), [400]);
    state.observe = async () => ({ kind: "thread_route", id: threadB, observed_at: new Date().toISOString() });
    await tick(400);
    assert.deepEqual(state.acknowledgements.map((r) => r.taskId), [threadA, threadB]);
    poller.setEnabled(false);
  }

  // Case 2: in-flight probe throws error while user clicks B -> error does not trigger 10s backoff or drop nudge
  {
    const { state, poller, timers } = pollerFixture();
    state.projects = [projectWithTasks([makeCodex(threadB, "b".repeat(32))])];
    const inflight = deferred();
    state.observe = async () => inflight.promise;
    poller.setEnabled(true);
    await settle();
    poller.nudge(400, threadB);
    inflight.reject(new Error("transient probe error"));
    await settle();
    assert.deepEqual([...timers.values()].map((t) => t.delay), [400]);
    poller.setEnabled(false);
  }

  // Case 3: in-flight probe hits stale 409 conflict while user clicks B -> refreshes and runs 400ms probe
  {
    const { state, poller, timers } = pollerFixture();
    state.projects = [projectWithTasks([makeCodex(threadB, "b".repeat(32))])];
    const inflight = deferred();
    state.observe = async () => inflight.promise;
    state.acknowledge = async () => {
      const err = new Error("HTTP 409");
      err.status = 409;
      err.code = "stale_acknowledgement";
      throw err;
    };
    poller.setEnabled(true);
    await settle();
    poller.nudge(400, threadB);
    inflight.resolve({ kind: "thread_route", id: threadB, observed_at: new Date().toISOString() });
    await settle();
    assert.equal(state.refreshes, 1);
    assert.deepEqual([...timers.values()].map((t) => t.delay), [400]);
    poller.setEnabled(false);
  }

  // Case 4: standalone stale 409 refreshes without entering 10s exponential backoff, whereas 503 still backs off
  {
    const { state, poller, timers, tick } = pollerFixture();
    state.projects = [projectWithTasks([makeCodex(threadB, "b".repeat(32))])];
    state.observe = async () => ({ kind: "thread_route", id: threadB, observed_at: new Date().toISOString() });
    let failMode = "409";
    state.acknowledge = async () => {
      if (failMode === "409") {
        const err = new Error("HTTP 409");
        err.status = 409;
        err.code = "stale_acknowledgement";
        throw err;
      }
      const err = new Error("HTTP 503");
      err.status = 503;
      throw err;
    };
    poller.setEnabled(true);
    await settle();
    assert.deepEqual([...timers.values()].map((t) => t.delay), [5000]);
    failMode = "503";
    await tick(5000);
    assert.deepEqual([...timers.values()].map((t) => t.delay), [10000]);
    // Recovering with an explicit stale 409 that refreshes cleanly must reset the prior 503 backoff to 5s.
    failMode = "409";
    await tick(10000);
    assert.deepEqual([...timers.values()].map((t) => t.delay), [5000]);
    poller.setEnabled(false);
  }

  // Case 5: bare 409 without an explicit stale conflict code must back off to 10s
  {
    const { state, poller, timers } = pollerFixture();
    state.projects = [projectWithTasks([makeCodex(threadB, "b".repeat(32))])];
    state.observe = async () => ({ kind: "thread_route", id: threadB, observed_at: new Date().toISOString() });
    state.acknowledge = async () => {
      const err = new Error("HTTP 409");
      err.status = 409;
      throw err;
    };
    poller.setEnabled(true);
    await settle();
    assert.deepEqual([...timers.values()].map((t) => t.delay), [10000]);
    poller.setEnabled(false);
  }

  // Case 6: real createSnapshotRecovery failing during refresh does not reset prior 503 backoff on stale 409
  {
    const projects = [projectWithTasks([makeCodex(threadB, "b".repeat(32))])];
    let allowRefresh = false;
    let ackMode = "503";
    const committed = [];
    const recovery = createSnapshotRecovery(
      async () => allowRefresh
        ? { connected: true, snapshot: { daemon_epoch: "epoch-1", revision: 2, global_color: "yellow", data: projects, quotas: [], tools: [] } }
        : { connected: false },
      (snapshot) => committed.push(snapshot.revision),
      () => {},
    );
    recovery.acceptFull("epoch-1", 1);
    const timers = new Map();
    let nextTimer = 0;
    const poller = createForegroundViewPoller({
      projects: () => projects,
      invoke: async () => ({ kind: "thread_route", id: threadB, observed_at: new Date().toISOString() }),
      acknowledge: async () => {
        if (ackMode === "503") {
          const err = new Error("HTTP 503");
          err.status = 503;
          throw err;
        }
        const err = new Error("HTTP 409");
        err.status = 409;
        err.code = "stale_acknowledgement";
        throw err;
      },
      refresh: () => recovery.refresh(),
      schedule: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
      cancel: (id) => timers.delete(id),
      intervalMs: 5_000,
      maxBackoffMs: 60_000,
    });
    const tick = async (expectedDelay) => {
      assert.equal(timers.size, 1);
      const [id, timer] = [...timers][0];
      assert.equal(timer.delay, expectedDelay);
      timers.delete(id);
      timer.callback();
      await settle();
    };
    poller.setEnabled(true);
    await settle();
    assert.deepEqual(committed, []);
    // 503 + failed refresh -> 10s backoff
    ackMode = "409";
    await tick(10_000);
    // Stale 409 + failed refresh -> must NOT clear backoff (stays 10s)
    assert.deepEqual(committed, []);
    allowRefresh = true;
    await tick(10_000);
    // Stale 409 + successful refresh -> commits revision 2 and recovers to 5s
    assert.deepEqual(committed, [2]);
    assert.deepEqual([...timers.values()].map((t) => t.delay), [5_000]);
    poller.setEnabled(false);
    recovery.reset();
  }
});
