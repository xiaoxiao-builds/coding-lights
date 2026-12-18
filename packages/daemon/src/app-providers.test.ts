import { describe, expect, it, onTestFinished, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { decodeDesktopProjectsResponse, decodeDaemonWebSocketMessage } from "@coding-lights/shared";
import {
  useDaemonAppTestHarness,
  ACCESS_TOKEN,
  AUTHORIZATION,
  PRODUCTION_ORIGINS,
} from "./__tests__/app-fixture.js";
import {
  codexEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

const {
  createApp, makeTempDir, getProjects, observeBroadcasts,
} = useDaemonAppTestHarness();

describe("models on delegated conversations", () => {
  it.each([["codex-desktop", "antigravity"], ["antigravity", "codex-desktop"]])(
    "displays only the models currently working for %s via %s", async (parent, agent) => {
      const app = await createApp();
      await app.ready();
      const headers = {authorization: AUTHORIZATION};
      const project_id = "fixture-project";
      const task_id = "00000006-0000-4000-8000-000000000006";
      const clock = Date.now() - 1000;
      const time = (offset: number) => new Date(clock + offset).toISOString().replace("Z", "000001Z");
      const send = (url: string, payload: object) => app.inject({method: "POST", url, headers, payload});
      const frames: string[] = [];
      const socket = await app.injectWS("/stream", {headers: {host: "localhost", origin: PRODUCTION_ORIGINS[0],
        "sec-websocket-protocol": `coding-lights, coding-lights.auth.${ACCESS_TOKEN}`}},
      {onInit: ws => ws.on("message", data => frames.push(data.toString()))});
      vi.useFakeTimers({toFake: ["setInterval", "clearInterval"]});
      onTestFinished(() => {
        vi.useRealTimers();
        socket.terminate();
      });
      const tasks = async () => {
        const snapshot = (await app.inject({url: "/projects?limit=10", headers})).json();
        expect(decodeDesktopProjectsResponse(snapshot)).not.toBeNull();
        await new Promise<void>(resolve => setImmediate(resolve));
        const last = frames.map(decodeDaemonWebSocketMessage).filter(m => m?.type === "projects_snapshot").at(-1);
        expect(last?.projects).toEqual(snapshot.data);
        expect(last).toMatchObject({revision: snapshot.revision, daemon_epoch: snapshot.daemon_epoch, global_color: snapshot.global_color});
        return snapshot.data.flatMap((p: {tasks: unknown[]}) => p.tasks);
      };
      const started = {project_id, task_id, agent: parent, platform: "macos", client_surface: "desktop",
        status: "running", timestamp: time(1), ...(parent === "codex-desktop"
          ? {source: "codex_hook_user_prompt_submit", codex_turn_id: "a".repeat(64)}
          : {source: "antigravity_hook_pre_invocation"})};
      expect((await send("/event", started)).statusCode).toBe(200);
      const first = (await tasks())[0];
      const worker = {project_id, agent, orchestrator_agent: parent, worker: process.pid + ":" + clock,
        model: "provider/new-model.v9", finished: false, timestamp: time(2)};
      const delegate = (payload: object) => send("/delegation", payload);
      expect((await app.inject({method: "POST", url: "/delegation", payload: worker})).statusCode).toBe(401);
      for (const extra of [{model: "../data"}, {model: "two\nlines"}, {model: "m".repeat(129)}, {extra: "bad"}]) {
        expect((await delegate({...worker, ...extra})).statusCode).toBe(400);
      }
      expect((await delegate(worker)).statusCode).toBe(200);
      expect(await tasks()).toMatchObject([{generation: first.generation, current_status: "running", current_color: "green",
        delegated_models: [{agent, model: worker.model}]}]);
      const second = {...worker, worker: process.ppid + ":" + clock, model: "next-mini", timestamp: time(3)};
      await delegate(second);
      expect((await tasks())[0].delegated_models).toEqual([{agent, model: worker.model}, {agent, model: second.model}]);
      await delegate({...worker, model: "updated-variant", timestamp: time(4)});
      await delegate(worker);
      expect((await tasks())[0].delegated_models).toEqual([{agent, model: "updated-variant"}, {agent, model: second.model}]);
      await delegate({...second, finished: true, model: undefined, timestamp: time(5)});
      await delegate(second);
      expect((await tasks())[0].delegated_models).toEqual([{agent, model: "updated-variant"}]);
      await delegate({...worker, finished: true, model: undefined, timestamp: time(6)});
      expect(await tasks()).toEqual([first]);
      // A failed probe is inconclusive. Only a missing worker should clear its model.
      await delegate({...second, timestamp: time(7)});
      const active = await tasks();
      expect(active[0].delegated_models).toEqual([{agent, model: second.model}]);
      let code = "EPERM";
      const probe = vi.spyOn(process, "kill").mockImplementation(pid => {
        if (pid === process.ppid) throw Object.assign(new Error("fixture"), {code});
        return true;
      });
      try {
        await vi.advanceTimersByTimeAsync(1000);
        expect(probe).toHaveBeenCalledWith(process.ppid, 0);
        expect(await tasks()).toEqual(active);
        code = "ESRCH";
        await vi.advanceTimersByTimeAsync(1000);
        expect(await tasks()).toEqual([first]);
        expect(frames.map(decodeDaemonWebSocketMessage).some(m => m?.type === "project_status_updated")).toBe(false);
      } finally {
        probe.mockRestore();
      }
      expect((await send("/event", {...started, task_id: "00000008-0000-4000-8000-000000000008"})).statusCode).toBe(200);
      const third = {...worker, worker: process.pid + ":" + (clock + 1), timestamp: time(7)};
      await delegate(third);
      expect((await tasks()).every((t: typeof first) => !t.delegated_models)).toBe(true);
      await delegate({...third, parent_task_id: task_id, project_id: undefined, timestamp: time(8)});
      expect((await tasks()).filter((t: typeof first) => t.delegated_models)).toMatchObject([{task_id}]);
      await send("/event", {...started, status: "waiting_confirm", timestamp: time(9),
        source: parent === "codex-desktop" ? "codex_hook_stop" : "antigravity_hook_stop"});
      expect((await tasks()).every((t: typeof first) => !t.delegated_models)).toBe(true);
    });
});

describe("Codex desktop replies", () => {
  it.each(["running", "waiting_input"])("only notifies for a settled reply while a sibling is %s", async siblingStatus => {
    const instance = await createApp();
    await instance.ready();
    const probe = observeBroadcasts();
    const headers = {authorization: AUTHORIZATION};
    const base = {project_id: "codex", agent: "codex-desktop", task_id: "00000006-0000-4000-8000-000000000006",
      platform: "macos", client_surface: "desktop", codex_turn_id: "a".repeat(64)};
    let tick = 0;
    const prefix = new Date(Date.now() - 1000).toISOString().slice(0, -1);
    const sibling = {...base, task_id: "00000008-0000-4000-8000-000000000008", codex_turn_id: "b".repeat(64)};
    const send = async (name: string, status: string, thread = base) => {
      const result = await instance.inject({method: "POST", url: "/event", headers,
        payload: {...thread, source: "codex_hook_" + name, status, timestamp: prefix + "00000" + ++tick + "Z"}});
      expect(result.statusCode).toBe(200);
    };
    const read = async (url: string) => (await instance.inject({method: "GET", url, headers})).json();
    const notices = () => probe.sent.filter(data => JSON.parse(data).type === "project_status_updated");
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    try {
      await send("user_prompt_submit", "running");
      await send("stop", "waiting_confirm");
      expect(await read("/projects?limit=10")).toMatchObject({global_color: "green", data: [
        {current_color: "green", tasks: [{current_status: "running", current_color: "green"}]},
      ]});
      expect((await read("/activity-summary")).hasPendingAttention).toBe(false);
      await send("pre_model_request", "running");
      await vi.advanceTimersByTimeAsync(1000);
      expect((await read("/projects?limit=10")).global_color).toBe("green");
      expect(notices()).toHaveLength(0);
      await send("stop", "waiting_confirm");
      await send("post_tool_use", "running");
      await send("user_prompt_submit", "running", sibling);
      if (siblingStatus === "waiting_input") await send("pre_tool_use", siblingStatus, sibling);
      await vi.advanceTimersByTimeAsync(1000);
      const siblingColor = siblingStatus === "running" ? "green" : "yellow";
      const otherTask = expect.objectContaining({task_id: sibling.task_id, current_status: siblingStatus, current_color: siblingColor});
      expect(await read("/projects?limit=10")).toMatchObject({global_color: "yellow", data: [
        {current_color: "yellow", tasks: expect.arrayContaining([otherTask,
          expect.objectContaining({task_id: base.task_id, current_status: "waiting_confirm", current_color: "yellow"}),
        ])},
      ]});
      expect((await read("/activity-summary")).hasPendingAttention).toBe(true);
      expect(notices()).toHaveLength(1);
      await send("pre_model_request", "running");
      expect(await read("/projects?limit=10")).toMatchObject({global_color: siblingColor, data: [
        {tasks: expect.arrayContaining([otherTask,
          expect.objectContaining({task_id: base.task_id, current_status: "running", current_color: "green"}),
        ])},
      ]});
      expect(notices()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      probe.close();
    }
  });
});

describe("Codex jump privacy", () => {
  it("rejects non-UUID Codex thread IDs and resolves an exact UUID without probing session databases", async () => {
    const instance = await createApp();
    const codexHome = makeTempDir("coding-lights-jump-codex-home-");
    const databasePath = path.join(codexHome, "state_5.sqlite");
    fs.writeFileSync(databasePath, "synthetic fixture");
    const readDirectory = vi.spyOn(fs, "opendirSync");
    const inspectFile = vi.spyOn(fs, "lstatSync");
    vi.stubEnv("CODING_LIGHT_PS_BIN", "/usr/bin/true");
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_STATE_DB_PATH", undefined);
    const headers = { authorization: AUTHORIZATION };
    const threadId = "00000001-0000-7000-9000-000000000001";
    const cwd = "/tmp/same-codex-project";
    const event = codexEvent({
      project_id: "codex-jump-fixture",
      project_name: "Fixture",
      task_id: threadId,
      cwd,
      source: "codex_desktop_unread",
      status: "waiting_confirm",
    });
    const jump = (handle: string) => instance.inject({
      method: "POST", url: "/resolve-jump-target", headers, payload: {opaque_jump_handle: handle},
    });

    try {
      expect((await instance.inject({ method: "POST", url: "/event", headers, payload: event })).statusCode).toBe(200);
      const before = structuredClone(getProjects().data);
      // Both rejected task IDs are non-UUIDs; this test covers ID parsing and database access.
      expect((await jump("unbound-task")).json().ok).toBe(false);
      vi.stubEnv("CODEX_STATE_DB_PATH", databasePath);
      expect((await jump("b".repeat(64))).json().ok).toBe(false);
      const page = await instance.inject({url: "/projects?limit=10", headers});
      const desktop = decodeDesktopProjectsResponse(page.json());
      expect((await jump(desktop!.data[0].tasks[0].opaque_jump_handle)).json()).toMatchObject({
        ok: true, data: { kind: "deep_link_uri", uri: `codex://threads/${threadId}` },
      });
      expect(readDirectory).not.toHaveBeenCalledWith(codexHome);
      expect(inspectFile.mock.calls.some(([candidate]) => candidate === databasePath)).toBe(false);
      expect(getProjects().data).toEqual(before);
    } finally {
      readDirectory.mockRestore();
      inspectFile.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("Grok Build archive and jump generation", () => {
  it("retires archived Grok Build activity via grok_build_macos_watcher CAS and enforces generation on Grok Build desktop jump resolution", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };
    const id = "00000017-0000-4000-a000-000000000017";
    const taskId = `grok-build-hook-${id}`;
    const post = (payload: object) => instance.inject({
      method: "POST",
      url: "/event",
      headers,
      payload,
    });
    expect((await post(grokBuildEvent({ project_id: "grok-build-unlinked", project_name: "未关联项目", task_id: taskId }))).statusCode).toBe(200);
    const before = (await instance.inject({
      method: "GET",
      url: "/projects",
      headers,
    })).json();
    const task = before.data.find((p: { project_id: string }) => p.project_id === "grok-build-unlinked")?.tasks?.[0];
    expect(task?.task_id).toBe(taskId);

    // Client-forged conversationTitle must be rejected with 400.
    expect((await instance.inject({
      method: "POST",
      url: "/resolve-jump-target",
      headers,
      payload: { agent: "grok-build", projectName: "未关联项目", taskId, conversationTitle: "Forged" },
    })).statusCode).toBe(400);

    // Stale expectedGeneration on Grok Build desktop jump must fail closed.
    const staleJump = (await instance.inject({
      method: "POST",
      url: "/resolve-jump-target",
      headers,
      payload: { agent: "grok-build", projectId: "grok-build-unlinked", projectName: "未关联项目", taskId, expectedGeneration: "0".repeat(32) },
    })).json();
    expect(staleJump.ok).toBe(false);

    // Stale generation cannot retire the task; current generation via grok_build_macos_watcher retires it cleanly.
    expect((await post(grokBuildEvent({
      project_id: "grok-build-unlinked",
      task_id: taskId,
      source: "grok_build_macos_watcher",
      status: "inactive",
      expected_generation: "0".repeat(32),
    }))).statusCode).toBe(409);
    expect((await post(grokBuildEvent({
      project_id: "grok-build-unlinked",
      task_id: taskId,
      source: "grok_build_macos_watcher",
      status: "inactive",
      expected_generation: task.generation,
    }))).statusCode).toBe(200);
    const after = (await instance.inject({
      method: "GET",
      url: "/projects",
      headers,
    })).json();
    expect(after.data.find((p: { project_id: string }) => p.project_id === "grok-build-unlinked")).toBeUndefined();
  });
});
