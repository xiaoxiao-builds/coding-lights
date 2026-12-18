import { completionJumpCanAcknowledgeTask, selectRefreshedJumpTask } from "@coding-lights/shared";
import { openSession } from "./open-session.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {buildViewedTaskAcknowledgement} from "./jump-acknowledgement.ts";

const task = {agent: "fixture", project_id: "p", task_id: "thread", row_kind: "session", current_status: "waiting_confirm",
  completion_id: "a".repeat(64), generation: "b".repeat(32), opaque_jump_handle: "c".repeat(64)};
test("exact and window plans require the bound receipt, generation and clicked completion", () => {
  for (const planned_precision of ["window", "exact_session"]) {
    const plan = {kind: "ax_focus", detail: "thread", handle: task.opaque_jump_handle, planned_precision};
    for (const actual_precision of ["window", "exact_session", "accessibility_required", "unknown"]) {
      const receipt = {handle: plan.handle, detail: "thread", actual_precision};
      const confirm = (current, result = receipt) => completionJumpCanAcknowledgeTask(task, current, plan, result);
      assert.equal(confirm(task), actual_precision === "exact_session" && planned_precision === "exact_session");
      for (const change of [{generation: "invalid"}, {opaque_jump_handle: "other"}, {task_id: "other"},
        {completion_id: "d".repeat(64)}, {current_status: "running"}, {agent: "other"}]) assert.equal(confirm({...task, ...change}), false);
      assert.equal(confirm(task, {...receipt, handle: "other"}), false);
      assert.equal(confirm(task, {...receipt, detail: "other"}), false);
      assert.equal(confirm(task, {...receipt, actual_precision: "requested", detail: null}), false);
    }
  }
});

test("a stale click can rebind to one observed matching surface, preserving only the clicked completion", () => {
  const current = {...task, generation: "e".repeat(32), opaque_jump_handle: "f".repeat(64)};
  const select = (...tasks) => selectRefreshedJumpTask(task, [{project_id: "p", tasks}]);
  assert.equal(select(current)?.task, current);
  assert.equal(select(current, current), null);
  for (const change of [{agent: "other"}, {project_id: "other"}, {task_id: "other"}, {client_surface: "terminal"}, {terminal_tty: "ttys008"},
    {row_kind: "host_presence"}]) assert.equal(select({...current, ...change}), null);
  const plan = {kind: "ax_focus", detail: "thread", handle: current.opaque_jump_handle, planned_precision: "exact_session"};
  const result = {detail: "thread", handle: plan.handle, actual_precision: "exact_session"};
  assert.equal(completionJumpCanAcknowledgeTask(task, current, plan, result), true);
  assert.equal(completionJumpCanAcknowledgeTask(task, {...current, completion_id: "d".repeat(64)}, plan, result), false);
  assert.equal(completionJumpCanAcknowledgeTask({...task, completion_id: undefined}, {...current, completion_id: undefined}, plan, result), false);
});

test("builds a generation-guarded UI acknowledgement payload", () => {
  const generation = "a".repeat(32);
  assert.deepEqual(buildViewedTaskAcknowledgement(
    {
      project_id: "project-a",
      project_name: "Project A",
      repo_path: "C:\\work\\project-a",
    },
    {
      agent: "grok-build",
      task_id: "grok-build-hook-session-a",
      platform: "windows",
      completion_id: "b".repeat(64),
      generation,
    },
    "Seen",
  ), {
    project_id: "project-a",
    project_name: "Project A",
    agent: "grok-build",
    task_id: "grok-build-hook-session-a",
    status: "confirmed",
    message: "Seen",
    cwd: "C:\\work\\project-a",
    terminal_tty: "",
    source: "ui_user_ack",
    platform: "windows",
    completion_id: "b".repeat(64),
    expected_generation: generation,
  });
  assert.throws(
    () => buildViewedTaskAcknowledgement(
      { project_id: "project-a", project_name: "Project A" },
      {
        agent: "grok-build",
        task_id: "grok-build-hook-session-a",
        generation: "invalid",
      },
      "任务已查看",
    ),
    /valid generation/u,
  );
});

