import { describe, expect, it, vi } from "vitest";
import { decodeDesktopProjectsResponse } from "@coding-lights/shared";
import {
  useDaemonAppTestHarness,
  AUTHORIZATION,
} from "./__tests__/app-fixture.js";
import {
  ackEvent,
  antigravityEvent,
  claudeEvent,
  codexEvent,
  codexHookEvent,
} from "./__tests__/event-factory.js";

const {
  createApp, getProjects,
} = useDaemonAppTestHarness();

describe("Antigravity lifecycle and confirmation", () => {
  const base = {
    agent: "antigravity", project_id: "synthetic-antigravity-project", project_name: "Synthetic",
    task_id: "synthetic-antigravity-session", platform: "macos", client_surface: "desktop",
  };

  it("backfills an exact completion, keeps metadata separate, and yields to later hooks", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const start = Date.now() - 60_000;
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const snapshot = async () => (await instance.inject({ url: "/projects", headers })).json();
    const task = async () => (await snapshot()).data[0]?.tasks[0];
    const unread = (time: number, completion_id = "a".repeat(64)) => ({
      ...base, project_id: "antigravity-unlinked", project_name: "未关联项目", cwd: "",
      status: "waiting_confirm", source: "antigravity_desktop_unread", completion_id, timestamp: new Date(time).toISOString(),
    });
    const hook = (time: number, active: boolean) => ({
      ...base, cwd: "/synthetic/linked", status: active ? "running" : "idle",
      source: active ? "antigravity_hook_pre_invocation" : "antigravity_hook_session_start",
      timestamp: new Date(time).toISOString(),
    });
    expect((await post(hook(start - 1000, false))).statusCode).toBe(200);
    expect((await post(unread(start))).statusCode).toBe(200);
    const first = await task();
    expect(first).toMatchObject({ current_status: "waiting_confirm", current_color: "yellow",
      project_id: "antigravity-unlinked", updated_at: unread(start).timestamp, completion_id: "a".repeat(64) });
    expect(first.cwd ?? "").toBe("");
    expect((await snapshot()).data).toHaveLength(1);
    expect((await post(hook(start + 100, false))).json().data.state_changed).toBe(false);
    expect(await task()).toEqual(first);
    const metadata = { ...base, project_id: first.project_id, source: "antigravity_metadata",
      status: "metadata", expected_generation: first.generation, conversation: { id: base.task_id, title: "Fixture title" } };
    expect((await post(metadata)).statusCode).toBe(200);
    expect(await task()).toMatchObject({ ...first, conversation: metadata.conversation });
    expect((await post({ ...metadata, conversation: { ...metadata.conversation, preview: "fixture" } })).statusCode).toBe(400);
    expect((await post({ ...metadata, conversation: null })).statusCode).toBe(200);
    expect((await task()).conversation).toBeUndefined();
    const ack = ackEvent({
      agent: base.agent,
      task_id: base.task_id,
      project_id: first.project_id,
      expected_generation: first.generation,
      completion_id: first.completion_id,
    });
    for (const mismatch of [{completion_id: "f".repeat(64)}, {project_id: "other"}, {platform: "windows"}]) {
      expect((await post({...ack, ...mismatch})).statusCode).toBe(409);
      expect(await task()).toEqual(first);
    }
    expect((await post(ack)).statusCode).toBe(200);
    expect((await post(metadata)).statusCode).toBe(409);
    expect((await snapshot()).acknowledged_completions).toMatchObject([{ completion_id: first.completion_id }]);
    expect((await post(unread(start))).json().data.state_changed).toBe(false);
    expect(await task()).toMatchObject({ current_status: "confirmed", client_surface: "desktop" });
    const confirmed = await task();
    const confirmedMs = Date.parse(confirmed.updated_at);
    const acknowledgements = (await snapshot()).acknowledged_completions;
    expect((await post(hook(confirmedMs, false))).json().data.state_changed).toBe(false);
    expect((await post(unread(start))).json().data.state_changed).toBe(false);
    expect(await task()).toEqual(confirmed);
    expect((await snapshot()).acknowledged_completions).toEqual(acknowledgements);
    expect((await post(unread(confirmedMs, "b".repeat(64)))).json().data.state_changed).toBe(false);
    const nextTime = confirmedMs + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(nextTime);
    try {
      expect((await post(unread(nextTime, "b".repeat(64)))).statusCode).toBe(200);
      const second = await task();
      expect(second).toMatchObject({ current_status: "waiting_confirm", completion_id: "b".repeat(64) });
      expect(second.generation).not.toBe(first.generation);
      const archive = { agent: base.agent, task_id: base.task_id, project_id: second.project_id, platform: "macos",
        source: "antigravity_desktop_unread", status: "inactive", expected_generation: second.generation };
      expect((await post({ ...archive, expected_generation: first.generation })).statusCode).toBe(409);
      expect((await post(archive)).statusCode).toBe(200);
      expect(await task()).toBeUndefined();
      expect((await post(unread(nextTime + 1000, "c".repeat(64)))).statusCode).toBe(200);
      expect((await post(hook(nextTime + 2000, true))).statusCode).toBe(200);
      const running = await task();
      expect(running).toMatchObject({ project_id: base.project_id, current_status: "running", source: "antigravity_hook_pre_invocation" });
      expect((await post({ ...archive, project_id: base.project_id, expected_generation: running.generation })).statusCode).toBe(409);
      expect((await post(unread(nextTime + 1000, "c".repeat(64)))).json().data.state_changed).toBe(false);
      expect(await task()).toEqual(running);
    } finally { clock.mockRestore(); }
  });

  it("keeps trailing PostInvocation passive and suppresses a delayed SQLite write after a hook acknowledgement", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const tasks = async () => (await instance.inject({ url: "/projects", headers })).json().data;
    const start = Date.now();
    const hook = (name: string, status: string, offset: number) => post({
      ...base, status, source: `antigravity_hook_${name}`, timestamp: new Date(start + offset).toISOString(),
    });
    const passive = { state_changed: false, task_completed: false };
    expect((await hook("post_invocation", "running", 0)).json().data).toMatchObject(passive);
    expect(await tasks()).toHaveLength(0);
    await hook("stop", "waiting_confirm", 5);
    const yellow = (await tasks())[0].tasks[0];
    expect((await hook("post_invocation", "running", 30)).json().data).toMatchObject(passive);
    expect((await tasks())[0].tasks[0]).toEqual(yellow);
    await post({ ...base, client_surface: undefined, source: "ui_user_ack", status: "confirmed",
      expected_generation: yellow.generation });
    const confirmed = (await tasks())[0].tasks[0];
    expect(confirmed.current_status).toBe("confirmed");
    expect((await hook("post_invocation", "running", 50)).json().data).toMatchObject(passive);
    expect((await post({ ...base, source: "antigravity_desktop_unread", status: "waiting_confirm",
      cwd: "/synthetic/project", completion_id: "b".repeat(64), timestamp: new Date(start + 100).toISOString() })).json().data)
      .toMatchObject(passive);
    expect((await tasks())[0].tasks[0]).toEqual(confirmed);
    await hook("pre_invocation", "running", 200);
    await hook("stop", "waiting_confirm", 300);
    expect((await tasks())[0].tasks[0].current_status).toBe("waiting_confirm");
  });

  it("retires the exact desktop generation, including its confirmation and otherwise empty project", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const snapshot = async () => (await instance.inject({ url: "/projects", headers })).json();
    const timestamp = new Date().toISOString();
    const retire = (generation: string) => post({ ...base, client_surface: undefined,
      source: "antigravity_watcher", status: "inactive", expected_generation: generation });
    for (const [hook, status] of [["pre_invocation", "running"], ["session_start", "idle"], ["stop", "waiting_confirm"]]) {
      expect((await post({ ...base, source: `antigravity_hook_${hook}`, status, timestamp })).statusCode).toBe(200);
      const row = (await snapshot()).data[0].tasks[0];
      expect((await retire(row.generation)).statusCode).toBe(200);
      expect(await snapshot()).toMatchObject({ data: [], acknowledged_completions: [] });
    }
    await post({ ...base, source: "antigravity_hook_stop", status: "waiting_confirm", timestamp });
    const yellow = (await snapshot()).data[0].tasks[0];
    await post({ ...base, client_surface: undefined, source: "ui_user_ack", status: "confirmed", expected_generation: yellow.generation });
    const confirmed = await snapshot();
    expect(confirmed.acknowledged_completions).toHaveLength(1);
    expect((await retire(yellow.generation)).statusCode).toBe(409);
    expect((await retire(confirmed.data[0].tasks[0].generation)).statusCode).toBe(200);
    expect(await snapshot()).toMatchObject({ data: [], acknowledged_completions: [] });
    await post({ ...base, source: "antigravity_hook_stop", status: "waiting_confirm", timestamp,
      client_surface: "terminal", terminal_tty: "ttys007" });
    const terminal = (await snapshot()).data[0].tasks[0];
    expect((await retire(terminal.generation)).statusCode).toBe(409);
    expect((await snapshot()).data[0].tasks[0]).toEqual(terminal);
  });

  it.each([
    ["claude-code", "claude_code_post_tool_use_hook", "claude_code_stop_hook", "claude_code_stop_failure_hook"],
    ["grok-build", "grok_build_hook_activity", "grok_build_hook_stop", "grok_build_hook_stop"],
  ])("admits headless %s Hook failures only with a monitored parent", async (agent, activity, stop, failure) => {
    const instance = await createApp();
    const headers = {authorization: AUTHORIZATION};
    const post = (payload: object) => instance.inject({method: "POST", url: "/event", headers, payload});
    const child = {agent, project_id: "worker", task_id: "worker-session", platform: "macos",
      client_surface: "unknown", orchestrator_agent: "codex-desktop", delegation_origin: "agent_executor"};
    const completion = {source: stop, status: "waiting_confirm",
      ...(agent === "claude-code" ? {autonomous_active: true} : {})};
    for (const event of [{source: activity, status: "running"}, completion,
      {source: agent === "claude-code" ? "claude_code_session_start_hook" : stop, status: "idle",
        ...(agent === "claude-code" ? {claude_session_start_source: "startup"} : {})}, {source: failure, status: "failed"}]) {
      const response = await post({...child, ...event});
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toMatchObject({state_changed: false, task_completed: false});
    }
    expect(getProjects({watcherLease: "codex-macos"}).data).toEqual([]);
    expect((await post(codexEvent({ project_id: "parent", task_id: "parent" }))).statusCode).toBe(200);
    expect((await post({...child, source: failure, status: "failed"})).json().data.state_changed).toBe(false);
    expect((await post(codexEvent({ project_id: child.project_id, task_id: "same-project-parent" }))).statusCode).toBe(200);
    expect((await post({...child, ...completion})).json().data.task_completed).toBe(false);
    expect((await post({...child, source: failure, status: "failed"})).json().data.state_changed).toBe(true);
    expect(getProjects().data?.find(p => p.project_id === "worker")?.tasks.find(t => t.task_id === child.task_id)?.current_color).toBe("red");
  });

  it("reports a headless delegated failure only for a monitored executor", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const failure = { ...base, source: "antigravity_hook_stop", status: "failed", client_surface: "unknown",
      orchestrator_agent: "claude-code", delegation_origin: "agent_executor", antigravity_user_initiated: false,
      timestamp: new Date().toISOString() };
    expect((await post(failure)).json().data.state_changed).toBe(false);
    expect((await post({ ...failure, status: "waiting_confirm" })).statusCode).toBe(400);
    expect((await post(claudeEvent({ project_id: base.project_id, task_id: "parent" }))).statusCode).toBe(200);
    expect((await post(failure)).statusCode).toBe(200);
    expect((await instance.inject({ url: "/projects", headers })).json().data[0].tasks)
      .toEqual(expect.arrayContaining([expect.objectContaining({ task_id: base.task_id, current_status: "failed", current_color: "red" })]));
  });

  it("creates an unlinked running root only once and never binds unlinked workers", async () => {
    const instance = await createApp();
    const post = (payload: object) => instance.inject({
      method: "POST", url: "/event", headers: { authorization: AUTHORIZATION }, payload,
    });
    const restore = { ...base, project_id: "antigravity-unlinked", source: "antigravity_watcher", status: "running", cwd: "" };
    expect((await post({ ...restore, cwd: "/fixture/project" })).statusCode).toBe(400);
    expect((await post({ ...restore, project_id: "linked" })).statusCode).toBe(400);
    expect((await post({ ...restore, expected_generation: "0".repeat(32) })).statusCode).toBe(409);
    expect((await post(restore)).statusCode).toBe(200);
    expect((await post(restore)).statusCode).toBe(409);
    expect((await post(codexEvent({
      project_id: restore.project_id,
      task_id: "codex-cli-process-73-0000000000000073",
      source: "codex-cli-adapter",
      status: "idle",
      orchestrator_agent: "antigravity",
      delegation_origin: "agent_executor",
    }))).statusCode).toBe(200);
    const tasks = getProjects().data?.flatMap(p => p.tasks);
    expect(tasks).toHaveLength(1);
    expect(tasks?.[0]?.delegated_agents).toBeUndefined();
  });

  it("shows a delegated Codex question only inside an independently observed Codex group", async () => {
    const instance = await createApp();
    const post = (payload: object) => instance.inject({
      method: "POST", url: "/event", headers: { authorization: AUTHORIZATION }, payload,
    });
    const question = codexEvent({
      project_id: "worker",
      task_id: "00000006-0000-4000-8000-000000000006",
      source: "codex_hook_pre_tool_use",
      status: "waiting_input",
      client_surface: "unknown",
      orchestrator_agent: "antigravity",
      delegation_origin: "agent_executor",
      timestamp: new Date().toISOString().replace("Z", "000001Z"),
    });
    expect((await post(question)).statusCode).toBe(200);
    expect(getProjects().data).toEqual([]);
    expect(getProjects({ watcherLease: "codex-macos" }).data?.[0]?.tasks[0]?.current_status).toBe("waiting_input");
    const presence = codexEvent({
      project_id: "codex-desktop-presence",
      task_id: "codex-desktop-process-42-0000000000000042",
      status: "idle",
    });
    expect((await post(presence)).statusCode).toBe(200);
    expect(getProjects().data?.flatMap(p => p.tasks).some(task => task.task_id === question.task_id)).toBe(true);
    const generation = getProjects().data?.find(p => p.project_id === presence.project_id)?.tasks[0]?.generation;
    expect((await post({ ...presence, status: "inactive", expected_generation: generation })).statusCode).toBe(200);
    expect(getProjects().data).toEqual([]);
  });

  it("reconciles only settled desktop running generations with recent database evidence", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const current = async () => (await instance.inject({ url: "/projects", headers })).json().data[0].tasks[0];
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const running = { ...base, source: "antigravity_hook_pre_invocation", status: "running", cwd: "/synthetic/workspace" };
      await post({ ...running, timestamp: new Date(start).toISOString() });
      const first = await current();
      const idle = { ...base, project_name: undefined, status: "idle", source: "antigravity_watcher", expected_generation: first.generation };
      const unread = (ms: number, expected_generation?: string) => post({
        ...base, cwd: running.cwd, status: "waiting_confirm", source: "antigravity_desktop_unread",
        completion_id: "a".repeat(64), timestamp: new Date(ms).toISOString(),
        ...(expected_generation ? { expected_generation } : {}),
      });
      clock.mockReturnValue(start + 2999);
      expect((await post(idle)).statusCode).toBe(409);
      expect((await unread(start, first.generation)).json().data.state_changed).toBe(false);
      clock.mockReturnValue(start + 3000);
      expect((await unread(start - 2001, first.generation)).json().data.state_changed).toBe(false);
      await post({ ...running, timestamp: new Date(start + 3000).toISOString() });
      const second = await current();
      expect(second.generation).not.toBe(first.generation);
      clock.mockReturnValue(start + 6000);
      expect((await post(idle)).statusCode).toBe(409);
      // Stale unread from first generation or missing expected_generation must never overwrite a newer running turn.
      expect((await unread(start + 2000, first.generation)).statusCode).toBe(409);
      expect((await unread(start + 4000)).json().data.state_changed).toBe(false);
      expect((await post({ ...idle, expected_generation: second.generation })).statusCode).toBe(200);
      expect(await current()).toMatchObject({ current_status: "idle", cwd: running.cwd });
      await post({ ...running, timestamp: new Date(start + 6000).toISOString() });
      const third = await current();
      clock.mockReturnValue(start + 9000);
      expect((await unread(start + 4000, third.generation)).json().data.state_changed).toBe(true);
      expect(await current()).toMatchObject({ current_status: "waiting_confirm" });
    } finally { clock.mockRestore(); }
  });

  it("preserves active delegations across running Stop and passive watcher events, and supports bidirectional running recovery", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const current = async () => (await instance.inject({ url: "/projects", headers })).json().data[0].tasks[0];
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await post({ ...base, source: "antigravity_hook_pre_invocation", status: "running", cwd: "/synthetic/workspace",
        timestamp: new Date(start).toISOString() });
      const parentBeforeDelegation = await current();
      // Codex delegated worker binds to parent without changing parent's generation.
      expect((await post(codexEvent({
        project_id: base.project_id,
        project_name: base.project_name,
        task_id: "codex-cli-process-42-0123456789abcdef",
        status: "idle",
        source: "codex-cli-adapter",
        cwd: "/synthetic/workspace",
        orchestrator_agent: "antigravity",
        delegation_origin: "agent_executor",
      }))).statusCode).toBe(200);
      expect(await current()).toMatchObject({
        current_status: "running",
        generation: parentBeforeDelegation.generation,
        delegated_agents: ["codex-desktop"],
      });

      // Stop mapped to running (fullyIdle=false) must keep active bound delegation alive.
      clock.mockReturnValue(start + 1000);
      expect((await post({
        ...base, source: "antigravity_hook_stop", status: "running",
        antigravity_execution_num: 1, timestamp: new Date(start + 1000).toISOString(),
      })).statusCode).toBe(200);
      const afterRunningStop = await current();
      expect(afterRunningStop).toMatchObject({ current_status: "running", delegated_agents: ["codex-desktop"] });

      // Late watcher idle or passive unread with current generation must be rejected/ignored while delegated child is active.
      clock.mockReturnValue(start + 5000);
      expect((await post({
        ...base, project_name: undefined, status: "idle", source: "antigravity_watcher",
        expected_generation: afterRunningStop.generation,
      })).statusCode).toBe(409);
      expect((await post({
        ...base, cwd: "/synthetic/workspace", status: "waiting_confirm", source: "antigravity_desktop_unread",
        completion_id: "c".repeat(64), timestamp: new Date(start + 4500).toISOString(),
      })).json().data.state_changed).toBe(false);
      expect(await current()).toMatchObject({ current_status: "running", delegated_agents: ["codex-desktop"] });

      // Terminal Stop (waiting_confirm) releases delegation cleanly.
      clock.mockReturnValue(start + 6000);
      expect((await post({
        ...base, source: "antigravity_hook_stop", status: "waiting_confirm",
        antigravity_execution_num: 2, timestamp: new Date(start + 6000).toISOString(),
      })).statusCode).toBe(200);
      const waitingTask = await current();
      expect(waitingTask.current_status).toBe("waiting_confirm");
      expect(waitingTask.delegated_agents).toBeUndefined();

      // Watcher cannot force running on waiting_confirm, but CAN recover confirmed and idle with exact generation.
      expect((await post({
        ...base, project_name: undefined, status: "running", source: "antigravity_watcher",
        expected_generation: waitingTask.generation,
      })).statusCode).toBe(409);

      expect((await post({
        ...base, client_surface: undefined, status: "confirmed", source: "ui_user_ack",
        expected_generation: waitingTask.generation,
      })).statusCode).toBe(200);
      const confirmedTask = await current();
      expect((await post({
        ...base, project_name: undefined, status: "running", source: "antigravity_watcher",
        expected_generation: waitingTask.generation,
      })).statusCode).toBe(409);
      expect((await post({
        ...base, project_name: undefined, status: "running", source: "antigravity_watcher",
        expected_generation: confirmedTask.generation,
      })).statusCode).toBe(200);
      const recoveredFromConfirmed = await current();
      expect(recoveredFromConfirmed).toMatchObject({ current_status: "running", source: "antigravity_watcher" });

      clock.mockReturnValue(start + 10_000);
      expect((await post({
        ...base, project_name: undefined, status: "idle", source: "antigravity_watcher",
        expected_generation: recoveredFromConfirmed.generation,
      })).statusCode).toBe(200);
      const idleTask = await current();
      expect((await post({
        ...base, project_name: undefined, status: "running", source: "antigravity_watcher",
        expected_generation: idleTask.generation,
      })).statusCode).toBe(200);
      expect(await current()).toMatchObject({ current_status: "running", source: "antigravity_watcher" });
    } finally { clock.mockRestore(); }
  });

  it("retires idle and confirmed Antigravity conversation rows after 2 hours while keeping completion suppression and reopening on new activity", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const start = Date.now();
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const projects = (leased = false) => instance.inject({ url: "/projects", headers: {
      ...headers, ...(leased ? { "X-Coding-Lights-Watcher-Lease": "antigravity-macos" } : {}),
    } });
    const timestamp = new Date(start).toISOString();
    await post({ ...base, status: "idle", source: "antigravity_hook_session_start", timestamp });
    const completed = { ...base, task_id: "second-antigravity-session", project_id: "second-antigravity-project" };
    await post({ ...completed, status: "waiting_confirm", source: "antigravity_hook_stop", timestamp });
    const pending = (await projects()).json().data.flatMap((project: { tasks: Array<{ task_id: string; generation: string }> }) => project.tasks)
      .find((task: { task_id: string }) => task.task_id === completed.task_id);
    expect((await post({ ...completed, client_surface: undefined, status: "confirmed", source: "ui_user_ack",
      expected_generation: pending.generation })).statusCode).toBe(200);
    const time = vi.spyOn(Date, "now");
    try {
      time.mockReturnValue(start + 119 * 60_000);
      expect((await projects(true)).json().data.flatMap((project: { tasks: Array<{ current_status: string }> }) =>
        project.tasks.map(task => task.current_status)).sort()).toEqual(["confirmed", "idle"]);
      time.mockReturnValue(start + 121 * 60_000);
      const afterDormancy = (await projects(true)).json();
      expect(afterDormancy.data).toEqual([]);
      expect(afterDormancy.acknowledged_completions).toMatchObject([{
        project_id: completed.project_id,
        task_id: completed.task_id,
        agent: "antigravity",
        completion_observed_at_ms: expect.any(Number),
      }]);
      const resumedAt = new Date(start + 121 * 60_000 + 1000).toISOString();
      expect((await post({ ...completed, status: "running", source: "antigravity_hook_pre_invocation",
        antigravity_user_initiated: true, timestamp: resumedAt })).statusCode).toBe(200);
      expect((await projects(true)).json().data[0].tasks[0].current_status).toBe("running");
    } finally { time.mockRestore(); }
  });

  it("orders Stop by timestamp and execution number, then accepts a minimal acknowledgement for the current generation", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const start = Date.now() - 1000;
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const hook = (source: string, status: string, step: number, num?: number) => ({
      ...base, status, source: `antigravity_hook_${source}`, timestamp: new Date(start + step).toISOString(),
      ...(num === undefined ? {} : { antigravity_execution_num: num }),
    });
    const task = async () => (await instance.inject({ url: "/projects", headers })).json().data[0].tasks[0];
    const resolution = (handle: string) => instance.inject({
      method: "POST", url: "/resolve-jump-target", headers, payload: {opaque_jump_handle: handle},
    });
    const acknowledge = (generation: string) => post(ackEvent({
      agent: base.agent,
      project_id: base.project_id,
      task_id: base.task_id,
      expected_generation: generation,
    }));
    expect((await post(hook("pre_invocation", "running", 1))).statusCode).toBe(200);
    expect((await post(hook("stop", "running", 2, 7))).statusCode).toBe(200);
    expect((await post(hook("post_invocation", "running", 5))).statusCode).toBe(200);
    expect((await post(hook("stop", "waiting_confirm", 4, 7))).statusCode).toBe(200);
    const first = await task();
    expect(first).toMatchObject({ current_status: "waiting_confirm", current_color: "yellow", last_message: "New reply" });
    expect((await resolution(first.opaque_jump_handle)).json()).toMatchObject({
      ok: true, data: { kind: "ax_focus", detail: base.task_id, projectName: base.project_name },
    });

    expect((await post(hook("pre_invocation", "running", 6))).statusCode).toBe(200);
    await post(hook("stop", "waiting_confirm", 5, 8));
    await post(hook("stop", "failed", 7, 7));
    expect(await task()).toMatchObject({ current_status: "running", current_color: "green" });
    expect((await acknowledge(first.generation)).statusCode).toBe(409);
    expect((await acknowledge((await task()).generation)).statusCode).toBe(409);
    expect((await resolution(first.opaque_jump_handle)).json().ok).toBe(false);
    await post(hook("stop", "idle", 8, 8));
    expect(await task()).toMatchObject({ current_status: "idle", current_color: "green" });

    await post(hook("pre_invocation", "running", 9));
    await post(hook("stop", "waiting_confirm", 10, 9));
    const second = await task();
    expect(second.generation).not.toBe(first.generation);
    expect((await acknowledge(second.generation)).statusCode).toBe(200);
    expect((await instance.inject({ url: "/projects", headers })).json().data[0].project_name).toBe(base.project_name);
    await post(hook("stop", "waiting_confirm", 11, 9));
    expect(await task()).toMatchObject({ current_status: "confirmed", current_color: "green", last_message: "Seen" });

    await post(hook("pre_invocation", "running", 12));
    await post({
      ...base, status: "waiting_confirm", source: "antigravity_desktop_unread",
      completion_id: "c".repeat(64), timestamp: new Date(Date.now() + 20_000).toISOString(),
    });
    expect((await post(hook("stop", "failed", 15, 10))).statusCode).toBe(200);
    expect(await task()).toMatchObject({ current_status: "failed", current_color: "red" });
  });

  it("ignores unfinished desktop Stops without an active turn", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const start = Date.now() - 1000;
    const post = (source: string, status: string, offset: number) => instance.inject({
      method: "POST", url: "/event", headers, payload: { ...base, source, status,
        timestamp: new Date(start + offset).toISOString() },
    });
    const projects = async () => (await instance.inject({ url: "/projects", headers })).json().data;
    expect((await post("antigravity_hook_stop", "running", 1)).json().data.state_changed).toBe(false);
    expect(await projects()).toEqual([]);
    await post("antigravity_hook_session_start", "idle", 2);
    const before = await projects();
    expect(before[0].tasks[0].current_status).toBe("idle");
    expect((await post("antigravity_hook_stop", "running", 3)).json().data.state_changed).toBe(false);
    expect((await projects())[0].tasks[0]).toEqual(before[0].tasks[0]);
  });

  it("keeps Antigravity autonomous intermediate stops green running and rejects autonomous_active on Antigravity Stop", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const start = Date.now() - 2000;
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const current = async () => (await instance.inject({ url: "/projects", headers })).json().data[0].tasks[0];

    expect((await post({
      ...base, status: "running", source: "antigravity_hook_stop",
      autonomous_active: true, timestamp: new Date(start).toISOString(),
    })).statusCode).toBe(400);
    expect((await post({
      ...base, status: "waiting_confirm", source: "antigravity_hook_stop",
      autonomous_active: true, timestamp: new Date(start).toISOString(),
    })).statusCode).toBe(400);

    expect((await post({
      ...base, status: "running", source: "antigravity_hook_pre_invocation",
      antigravity_user_initiated: true, timestamp: new Date(start + 1).toISOString(),
    })).statusCode).toBe(200);
    expect((await post({
      ...base, status: "running", source: "antigravity_hook_stop",
      antigravity_execution_num: 3, timestamp: new Date(start + 2).toISOString(),
    })).statusCode).toBe(200);
    expect(await current()).toMatchObject({ current_status: "running", current_color: "green" });

    expect((await post({
      ...base, status: "running", source: "antigravity_hook_pre_invocation",
      antigravity_user_initiated: false, timestamp: new Date(start + 3).toISOString(),
    })).statusCode).toBe(200);
    expect((await post({
      ...base, status: "running", source: "antigravity_hook_post_tool_use",
      timestamp: new Date(start + 4).toISOString(),
    })).statusCode).toBe(200);
    expect(await current()).toMatchObject({ current_status: "running", current_color: "green" });

    expect((await post({
      ...base, status: "waiting_confirm", source: "antigravity_hook_stop",
      antigravity_execution_num: 4, timestamp: new Date(start + 5).toISOString(),
    })).statusCode).toBe(200);
    expect(await current()).toMatchObject({ current_status: "waiting_confirm", current_color: "yellow", last_message: "New reply" });
  });

  it("admits only fixed sources, Stop fields and watcher identities", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const running = { ...base, status: "running", source: "antigravity_hook_pre_invocation", timestamp: new Date().toISOString() };
    for (const bad of [
      { ...running, source: "antigravity_hook_pre_tool_use" },
      { ...running, agent: "grok-build" },
      { ...running, platform: "windows" },
      { ...running, antigravity_execution_num: 1 },
      { ...running, source: "antigravity_hook_stop", antigravity_execution_num: 2147483648 },
      { ...running, source: "antigravity_hook_stop", antigravity_continuation_active: "false" },
      { ...running, transcriptPath: "synthetic-private-sentinel" },
    ]) {
      expect((await post(bad)).statusCode).toBe(400);
    }
    const watcher = antigravityEvent({
      project_id: "antigravity-app",
      project_name: "Antigravity",
      task_id: "antigravity-app-process-21-Thu Jul 30 12:34:56 2026",
      status: "idle",
      source: "antigravity_watcher",
    });
    expect((await post({ ...watcher, task_id: "arbitrary" })).statusCode).toBe(400);
    expect((await post(watcher)).statusCode).toBe(200);
    const leased = await instance.inject({ url: "/projects", headers: { ...headers, "X-Coding-Lights-Watcher-Lease": "antigravity-macos" } });
    expect(leased.json().watcher_leases).toContain("antigravity-macos");
    const presence = leased.json().data[0].tasks[0];
    expect(presence).toMatchObject({ current_status: "idle", current_color: "green", last_message: "Antigravity is open" });
    const gone = { ...watcher, status: "inactive", client_surface: undefined };
    expect((await post({ ...gone, expected_generation: "a".repeat(32) })).statusCode).toBe(409);
    expect((await post({ ...gone, expected_generation: presence.generation })).statusCode).toBe(200);
    expect((await instance.inject({ url: "/projects", headers })).json().data).toEqual([]);
  });

  it("resolves Antigravity unlinked jump targets from project_id and handles Codex projectless ownership migration and acknowledgements", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const getSnapshot = async () => (await instance.inject({ url: "/projects", headers })).json();

    const unlinkedTaskId = "00000013-0000-4000-8000-000000000013";
    expect((await post(antigravityEvent({
      project_id: "antigravity-unlinked",
      project_name: "未关联项目",
      task_id: unlinkedTaskId,
      source: "antigravity_hook_stop",
      status: "waiting_confirm",
      timestamp: new Date().toISOString(),
    }))).statusCode).toBe(200);
    const unlinkedTask = (await getSnapshot()).data.find((p: { project_id: string }) => p.project_id === "antigravity-unlinked").tasks[0];
    expect((await instance.inject({
      method: "POST",
      url: "/resolve-jump-target",
      headers,
      payload: { opaque_jump_handle: unlinkedTask.opaque_jump_handle },
    })).json()).toMatchObject({
      ok: true,
      data: { kind: "ax_focus", detail: unlinkedTaskId, unlinked: true },
    });

    const codexThreadId = "00000002-0000-7000-a000-000000000002";
    const completionA = "a".repeat(64);
    const completionB = "b".repeat(64);
    expect((await post(codexHookEvent({
      project_id: "linked-codex-project",
      project_name: "Linked Project",
      task_id: codexThreadId,
      cwd: "/synthetic/linked-codex-project",
      timestamp: new Date().toISOString().replace("Z", "000000Z"),
      message: "Codex 正在运行",
    }))).statusCode).toBe(200);
    const workingLinked = (await getSnapshot()).data.find((p: { project_id: string }) => p.project_id === "linked-codex-project").tasks[0];
    expect(workingLinked.cwd).toBe("/synthetic/linked-codex-project");
    expect((await post(codexEvent({
      project_id: "linked-codex-project",
      project_name: "Linked Project",
      task_id: codexThreadId,
      source: "codex_desktop_view_ack",
      status: "confirmed",
      expected_generation: workingLinked.generation,
    }))).statusCode).toBe(409);

    expect((await post(codexEvent({
      project_id: "codex-desktop-unlinked",
      project_name: "未关联项目",
      task_id: codexThreadId,
      cwd: "",
      source: "codex_desktop_unread",
      status: "waiting_confirm",
      message: "Codex 有未读结果",
      completion_id: completionA,
    }))).statusCode).toBe(200);
    expect((await getSnapshot()).data.find((p: { project_id: string }) => p.project_id === "linked-codex-project").tasks[0])
      .toMatchObject({ current_status: "running", generation: workingLinked.generation });
    const recoveredId = "00000003-0000-7000-a000-000000000003";
    expect((await post(codexEvent({
      project_id: "codex-desktop-unlinked",
      project_name: "未关联项目",
      task_id: recoveredId,
      source: "codex_desktop_unread",
      status: "waiting_confirm",
      completion_id: completionA,
    }))).statusCode).toBe(200);
    const migratedSnapshot = await getSnapshot();
    const unlinkedCodexProject = migratedSnapshot.data.find((p: { project_id: string }) => p.project_id === "codex-desktop-unlinked");
    expect(unlinkedCodexProject.tasks[0].cwd).toBeUndefined();
    expect(unlinkedCodexProject.tasks[0].completion_id).toBe(completionA);
    expect((await post(ackEvent({
      agent: "codex-desktop",
      project_id: "codex-desktop-unlinked",
      task_id: recoveredId,
      expected_generation: unlinkedCodexProject.tasks[0].generation,
    }))).statusCode).toBe(409);

    expect((await post(codexEvent({
      project_id: "codex-desktop-unlinked",
      project_name: "未关联项目",
      task_id: recoveredId,
      source: "codex_desktop_view_ack",
      status: "confirmed",
      completion_id: completionB,
      expected_generation: unlinkedCodexProject.tasks[0].generation,
    }))).statusCode).toBe(409);
    expect((await post(codexEvent({
      project_id: "codex-desktop-unlinked",
      project_name: "未关联项目",
      task_id: recoveredId,
      source: "codex_desktop_view_ack",
      status: "confirmed",
      completion_id: completionA,
      expected_generation: workingLinked.generation,
    }))).statusCode).toBe(409);
    expect((await post(codexEvent({
      project_id: "codex-desktop-unlinked",
      project_name: "未关联项目",
      task_id: recoveredId,
      source: "codex_desktop_view_ack",
      status: "confirmed",
      completion_id: completionA,
      expected_generation: unlinkedCodexProject.tasks[0].generation,
    }))).statusCode).toBe(200);
    const ackedSnapshot = await getSnapshot();
    expect(ackedSnapshot.data.find((p: { project_id: string }) => p.project_id === "codex-desktop-unlinked").tasks[0]).toMatchObject({current_status: "confirmed", completion_id: completionA});
    expect(ackedSnapshot.acknowledged_completions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        project_id: "codex-desktop-unlinked",
        task_id: recoveredId,
        agent: "codex-desktop",
        source: "codex_desktop_view_ack",
        completion_id: completionA,
      }),
    ]));
  });

  it("validates antigravity_project_id strictly at ingress and metadata boundaries without leaking to public snapshots", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const post = (payload: object) => instance.inject({ method: "POST", url: "/event", headers, payload });
    const sidebarUuid = "38e2f1c0-aef6-4700-8768-33073bc0854f";
    const now = new Date().toISOString();

    // Hooks and non-Antigravity sources must reject antigravity_project_id.
    expect((await post({
      ...base, status: "running", source: "antigravity_hook_pre_invocation",
      timestamp: now, antigravity_project_id: sidebarUuid,
    })).statusCode).toBe(400);
    expect((await post({
      ...base, project_id: "antigravity-app", task_id: "antigravity-app-process-50-Thu Jul 30 12:34:56 2026",
      status: "idle", source: "antigravity_watcher", antigravity_project_id: sidebarUuid,
    })).statusCode).toBe(400);

    // Admit a normal desktop conversation via hook.
    expect((await post({
      ...base, cwd: "/synthetic/workspace", status: "running",
      source: "antigravity_hook_pre_invocation", antigravity_user_initiated: true, timestamp: now,
    })).statusCode).toBe(200);
    const snap = (await instance.inject({ url: "/projects", headers })).json();
    const task = snap.data[0].tasks[0];

    // Metadata rejects empty payload, malformed UUID, and foreign metadata sources carrying antigravity_project_id.
    const metaBase = {
      ...base, source: "antigravity_metadata", status: "metadata", expected_generation: task.generation,
    };
    expect((await post(metaBase)).statusCode).toBe(400);
    expect((await post({ ...metaBase, antigravity_project_id: "not-a-uuid" })).statusCode).toBe(400);
    expect((await post({ ...metaBase, antigravity_project_id: "38E2F1C0-AEF6-4700-8768-33073BC0854F" })).statusCode).toBe(400);
    expect((await post({
      ...metaBase, agent: "codex-desktop", task_id: sidebarUuid,
      source: "codex_desktop_metadata", antigravity_project_id: sidebarUuid,
    })).statusCode).toBe(400);

    // Valid metadata updates sidebarProjectId alone without touching generation or leaking to desktop snapshot.
    expect((await post({ ...metaBase, antigravity_project_id: sidebarUuid })).statusCode).toBe(200);
    const desktopSnap = (await instance.inject({
      url: "/projects", headers: { ...headers, origin: "tauri://localhost" },
    })).json();
    expect(decodeDesktopProjectsResponse(desktopSnap)).not.toBeNull();
    expect("antigravity_project_id" in desktopSnap.data[0].tasks[0]).toBe(false);
    expect(desktopSnap.data[0].tasks[0].generation).toBe(task.generation);

    // Watcher reconcile snapshot exposes antigravity_project_id and jump target forwards sidebarProjectId.
    const watcherSnap = (await instance.inject({ url: "/projects", headers })).json();
    expect(watcherSnap.data[0].tasks[0].antigravity_project_id).toBe(sidebarUuid);
    const jump = (await instance.inject({
      method: "POST", url: "/resolve-jump-target", headers,
      payload: { opaque_jump_handle: desktopSnap.data[0].tasks[0].opaque_jump_handle },
    })).json();
    expect(jump).toMatchObject({ ok: true, data: { kind: "ax_focus", sidebarProjectId: sidebarUuid } });

    // Moving the conversation to another project clears stale inherited sidebarProjectId.
    expect((await post({
      ...base, project_id: "migrated-antigravity-project", project_name: "Migrated",
      cwd: "/synthetic/migrated", status: "running", source: "antigravity_hook_pre_invocation",
      antigravity_user_initiated: true, timestamp: new Date(Date.now() + 10).toISOString(),
    })).statusCode).toBe(200);
    const migratedSnap = (await instance.inject({
      url: "/projects", headers: { ...headers, origin: "tauri://localhost" },
    })).json();
    const migratedTask = migratedSnap.data.find((p: { project_id: string }) => p.project_id === "migrated-antigravity-project").tasks[0];
    const migratedJump = (await instance.inject({
      method: "POST", url: "/resolve-jump-target", headers,
      payload: { opaque_jump_handle: migratedTask.opaque_jump_handle },
    })).json();
    expect(migratedJump.ok).toBe(true);
    expect(migratedJump.data.sidebarProjectId).toBeUndefined();

    // Re-attach and clear with null to verify explicit metadata revocation.
    expect((await post({
      ...metaBase, project_id: "migrated-antigravity-project",
      expected_generation: migratedTask.generation, antigravity_project_id: sidebarUuid,
    })).statusCode).toBe(200);
    expect((await post({
      ...metaBase, project_id: "migrated-antigravity-project",
      expected_generation: migratedTask.generation, antigravity_project_id: null,
    })).statusCode).toBe(200);
    const clearedJump = (await instance.inject({
      method: "POST", url: "/resolve-jump-target", headers,
      payload: { opaque_jump_handle: migratedTask.opaque_jump_handle },
    })).json();
    expect(clearedJump.ok).toBe(true);
    expect(clearedJump.data.sidebarProjectId).toBeUndefined();
  });
});
