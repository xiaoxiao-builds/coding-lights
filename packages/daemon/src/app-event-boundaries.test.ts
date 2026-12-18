import { describe, expect, it } from "vitest";
import {
  useDaemonAppTestHarness,
  AUTHORIZATION,
} from "./__tests__/app-fixture.js";
import {
  claudeEvent,
  codexEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

const {
  createApp, postEvent, makeTempDir, stateStoreMetricsForTests, getProjects, processEvent,
  observeBroadcasts,
} = useDaemonAppTestHarness();

describe("event capacity, retirement, and metadata boundaries", () => {
  it("returns 409 instead of evicting an existing adapter at current-task capacity", async () => {
    const existingProjectId = "route-capacity-existing";
    for (let index = 0; index < 256; index += 1) {
      expect(processEvent(grokBuildEvent({
        project_id: existingProjectId,
        project_name: "Route Capacity Existing",
        task_id: `route-capacity-existing-${index}`,
        source: "grok_build_macos_watcher",
      })).ok).toBe(true);
    }

    const instance = await createApp();
    const competing = {
      project_id: "route-capacity-competing",
      project_name: "Route Capacity Competing",
      task_id: "route-capacity-competing-task",
      agent: "codex-desktop",
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: "a".repeat(64),
      platform: "macos",
    } as const;
    const posted = await postEvent(instance, competing);

    expect(posted.statusCode).toBe(409);
    expect(posted.json()).toEqual({
      ok: false,
      error: "Current task capacity reached",
      code: "task_capacity_reached",
    });
    expect(stateStoreMetricsForTests()).toMatchObject({ projects: 1, tasks: 256 });

    const snapshot = await instance.inject({
      method: "GET",
      url: "/projects?cursor=0&limit=64",
      headers: { authorization: AUTHORIZATION },
    });
    const projects = snapshot.json().data as Array<{
      project_id: string;
      tasks: Array<{ task_id: string; generation: string }>;
    }>;
    expect(projects).toHaveLength(1);
    expect(projects[0]?.project_id).toBe(existingProjectId);
    expect(projects[0]?.tasks).toHaveLength(256);
    expect(projects[0]?.tasks.some(
      (task) => task.task_id === "route-capacity-existing-0",
    )).toBe(true);

    const read = async (url: string) => (await instance.inject({
      method: "GET", url, headers: { authorization: AUTHORIZATION },
    })).json();
    expect(snapshot.json()).toMatchObject({global_color: "red", monitoring_incomplete: true});
    expect((await read("/health")).status).toBe("degraded");
    expect(await read("/activity-summary")).toMatchObject({hasPendingAttention: true, allGreenRunning: false});
    const old = projects[0]!.tasks[0]!;
    expect(processEvent(grokBuildEvent({
      project_id: existingProjectId,
      task_id: old.task_id,
      source: "grok_build_macos_watcher",
      status: "inactive",
      expected_generation: old.generation,
    })).ok).toBe(true);
    expect((await read("/health")).status).toBe("degraded");
    expect((await postEvent(instance, competing)).statusCode).toBe(200);
    expect((await read("/health")).status).toBe("running");
    const recovered = await read("/projects?cursor=0&limit=64");
    expect(recovered.monitoring_incomplete).toBeUndefined();
    expect(recovered.global_color).toBe("yellow");
    expect(recovered.revision).toBeGreaterThan(snapshot.json().revision);
  });

  it("returns 409 without retiring a pending task at acknowledgement capacity", async () => {
    for (let index = 0; index < 256; index += 1) {
      const event = claudeEvent({
        project_id: `route-ack-capacity-${index}`,
        project_name: `Route Ack Capacity ${index}`,
        task_id: `route-ack-capacity-task-${index}`,
        status: "waiting_confirm" as const,
        source: "claude_code_stop_hook",
        completion_id: index.toString(16).padStart(64, "0"),
      });
      expect(processEvent(event).ok).toBe(true);
      const generation = getProjects().data
        ?.find((project) => project.project_id === event.project_id)
        ?.tasks.find((task) => task.task_id === event.task_id)
        ?.generation;
      expect(generation).toMatch(/^[0-9a-f]{32}$/u);
      expect(processEvent({
        ...event,
        status: "confirmed",
        source: "ui_user_ack",
        expected_generation: generation,
      }).ok).toBe(true);
    }
    const pending = codexEvent({
      project_id: "route-ack-capacity-pending",
      project_name: "Route Ack Capacity Pending",
      task_id: "route-ack-capacity-pending-task",
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: "f".repeat(64),
    });
    expect(processEvent(pending).ok).toBe(true);
    const pendingGeneration = getProjects().data
      ?.find((project) => project.project_id === pending.project_id)
      ?.tasks.find((task) => task.task_id === pending.task_id)
      ?.generation;
    expect(pendingGeneration).toMatch(/^[0-9a-f]{32}$/u);

    const instance = await createApp();
    const posted = await postEvent(instance, {
      ...pending,
      status: "confirmed",
      source: "ui_user_ack",
      expected_generation: pendingGeneration,
    });

    expect(posted.statusCode).toBe(409);
    expect(posted.json()).toEqual({
      ok: false,
      error: "Current acknowledgement capacity reached",
      code: "acknowledgement_capacity_reached",
    });
    const snapshot = await instance.inject({
      method: "GET",
      url: "/projects",
      headers: { authorization: AUTHORIZATION },
    });
    expect(snapshot.json().data).toEqual([
      expect.objectContaining({
        project_id: pending.project_id,
        tasks: [expect.objectContaining({
          task_id: pending.task_id,
          current_status: "waiting_confirm",
        })],
      }),
    ]);
    expect(snapshot.json().acknowledged_completions).toHaveLength(256);
  });

  it("returns 409 for stale or unguarded watcher retirement without clearing newer state", async () => {
    const instance = await createApp();
    const common = {
      project_id: "route-generation-race",
      project_name: "Route Generation Race",
      task_id: "route-generation-task",
      agent: "codex-desktop",
      cwd: makeTempDir("route-generation-race-"),
      platform: "macos",
    };
    const post = (payload: Record<string, unknown>) => postEvent(instance, payload);
    const snapshot = async () => (await instance.inject({
      method: "GET",
      url: "/projects",
      headers: { authorization: AUTHORIZATION },
    })).json() as {
      data: Array<{ tasks: Array<{ generation: string; current_status: string }> }>;
      acknowledged_completions: Array<{ generation: string }>;
    };

    expect((await post({
      ...common,
      status: "running",
      source: "codex-desktop-adapter",
    })).statusCode).toBe(200);
    const oldGeneration = (await snapshot()).data[0]?.tasks[0]?.generation;
    expect(oldGeneration).toMatch(/^[0-9a-f]{32}$/u);

    expect((await post({
      ...common,
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: "8".repeat(64),
    })).statusCode).toBe(200);
    const nextGeneration = (await snapshot()).data[0]?.tasks[0]?.generation;
    expect(nextGeneration).toMatch(/^[0-9a-f]{32}$/u);
    expect(nextGeneration).not.toBe(oldGeneration);

    const stale = await post({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
      expected_generation: oldGeneration,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect((await snapshot()).data[0]?.tasks[0]).toMatchObject({
      current_status: "waiting_confirm",
      generation: nextGeneration,
    });

    const missing = await post({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
    });
    expect(missing.statusCode).toBe(409);

    const malformed = await post({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
      expected_generation: "A".repeat(32),
    });
    expect(malformed.statusCode).toBe(400);

    const missingAcknowledgementGeneration = await post({
      ...common,
      status: "confirmed",
      source: "ui_user_ack",
      completion_id: "8".repeat(64),
    });
    expect(missingAcknowledgementGeneration.statusCode).toBe(409);
    expect(missingAcknowledgementGeneration.json()).toEqual({
      ok: false,
      error: "Stale acknowledgement",
      code: "stale_acknowledgement",
    });
    expect((await snapshot()).data[0]?.tasks[0]?.generation).toBe(nextGeneration);

    const staleAcknowledgement = await post({
      ...common,
      status: "confirmed",
      source: "ui_user_ack",
      completion_id: "8".repeat(64),
      expected_generation: oldGeneration,
    });
    expect(staleAcknowledgement.statusCode).toBe(409);
    expect(staleAcknowledgement.json()).toEqual({
      ok: false,
      error: "Stale acknowledgement",
      code: "stale_acknowledgement",
    });
    expect((await snapshot()).data[0]?.tasks[0]?.generation).toBe(nextGeneration);

    expect((await post({
      ...common,
      status: "confirmed",
      source: "ui_user_ack",
      completion_id: "8".repeat(64),
      expected_generation: nextGeneration,
    })).statusCode).toBe(200);
    const acknowledged = await snapshot();
    expect(acknowledged.data).toEqual([]);
    expect(acknowledged.acknowledged_completions[0]?.generation).toMatch(
      /^[0-9a-f]{32}$/u,
    );

    const staleAfterAck = await post({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
      expected_generation: nextGeneration,
    });
    expect(staleAfterAck.statusCode).toBe(409);
    const afterStaleAck = await snapshot();
    expect(afterStaleAck.acknowledged_completions[0]?.generation).toBe(
      acknowledged.acknowledged_completions[0]?.generation,
    );

    const clearAck = await post({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
      expected_generation: acknowledged.acknowledged_completions[0]?.generation,
    });
    expect(clearAck.statusCode).toBe(200);
    expect(clearAck.json().data.state_changed).toBe(true);
    expect((await snapshot()).acknowledged_completions).toEqual([]);
  });

  it("rejects a non-confirming user acknowledgement before it can create state", async () => {
    const instance = await createApp();
    const projectId = `invalid-user-ack-${Date.now()}`;
    const posted = await postEvent(instance, claudeEvent({
      project_id: projectId,
      project_name: "Invalid User Acknowledgement",
      task_id: "invalid-user-ack-task",
      source: "ui_user_ack",
    }));

    expect(posted.statusCode).toBe(400);
    expect(posted.json()).toEqual({
      ok: false,
      error: "Invalid user acknowledgement status",
    });
    const project = await instance.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: AUTHORIZATION },
    });
    expect(project.json().data).toBeUndefined();
  });

  it("rejects the legacy generic acknowledgement and mismatched authoritative sources", async () => {
    const instance = await createApp();
    const common = {
      project_id: "invalid-ack-source-project",
      project_name: "Invalid Ack Source Project",
      task_id: "invalid-ack-source-task",
      status: "confirmed",
      platform: "macos",
    };
    const invalid = [
      [{agent: "grok-build", source: "user_ack"}, "Unsupported event source"],
      [{agent: "claude-code", source: "codex_desktop_view_ack"}, "Invalid acknowledgement source agent"],
      [{agent: "codex-desktop", source: "codex-desktop-adapter"}, "Invalid acknowledgement source"],
      [{agent: "grok-build", status: "inactive", source: "claude_code_session_end_hook"}, "Invalid event source context"],
      [{agent: "grok-build", status: "inactive", source: "grok_build_macos_watcher", platform: "windows",
        expected_generation: "a".repeat(32)}, "Invalid event source context"],
      [{agent: "grok-build", status: "running", source: "grok_build_hook_future"}, "Unsupported event source"],
      [{agent: "codex-desktop", status: "running", source: "claude_code_post_tool_use_hook"}, "Invalid event source context"],
    ] as const;
    const before = stateStoreMetricsForTests();
    const probe = observeBroadcasts();
    try {
      for (const [event, error] of invalid) {
        const result = await postEvent(instance, {...common, ...event});
        expect(result.statusCode, event.source).toBe(400);
        expect(result.json(), event.source).toEqual({ok: false, error});
        expect(stateStoreMetricsForTests(), event.source).toEqual(before);
      }
      expect(probe.sent).toEqual([]);
    } finally {
      probe.close();
    }
  });

  it("accepts exact current Codex and Grok Build display metadata only from their own sources", async () => {
    const app = await createApp();
    const id = "00000006-0000-4000-8000-000000000006";
    const post = (payload: Record<string, unknown>) => postEvent(app, payload);
    for (const agent of ["codex-desktop", "grok-build"]) {
      const common = {project_id: `metadata-${agent}`, task_id: agent === "grok-build" ? `grok-build-hook-${id}` : id,
        agent, platform: "macos", cwd: `/tmp/metadata-${agent}`};
      expect((await post({...common, status: "running", ...(agent === "grok-build" ? {source: "grok_build_hook_user_prompt_submit"} : {
        source: "codex_hook_user_prompt_submit", client_surface: "desktop", timestamp: new Date().toISOString().replace("Z", "000000Z"),
      })})).statusCode).toBe(200);
      const read = async () => (await app.inject({method: "GET", url: `/projects/${common.project_id}`,
        headers: {authorization: AUTHORIZATION}})).json().data.tasks[0];
      const before = await read();
      const event = {project_id: common.project_id, task_id: common.task_id, agent, platform: "macos", client_surface: "desktop",
        source: agent === "grok-build" ? "grok_build_metadata" : "codex_desktop_metadata", status: "metadata",
        expected_generation: before.generation, conversation: {id, title: "Current conversation"}};
      expect((await post(event)).statusCode).toBe(200);
      expect(await read()).toEqual({...before, conversation: event.conversation});
      for (const invalid of [
        {...event, source: agent === "grok-build" ? "codex_desktop_metadata" : "grok_build_metadata"},
        {...event, conversation: {...event.conversation, id: "00000009-0000-4000-8000-000000000009"}},
        {...event, conversation: undefined, claude_conversation: event.conversation},
        {...event, claude_desktop_session_id: `local_${id}`},
      ]) expect((await post(invalid)).statusCode).toBe(400);
      expect((await post({...event, expected_generation: "f".repeat(32)})).statusCode).toBe(409);
      expect(await read()).toEqual({...before, conversation: event.conversation});
      expect((await post({...event, conversation: null})).statusCode).toBe(200);
      expect(await read()).toEqual(before);
    }
  });

  it("accepts generation-bound Claude presentation without changing status and rejects field injection", async () => {
    const instance = await createApp();
    const common = {project_id: "claude-metadata-route", task_id: "claude-metadata-task", agent: "claude-code",
      platform: "macos", client_surface: "desktop", claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006"};
    const post = (payload: Record<string, unknown>) => postEvent(instance, payload);
    const read = async () => (await instance.inject({method: "GET", url: "/projects/claude-metadata-route",
      headers: {authorization: AUTHORIZATION}})).json().data.tasks[0];
    expect((await post({...common, status: "waiting_input", source: "claude_code_attention_hook"})).statusCode).toBe(200);
    const before = await read();
    const event = {...common, source: "claude_desktop_metadata", status: "metadata", expected_generation: before.generation,
      conversation: {id: common.claude_desktop_session_id, title: "Branch", parent_title: "Main", parent_id: "local_00000009-0000-4000-8000-000000000009", relation: "side_session"}};
    expect((await post(event)).statusCode).toBe(200);
    expect(await read()).toEqual({...before, conversation: event.conversation});
    expect((await post({...event, expected_generation: "f".repeat(32)})).statusCode).toBe(409);
    for (const payload of [
      {...event, source: "claude_code_stop_hook"}, {...event, status: "running"},
      {...event, conversation: {...event.conversation, transcript: "PRIVATE_SENTINEL"}},
      {...event, conversation: {id: common.claude_desktop_session_id, title: "x".repeat(129)}},
      {...event, conversation: {...event.conversation, relation: ["fork"]}},
      {...event, conversation: {...event.conversation, relation: {type: "fork"}}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_id: common.claude_desktop_session_id, relation: "fork"}},
      {...event, message: "PRIVATE_SENTINEL"}, {...event, cwd: "/fixture"},
      {...event, terminal_tty: "ttys001"}, {...event, agent: "grok-build"},
    ]) {
      expect((await post(payload)).statusCode).toBe(400);
      expect(await read()).toEqual({...before, conversation: event.conversation});
    }
    expect((await post({...event, conversation: null})).statusCode).toBe(200);
    expect(await read()).toEqual(before);
  });

  it("accepts a typed Claude StopFailure limit only from its exact Hook", async () => {
    const instance = await createApp();
    const payload = claudeEvent({
      project_id: "claude-typed-limit",
      project_name: "Claude Typed Limit",
      task_id: "claude-typed-limit-task",
      status: "rate_limit_blocked",
      source: "claude_code_stop_failure_hook",
    });
    const post = (value: object) => postEvent(instance, value);
    expect((await post(payload)).statusCode).toBe(200);
    const project = await instance.inject({
      method: "GET", url: "/projects/claude-typed-limit",
      headers: { authorization: AUTHORIZATION },
    });
    expect(project.json().data.current_status).toBe("rate_limit_blocked");
    expect(project.json().data.current_color).toBe("red");
    expect(project.json().data.quota_status).toBeUndefined();
    for (const source of ["claude_code_post_tool_use_failure_hook", "codex-desktop-adapter"]) {
      expect((await post({ ...payload, source })).statusCode).toBe(400);
    }
  });

  it("returns 409 for a SessionEnd outside the exact project or platform owner", async () => {
    const instance = await createApp();
    const common = {
      project_id: "route-session-end-owner",
      project_name: "Route Session End Owner",
      task_id: "route-session-end-owner-task",
      agent: "claude-code",
      platform: "macos",
    };
    const post = (payload: Record<string, unknown>) => postEvent(instance, payload);

    expect((await post({
      ...common,
      status: "running",
      source: "claude_code_user_prompt_submit_hook",
    })).statusCode).toBe(200);
    for (const stale of [
      { project_id: "route-session-end-other-project", platform: "macos" },
      { project_id: common.project_id, platform: "windows" },
    ]) {
      const response = await post({
        ...common,
        ...stale,
        status: "inactive",
        source: "claude_code_session_end_hook",
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        ok: false,
        error: "Stale authoritative termination",
        code: "stale_authoritative_termination",
      });
    }

    const snapshot = await instance.inject({
      method: "GET",
      url: "/projects",
      headers: { authorization: AUTHORIZATION },
    });
    expect(snapshot.json().data[0]?.tasks[0]).toMatchObject({
      project_id: common.project_id,
      task_id: common.task_id,
      current_status: "running",
    });
  });
  it("accepts only an opaque bounded completion identity", async () => {
    const instance = await createApp();
    const payload = codexEvent({
      project_id: `completion-identity-${Date.now()}`,
      project_name: "Completion Identity",
      task_id: "0000000d-0000-4000-9000-00000000000d",
      status: "waiting_confirm",
      source: "codex_desktop_unread",
    });

    const rejected = await postEvent(instance, { ...payload, completion_id: "private prompt text" });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toEqual({
      ok: false,
      error: "Invalid completion identity",
    });

    const accepted = await postEvent(instance, { ...payload, completion_id: "a".repeat(64) });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().ok).toBe(true);
  });

  it.each([
    ["agent", "PRIVATE_PROMPT_SENTINEL"],
    ["status", "PRIVATE_PROMPT_SENTINEL"],
    ["source", "PRIVATE_PROMPT_SENTINEL"],
    ["platform", "PRIVATE_PROMPT_SENTINEL"],
    ["client_surface", "PRIVATE_PROMPT_SENTINEL"],
  ])("rejects an unsupported %s without retaining or reflecting its value", async (field, privateSentinel) => {
    const instance = await createApp();
    const projectId = `invalid-envelope-${field}-${Date.now()}`;
    const payload: Record<string, unknown> = {
      project_id: projectId,
      project_name: "Invalid Envelope",
      agent: "grok-build",
      task_id: "invalid-envelope-task",
      status: "running",
      source: "grok_build_hook_activity",
      platform: "macos",
      [field]: privateSentinel,
    };
    const posted = await postEvent(instance, payload);
    expect(posted.statusCode).toBe(400);
    expect(JSON.stringify(posted.json())).not.toContain(privateSentinel);

    const events = await instance.inject({
      method: "GET",
      url: `/events?project_id=${projectId}`,
      headers: { authorization: AUTHORIZATION },
    });
    const project = await instance.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: AUTHORIZATION },
    });
    expect(events.statusCode).toBe(410);
    expect(JSON.stringify(events.json())).not.toContain(privateSentinel);
    expect(JSON.stringify(project.json())).not.toContain(privateSentinel);
    expect(project.json().data).toBeUndefined();
  });

  it("keeps private-only embedded hosts outside the public event contract", async () => {
    const instance = await createApp();
    const projectId = `public-scope-private-host-${Date.now()}`;
    const posted = await postEvent(instance, {
      project_id: projectId,
      project_name: "Private Host",
      agent: "private-embedded-host",
      task_id: "private-host-task",
      status: "idle",
      source: "claude_code_watcher",
      platform: "macos",
    });
    expect(posted.statusCode).toBe(400);

    const project = await instance.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: AUTHORIZATION },
    });
    expect(project.json().data).toBeUndefined();
  });

  it("validates delegation metadata strictly at the /event boundary", async () => {
    const instance = await createApp();
    const base = codexEvent({
      project_id: "delegation-route-proj",
      project_name: "Delegation Route",
      task_id: "codex-cli-tty-ttys005-abcdef0123456789",
      status: "idle",
      source: "codex-cli-adapter",
      cwd: "/tmp/delegation-route-proj",
      terminal_tty: "ttys005",
    });
    for (const invalid of [
      { ...base, orchestrator_agent: "claude-code" },
      { ...base, delegation_origin: "agent_executor" },
      { ...base, orchestrator_agent: "codex-desktop", delegation_origin: "agent_executor" },
      { ...base, orchestrator_agent: "unknown-host", delegation_origin: "agent_executor" },
      { ...base, orchestrator_agent: "claude-code", delegation_origin: "terminal" },
    ]) {
      const res = await postEvent(instance, invalid);
      expect(res.statusCode).toBe(400);
    }

    const valid = await postEvent(instance, {
      ...base,
      orchestrator_agent: "antigravity",
      delegation_origin: "agent_executor",
    });
    expect(valid.statusCode).toBe(200);
  });
});