test("a Grok Build click acknowledges only the selected conversation and its current completion", async () => {
  const id = "00000006-0000-4000-8000-000000000006";
  const other = "00000007-0000-4000-8000-000000000007";
  const grok = { ...task, agent: "grok-build", task_id: `grok-build-hook-${id}`, platform: "macos",
    source: "grok_build_hook_stop", conversation: { id, title: "Fixture" }, completion_id: undefined };
  for (const scenario of ["selected", "same-title", "wrong-target", "title-only", "window", "approval", "input"]) {
    const clicked = { ...grok, current_status: scenario === "approval" ? "waiting_approval"
      : scenario === "input" ? "waiting_input" : "waiting_confirm" };
    const project = { project_id: clicked.project_id, tasks: [clicked] };
    const plan = { kind: "ax_focus", handle: clicked.opaque_jump_handle, target_label: "Grok Build",
      planned_precision: "exact_session", detail: scenario === "wrong-target" ? other : id, conversationTitle: "Fixture" };
    const events = [];
    await openSession(project, clicked, {
      windowRole: "panel", projects: () => [project], jumpInFlightRef: { current: false },
      setJumpNotice() {}, daemonFetch: async () => ({ json: async () => ({ ok: true, data: plan }) }),
      invoke: async () => ({ handle: plan.handle, action: "focused_grok_build_conversation",
        actual_precision: scenario === "title-only" ? "requested" : scenario === "window" ? "window" : "exact_session",
        detail: scenario === "same-title" ? other : plan.detail }),
      acknowledgeViewedTask: async (owner, selected) => events.push(buildViewedTaskAcknowledgement(owner, selected, "")),
      fetchProjects: async () => {},
    });
    assert.deepEqual(events.map(event => [event.task_id, event.expected_generation, event.status]),
      scenario === "selected" ? [[grok.task_id, grok.generation, "confirmed"]] : [], scenario);
  }

  // Untitled Grok Build UUID conversation acknowledges when native verifies exact tab identity,
  // and refuses when metadata opt-in is off (actual_precision === "requested").
  const untitled = { ...grok, conversation: undefined };
  const untitledProject = { project_id: untitled.project_id, tasks: [untitled] };
  for (const precision of ["exact_session", "requested"]) {
    const acks = [];
    const plan = { kind: "ax_focus", handle: untitled.opaque_jump_handle, target_label: "Grok Build",
      planned_precision: "exact_session", detail: id };
    await openSession(untitledProject, untitled, {
      windowRole: "panel", projects: () => [untitledProject], jumpInFlightRef: { current: false },
      setJumpNotice() {}, daemonFetch: async () => ({ json: async () => ({ ok: true, data: plan }) }),
      invoke: async () => ({ handle: plan.handle, action: "focused_grok_build_conversation",
        actual_precision: precision, detail: precision === "exact_session" ? id : null }),
      acknowledgeViewedTask: async (owner, selected) => acks.push(buildViewedTaskAcknowledgement(owner, selected, "")),
      fetchProjects: async () => {},
    });
    assert.deepEqual(acks.map(event => [event.task_id, event.status]),
      precision === "exact_session" ? [[untitled.task_id, "confirmed"]] : [], `untitled:${precision}`);
  }
});

test("the desktop click sends only a handle, retries stale targets once and acknowledges only the selected reminder", async () => {
  for (const scenario of ["exact", "fallback", "window", "permission", "wrong-plan", "wrong-receipt", "native-error", "aggregate",
    "stale-same", "stale-new", "stale-shared", "stale-again", "terminal-approval", "terminal-exact", "terminal-shared", "terminal-mismatch", "deep-link"]) {
    const task = {agent: "fixture", project_id: "origin", task_id: "session", row_kind: "session", generation: "a".repeat(32),
      opaque_jump_handle: "b".repeat(64), completion_id: "1".repeat(64), current_status: "waiting_confirm", current_color: "yellow"};
    if (scenario.startsWith("terminal-") || scenario === "stale-shared") Object.assign(task, {platform: "macos", terminal_tty: "ttys001", current_status: scenario === "terminal-approval" ? "waiting_approval" : task.current_status});
    const current = {...task, generation: "c".repeat(32), opaque_jump_handle: "d".repeat(64),
      completion_id: scenario === "stale-new" ? "2".repeat(64) : task.completion_id};
    const display = {project_id: "display", project_name: "Fixture", tasks: [task]};
    const calls = [], acknowledgements = [], notices = [];
    const dependencies = {
      projects: () => scenario === "terminal-shared"
        ? [{...display, tasks: [task, {...task, task_id: "other", current_status: "running"}]}] : [display],
      windowRole: "panel", jumpInFlightRef: {current: false},
      setJumpNotice: notice => notices.push(notice),
      daemonFetch: async (url, {body}) => {
        assert.equal(url, "/resolve-jump-target");
        const handle = calls.includes("refresh-binding") ? current.opaque_jump_handle : task.opaque_jump_handle;
        assert.deepEqual(JSON.parse(body), {opaque_jump_handle: handle});
        calls.push("resolve");
        const stale = scenario.startsWith("stale-") && (handle === task.opaque_jump_handle || scenario === "stale-again");
        return {json: async () => stale ? {ok: false, stale: true} : {ok: true, data: {
          detail: task.terminal_tty ?? "session", kind: scenario === "deep-link" ? "deep_link_uri" : task.terminal_tty ? "terminal_tty" : scenario === "window" ? "app_window" : "ax_focus", target_label: "Fixture",
          planned_precision: scenario === "window" ? "window" : "exact_session", handle: scenario === "wrong-plan" ? "other" : handle,
        }}};
      },
      readDesktopProjects: async () => {
        calls.push("refresh-binding");
        const tasks = scenario === "stale-shared"
          ? [current, {...current, task_id: "other", current_status: "waiting_input"}] : [current];
        return {connected: true, snapshot: {data: [{...display, project_id: "origin", tasks}]}};
      },
      invoke: async (command, {target}) => {
        calls.push("native");
        assert.equal(command, "perform_jump");
        if (scenario === "native-error") throw Error("native");
        return {action: scenario === "deep-link" ? "requested_deep_link" : "focused", handle: scenario === "wrong-receipt" ? "other" : target.handle,
          actual_precision: ["fallback", "window"].includes(scenario) ? "window" : scenario === "permission" ? "accessibility_required" : "exact_session",
          detail: scenario === "terminal-mismatch" ? "ttys002" : target.detail};
      },
      acknowledgeViewedTask: async (project, selected) => acknowledgements.push([project.project_id, selected.generation]),
      fetchProjects: async () => {},
    };
    const first = openSession(display, scenario === "aggregate" ? undefined : task, dependencies);
    await openSession(display, task, dependencies);
    await first;
    const expected = ["exact", "stale-same", "terminal-exact"].includes(scenario);
    assert.deepEqual(acknowledgements, expected ? [["origin", scenario === "stale-same" ? current.generation : task.generation]] : [], scenario);
    assert.equal(calls.filter(step => step === "resolve").length, scenario.startsWith("stale-") ? 2 : 1);
    assert.equal(calls.includes("native"), !["wrong-plan", "stale-again"].includes(scenario));
    if (scenario === "permission") assert.match(notices.at(-1), /辅助功能/u);
    if (["window", "deep-link", "fallback"].includes(scenario)) assert.match(notices.at(-1), /提醒会保留/u);
    assert.equal(dependencies.jumpInFlightRef.current, false);
  }
});
