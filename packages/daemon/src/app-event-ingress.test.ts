import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import {
  useDaemonAppTestHarness,
  ACCESS_TOKEN,
  AUTHORIZATION,
  websocketProjectSnapshot,
  projectsSnapshotProject,
  projectsSnapshotStatus,
  projectsSnapshotOmits,
} from "./__tests__/app-fixture.js";
import {
  claudeDesktopEvent,
  claudeEvent,
  claudeSessionStartEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

const {
  createApp, postEvent, makeTempDir, setTaskObservedAtForTests, stateStoreMetricsForTests, getProjects,
  observeBroadcasts,
} = useDaemonAppTestHarness();

describe("diagnostic event ingress and projection", () => {
  it("pushes time-derived state release from memory without repeated broadcasts", async () => {
    const instance = await createApp({ timeDerivedSnapshotIntervalMs: 15 });
    const projectPath = makeTempDir("coding-lights-derived-snapshot-");
    const projectId = `derived-snapshot-${Date.now()}`;
    const posted = await postEvent(instance, grokBuildEvent({
      project_id: projectId,
      project_name: "Derived Snapshot",
      task_id: "derived-task",
      cwd: projectPath,
    }));
    expect(posted.statusCode).toBe(200);

    const address = await instance.listen({ host: "127.0.0.1", port: 0 });
    const socket = new WebSocket(
      `${address.replace(/^http/u, "ws")}/stream`,
      ["coding-lights", `coding-lights.auth.${ACCESS_TOKEN}`],
      { headers: { Origin: "tauri://localhost" } },
    );
    const messages: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("initial derived snapshot timed out")), 3000);
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        messages.push(message);
        if (projectsSnapshotStatus(message, projectId) === "running") {
          clearTimeout(timeout);
          resolve();
        }
      });
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });

    expect(setTaskObservedAtForTests(
      projectId,
      "derived-task",
      "grok-build",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);
    const stateBeforeRefresh = stateStoreMetricsForTests();
    const staleRefreshMessageIndex = messages.length;

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("time-derived WebSocket refresh timed out")), 3000);
      const inspect = () => {
        const releasedSnapshot = messages
          .slice(staleRefreshMessageIndex)
          .some((message) => projectsSnapshotOmits(message, projectId));
        if (!releasedSnapshot) return;
        clearInterval(interval);
        clearTimeout(timeout);
        resolve();
      };
      const interval = setInterval(inspect, 5);
      inspect();
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    const derivedSnapshots = messages
      .slice(staleRefreshMessageIndex)
      .filter((message) => projectsSnapshotOmits(message, projectId));
    const derivedSnapshotIndex = messages.findIndex((message, index) => (
      index >= staleRefreshMessageIndex && projectsSnapshotOmits(message, projectId)
    ));
    const refreshMessages = messages.slice(derivedSnapshotIndex + 1);
    const stateAfterRefresh = stateStoreMetricsForTests();
    expect(derivedSnapshots).toHaveLength(1);
    expect(derivedSnapshotIndex).toBeGreaterThanOrEqual(0);
    expect(derivedSnapshots[0].global_color).toBe("green");
    expect(refreshMessages.some(message => message.type === "global_status_updated")).toBe(false);
    expect(stateAfterRefresh).toEqual({
      ...stateBeforeRefresh,
      projects: stateBeforeRefresh.projects - 1,
      tasks: stateBeforeRefresh.tasks - 1,
    });

    const rebuilt = await postEvent(instance, grokBuildEvent({
      project_id: projectId,
      project_name: "Derived Snapshot",
      task_id: "derived-task",
      cwd: projectPath,
    }));
    expect(rebuilt.json().data.state_changed).toBe(true);

    if (process.platform !== "win32") {
      // Private runtime config enforcement relies on POSIX 0600/uid/O_NOFOLLOW semantics.
      const configPath = path.join(projectPath, "runtime.json");
      fs.writeFileSync(configPath, JSON.stringify({schemaVersion: 1, codex: {quotaNetworkAccessEnabled: true}}), {mode: 0o600});
      vi.stubEnv("CODING_LIGHT_RUNTIME_CONFIG_FILE", configPath);
      const hasQuota = (message: Record<string, unknown>) => message.type === "projects_snapshot"
        && Array.isArray(message.quotas) && message.quotas.some(q => q.platform === "codex-desktop" && q.status === "quota_limited");
      const quotaPosted = await instance.inject({
        method: "POST", url: "/quota", headers: { authorization: AUTHORIZATION },
        payload: {platform: "codex-desktop", sample: {windows: [{key: "five_hour", remaining_percent: 6}]}},
      });
      expect(quotaPosted.json().data.state_changed).toBe(true);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("quota snapshot timed out")), 3000);
        const inspect = () => {
          if (!messages.some((message) => (
            hasQuota(message)
          ))) return;
          clearInterval(interval);
          clearTimeout(timeout);
          resolve();
        };
        const interval = setInterval(inspect, 5);
        inspect();
      });
      const quotaSnapshotCount = messages.filter((message) => (
        hasQuota(message)
      )).length;
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(messages.filter((message) => (
        hasQuota(message)
      ))).toHaveLength(quotaSnapshotCount);

      const quotaClearMessageIndex = messages.length;
      const stateBeforeQuotaClear = stateStoreMetricsForTests();
      const quotaCleared = await instance.inject({
        method: "POST", url: "/quota", headers: { authorization: AUTHORIZATION },
        payload: { platform: "codex-desktop", clear: true },
      });
      expect(quotaCleared.json().data.state_changed).toBe(true);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("quota clear snapshot timed out")), 3000);
        const inspect = () => {
          const clearedSnapshot = messages.slice(quotaClearMessageIndex).find((message) => {
            const project = projectsSnapshotProject(message, projectId);
            return project !== undefined && Array.isArray(message.quotas) && message.quotas.length === 0;
          });
          if (!clearedSnapshot) return;
          clearInterval(interval);
          clearTimeout(timeout);
          resolve();
        };
        const interval = setInterval(inspect, 5);
        inspect();
      });
      await new Promise((resolve) => setTimeout(resolve, 45));
      const clearedQuotaSnapshots = messages.slice(quotaClearMessageIndex).filter((message) => {
        const project = projectsSnapshotProject(message, projectId);
        return project !== undefined && Array.isArray(message.quotas) && message.quotas.length === 0;
      });
      const stateAfterQuotaClear = stateStoreMetricsForTests();
      expect(clearedQuotaSnapshots).toHaveLength(1);
      expect(stateAfterQuotaClear).toEqual({
        ...stateBeforeQuotaClear,
        quotas: stateBeforeQuotaClear.quotas - 1,
      });
    }

    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.close();
    });
  });

  it("accepts each supported source context through the strict ingress contract", async () => {
    const instance = await createApp();
    const claudeHooks = [
      "claude_code_attention_hook", "claude_code_cwd_changed_hook",
      "claude_code_notification_hook", "claude_code_post_tool_use_failure_hook",
      "claude_code_post_tool_use_hook", "claude_code_session_start_hook",
      "claude_code_session_end_hook", "claude_code_stop_failure_hook",
      "claude_code_stop_hook", "claude_code_user_prompt_submit_hook",
      "claude_code_subagent_start_hook", "claude_code_subagent_stop_hook",
      "claude_code_teammate_idle_hook",
    ];
    const cases: Array<[string, string, string]> = [
      ...claudeHooks.flatMap((source): Array<[string, string, string]> => [
        [source, "claude-code", "macos"], [source, "claude-code", "windows"],
      ]),
      ["claude_code_watcher", "claude-code", "macos"],
      ["claude_desktop_watcher", "claude-code", "macos"],
      ...["codex-desktop-adapter", "codex-cli-adapter", "codex_desktop_unread",
        "codex_desktop_view_ack", "codex_settings"].map(
        (source): [string, string, string] => [source, "codex-desktop", "macos"],
      ),
      ["grok_build_macos_watcher", "grok-build", "macos"],
      ...["grok_build_workspace_watcher", "grok_build_hook_activity", "grok_build_hook_attention",
        "grok_build_hook_session_end", "grok_build_hook_stop", "grok_build_hook_user_prompt_submit"].flatMap(
        (source): Array<[string, string, string]> => [
          [source, "grok-build", "macos"], [source, "grok-build", "windows"],
        ],
      ),
      ...["claude-code", "codex-desktop", "grok-build"].map(
        (agent): [string, string, string] => ["windows_platform_watcher", agent, "windows"],
      ),
      ...["claude", "claude-code", "claude-desktop", "codex", "codex-cli",
        "codex-desktop", "grok-build"].flatMap((agent): Array<[string, string, string]> => [
        ["ui_user_ack", agent, "macos"], ["ui_user_ack", agent, "windows"],
      ]),
      ["ui_user_ack", "antigravity", "macos"],
    ];
    for (const [source, agent, platform] of cases) {
      const acknowledgement = source === "ui_user_ack" || source === "codex_desktop_view_ack";
      const autonomous = ["claude_code_subagent_start_hook", "claude_code_subagent_stop_hook",
        "claude_code_teammate_idle_hook"].includes(source);
      const response = await instance.inject({
        method: "POST", url: "/event", headers: { authorization: AUTHORIZATION },
        payload: {
          project_id: "ingress-legal",
          task_id: (source.startsWith("grok_build_hook_") ? "grok-build-hook-" : "")
            + source + "-" + platform + "-" + agent,
          agent, source, platform,
          status: acknowledgement ? "confirmed"
            : ["claude_code_session_end_hook", "grok_build_hook_session_end",
              "claude_code_subagent_stop_hook", "claude_code_teammate_idle_hook"].includes(source)
              ? "inactive"
              : source.endsWith("_watcher") || source === "claude_code_session_start_hook"
                ? "idle" : "running",
          ...(acknowledgement ? { expected_generation: "a".repeat(32) } : {}),
          ...(source === "claude_code_session_start_hook"
            ? { claude_session_start_source: "startup" } : {}),
          ...(autonomous ? { autonomous_id: "b".repeat(64) } : {}),
        },
      });
      expect(response.statusCode, source + ":" + platform + ":" + response.body)
        .toBe(acknowledgement ? 409 : 200);
      if (acknowledgement) {
        expect(response.json()).toEqual({
          ok: false,
          error: "Stale acknowledgement",
          code: "stale_acknowledgement",
        });
      }
    }
  });

  it("rejects nested scalar fields and exact length overflow without retained state", async () => {
    const instance = await createApp();
    const errorLog = vi.spyOn(instance.log, "error");
    const probe = observeBroadcasts();
    const payload = claudeEvent({
      project_id: "ingress-bounds",
      task_id: "ingress-task",
      source: "claude_code_post_tool_use_hook",
    });
    const limits: Record<string, number> = {
      project_id: 256, task_id: 256, agent: 64, status: 64, source: 128,
      project_name: 512, message: 512, cwd: 4096, terminal_tty: 256,
      client_surface: 16, timestamp: 128,
    };
    for (const [field, limit] of Object.entries(limits)) {
      for (const value of [
        { content: "BOUND_SENTINEL" },
        { toString: "BOUND_SENTINEL", valueOf: "BOUND_SENTINEL" },
        [], null, "x".repeat(limit + 1),
      ]) {
        const before = stateStoreMetricsForTests();
        const response = await instance.inject({
          method: "POST", url: "/event", headers: { authorization: AUTHORIZATION },
          payload: { ...payload, [field]: value },
        });
        expect(response.statusCode, field).toBe(400);
        expect(response.body).not.toContain("BOUND_SENTINEL");
        expect(stateStoreMetricsForTests()).toEqual(before);
      }
    }
    expect(probe.sent).toEqual([]);
    probe.close();
    expect(errorLog).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });
  it("rejects unknown and content-bearing ingress fields before state or broadcast", async () => {
    const instance = await createApp();
    const sentinel = "INGRESS_PRIVATE_SENTINEL";
    const payload = grokBuildEvent({ project_id: "ingress-private", task_id: "ingress-task" });
    const probe = observeBroadcasts();
    const before = stateStoreMetricsForTests();
    for (const field of [
      "raw", "prompt", "response", "transcript", "arguments", "results", "source_code",
      "token", "cookie", "auth", "account", "payment", "unknown", "_process_started_at_ms",
    ]) {
      for (const value of [{ content: sentinel }, sentinel, [], null]) {
        const response = await instance.inject({
          method: "POST", url: "/event", headers: { authorization: AUTHORIZATION },
          payload: { ...payload, [field]: value },
        });
        expect(response.statusCode, field).toBe(400);
        expect(response.json()).toEqual({ ok: false, error: "Invalid event field" });
        expect(response.body).not.toContain(sentinel);
        expect(stateStoreMetricsForTests()).toEqual(before);
      }
    }
    expect(JSON.stringify(getProjects())).not.toContain(sentinel);
    expect(probe.sent).toEqual([]);
    probe.close();
  });

  it("accepts Grok Build process surface metadata only on its exact watcher source", async () => {
    const instance = await createApp();
    const payload = grokBuildEvent({
      project_id: "cursor-fixture",
      task_id: "cursor-fixture-process",
      status: "idle",
      source: "grok_build_macos_watcher",
      client_surface: "terminal",
    });
    const accepted = await instance.inject({ method: "POST", url: "/event", headers: { authorization: AUTHORIZATION }, payload });
    expect(accepted.statusCode).toBe(200);
    expect(getProjects().data?.[0]?.tasks[0]?.client_surface).toBe("terminal");
    for (const overrides of [
      { source: "grok_build_hook_activity" }, { client_surface: "PRIVATE_SURFACE_SENTINEL" },
      { platform: "windows" }, { linked_process_task_id: "claude-cli-process-1-" + "a".repeat(32) },
    ]) {
      const before = stateStoreMetricsForTests();
      const rejected = await instance.inject({ method: "POST", url: "/event", headers: { authorization: AUTHORIZATION }, payload: { ...payload, ...overrides } });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.body).not.toContain("PRIVATE_SURFACE_SENTINEL");
      expect(stateStoreMetricsForTests()).toEqual(before);
    }
  });

  it("rejects source-inappropriate bounded scalar fields at ingress", async () => {
    const instance = await createApp();
    const payload = grokBuildEvent({ project_id: "ingress-context", task_id: "ingress-task" });
    for (const extra of [
      { client_surface: "desktop" }, { completion_id: "a".repeat(64) },
      { expected_generation: "a".repeat(32) }, { claude_session_start_source: "startup" },
      { autonomous_id: "a".repeat(64) }, { autonomous_count: 0 },
      { linked_process_task_id: "claude-cli-process-1-" + "a".repeat(32) },
    ]) {
      const before = stateStoreMetricsForTests();
      const response = await instance.inject({
        method: "POST", url: "/event", headers: { authorization: AUTHORIZATION },
        payload: { ...payload, ...extra },
      });
      expect(response.statusCode).toBe(400);
      expect(stateStoreMetricsForTests()).toEqual(before);
    }
  });
  it("does not retain or expose arbitrary message payload content", async () => {
    const instance = await createApp();
    const projectPath = makeTempDir("coding-lights-event-project-");
    const privateSentinel = "PRIVATE_PROMPT_SENTINEL";
    const projectId = `diagnostic-projection-${Date.now()}`;
    const posted = await postEvent(instance, grokBuildEvent({
      project_id: projectId,
      project_name: "Diagnostic Projection",
      task_id: "diagnostic-task",
      message: privateSentinel,
      cwd: projectPath,
      terminal_tty: "/dev/ttys999",
    }));
    expect(posted.statusCode).toBe(200);
    expect(posted.json().data.state_changed).toBe(true);

    const stateBeforeRepeatedEvent = stateStoreMetricsForTests();
    const repeated = await postEvent(instance, grokBuildEvent({
      project_id: projectId,
      project_name: "Diagnostic Projection",
      task_id: "diagnostic-task",
      message: privateSentinel,
      cwd: projectPath,
      terminal_tty: "/dev/ttys999",
    }));
    const stateAfterRepeatedEvent = stateStoreMetricsForTests();
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().data.state_changed).toBe(false);
    expect(stateAfterRepeatedEvent).toEqual(stateBeforeRepeatedEvent);

    const response = await instance.inject({
      method: "GET",
      url: `/events?project_id=${projectId}&limit=1000`,
      headers: { authorization: AUTHORIZATION },
    });
    expect(response.statusCode).toBe(410);
    expect(response.json()).toEqual({
      ok: false,
      error: "Event history is retired; use /projects for current state",
    });

    const projectResponse = await instance.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: AUTHORIZATION },
    });
    expect(projectResponse.statusCode).toBe(200);
    expect(JSON.stringify(projectResponse.json())).not.toContain(privateSentinel);
    expect(projectResponse.json().data).toMatchObject({
      last_message: "Grok Build is running",
      tasks: [{
        agent: "grok-build",
        platform: "macos",
        current_status: "running",
        last_message: "Grok Build is running",
      }],
    });
    const address = await instance.listen({ host: "127.0.0.1", port: 0 });
    const websocketSnapshot = await websocketProjectSnapshot(address, projectId);
    expect(websocketSnapshot).not.toContain(privateSentinel);
  });

  it("rejects an omitted source at the public event route", async () => {
    const instance = await createApp();
    const projectId = `source-less-route-${Date.now()}`;
    const payload = {
      project_id: projectId,
      project_name: "Source-less State",
      agent: "codex-desktop",
      task_id: "source-less-route-task",
      status: "running",
      platform: "macos",
    };
    const posted = await postEvent(instance, payload);
    expect(posted.statusCode).toBe(400);
    expect(posted.json()).toEqual({
      ok: false,
      error: "Missing required fields: project_id, agent, task_id, status, source",
    });
    const project = await instance.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: AUTHORIZATION },
    });
    expect(project.json().data).toBeUndefined();
  });

  it("binds Claude desktop jumps to the current selected Hook task, not caller-supplied IDs", async () => {
    const instance = await createApp();
    const hostId = "local_00000006-0000-4000-8000-000000000006";
    const event = claudeDesktopEvent({
      project_id: "desktop-host-route",
      project_name: "Fixture",
      task_id: "selected-cli-session",
      status: "waiting_approval",
      source: "claude_code_notification_hook",
      claude_desktop_session_id: hostId,
    });
    const headers = { authorization: AUTHORIZATION, "content-type": "application/json" };
    expect((await instance.inject({ method: "POST", url: "/event", headers, payload: event })).statusCode).toBe(200);
    expect((await instance.inject({ method: "POST", url: "/event", headers, payload: {
      ...event, task_id: "other-cli-session", claude_desktop_session_id: "local_00000015-0000-4000-8000-000000000015",
    } })).statusCode).toBe(200);
    const tasks = (await instance.inject({ method: "GET", url: "/projects/desktop-host-route", headers })).json().data.tasks;
    const selected = tasks.find((task: { task_id: string }) => task.task_id === event.task_id);
    expect(selected.claude_desktop_session_id).toBeUndefined();
    const jump = {opaque_jump_handle: selected.opaque_jump_handle};
    const result = await instance.inject({ method: "POST", url: "/resolve-jump-target", headers, payload: jump });
    expect(result.json()).toMatchObject({ok: true, data: {kind: "deep_link_uri", handle: jump.opaque_jump_handle,
      uri: `claude://code/continue?session=${hostId}`, planned_precision: "exact_session"}});
    for (const invalid of [
      {...jump, projectId: "other-project"}, {...jump, claudeDesktopSessionId: hostId}, {opaque_jump_handle: "b".repeat(64)},
    ]) {
      const rejected = await instance.inject({ method: "POST", url: "/resolve-jump-target", headers, payload: invalid });
      expect(rejected.json().ok).toBe(false);
    }
    for (const invalid of [
      { ...event, claude_desktop_session_id: hostId + "?q=must-not-forward" },
      { ...event, claude_desktop_session_id: "last" }, { ...event, claude_desktop_session_id: event.task_id },
      { ...event, client_surface: "terminal", terminal_tty: "ttys007" },
      { ...event, terminal_tty: "ttys007" },
      { ...event, platform: "windows" }, { ...event, agent: "grok-build", source: "grok_build_hook_attention" },
      { ...event, source: "claude_desktop_watcher" },
    ]) {
      expect((await instance.inject({ method: "POST", url: "/event", headers, payload: invalid })).statusCode).toBe(400);
    }
    // A newer event without host metadata must revoke stale navigation, not borrow it.
    await instance.inject({ method: "POST", url: "/event", headers, payload: { ...event, claude_desktop_session_id: undefined } });
    expect((await instance.inject({ method: "POST", url: "/resolve-jump-target", headers, payload: jump })).json().ok).toBe(false);
  });

  it("accepts only an exact terminal Claude Hook process binding", async () => {
    const instance = await createApp();
    const linkedProcessTaskId = `claude-cli-process-4321-${"a".repeat(32)}`;
    const payload = claudeEvent({
      project_id: "linked-process-route",
      project_name: "Linked Process Route",
      task_id: "linked-process-session",
      status: "waiting_approval",
      source: "claude_code_notification_hook",
      terminal_tty: "ttys007",
      client_surface: "terminal",
      linked_process_task_id: linkedProcessTaskId,
    });
    const accepted = await postEvent(instance, payload);
    expect(accepted.statusCode).toBe(200);
    const project = await instance.inject({
      method: "GET",
      url: "/projects/linked-process-route",
      headers: { authorization: AUTHORIZATION },
    });
    expect(project.statusCode).toBe(200);
    expect(project.json().data.tasks[0].linked_process_task_id)
      .toBe(linkedProcessTaskId);

    for (const invalidPayload of [
      { ...payload, linked_process_task_id: "claude-cli-process-4321-invalid" },
      { ...payload, terminal_tty: "" },
      { ...payload, client_surface: "desktop" },
      { ...payload, agent: "grok-build", source: "grok_build_hook_attention" },
    ]) {
      const rejected = await postEvent(instance, invalidPayload);
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toEqual({
        ok: false,
        error: invalidPayload.source === "grok_build_hook_attention"
          ? "Invalid event field"
          : "Invalid linked Claude process identity",
      });
    }
  });

  it("accepts only the official bounded SessionStart lifecycle source", async () => {
    const instance = await createApp();
    const payload = claudeSessionStartEvent({
      project_id: "session-start-source-route",
      project_name: "Session Start Source Route",
      task_id: "session-start-source-session",
      claude_session_start_source: "resume",
      cwd: makeTempDir("session-start-source-route-"),
      terminal_tty: "ttys008",
    });
    const accepted = await postEvent(instance, payload);
    expect(accepted.statusCode).toBe(200);

    for (const invalidPayload of [
      { ...payload, claude_session_start_source: undefined },
      { ...payload, claude_session_start_source: "future-source" },
      {
        ...payload,
        source: "claude_code_notification_hook",
        status: "waiting_approval",
      },
    ]) {
      const rejected = await postEvent(instance, invalidPayload);
      expect(rejected.statusCode).toBe(400);
    }
  });

  it("rejects oversized event envelopes before they can consume retained state", async () => {
    const instance = await createApp();
    const overlongIdentity = await postEvent(instance, grokBuildEvent({
      project_id: "p".repeat(257),
      project_name: "Oversized Identity",
      task_id: "bounded-task",
    }));
    expect(overlongIdentity.statusCode).toBe(400);
    expect(overlongIdentity.json()).toEqual({
      ok: false,
      error: "Event identity field is too long",
    });
    expect(stateStoreMetricsForTests().tasks).toBe(0);

    const oversizedBody = await postEvent(instance, { ...grokBuildEvent({
      project_id: "bounded-project",
      project_name: "Oversized Body",
      task_id: "bounded-task",
    }), raw: { ignored: "x".repeat(70 * 1024) } });
    expect(oversizedBody.statusCode).toBe(413);
    expect(stateStoreMetricsForTests().tasks).toBe(0);
  });

  it("accepts only bounded source-matched Claude autonomous lifecycle metadata", async () => {
    const instance = await createApp();
    const common = claudeEvent({
      project_id: "claude-autonomous-route",
      project_name: "Claude Autonomous Route",
      task_id: "claude-autonomous-session",
      source: "claude_code_subagent_start_hook",
    });
    const accepted = await postEvent(instance, { ...common, autonomous_id: "a".repeat(64) });
    expect(accepted.statusCode).toBe(200);
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(1);

    const stopped = await postEvent(instance, {
      ...common,
      status: "inactive",
      source: "claude_code_subagent_stop_hook",
      autonomous_id: "a".repeat(64),
    });
    expect(stopped.statusCode).toBe(200);
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(0);

    const idle = await postEvent(instance, {
      ...common,
      status: "inactive",
      source: "claude_code_teammate_idle_hook",
      autonomous_id: "b".repeat(64),
    });
    expect(idle.statusCode).toBe(200);
    const trustedClear = await postEvent(instance, {
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 0,
    });
    expect(trustedClear.statusCode).toBe(200);
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(0);

    const acceptedBoundary = await postEvent(instance, {
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 256,
    });
    expect(acceptedBoundary.statusCode).toBe(200);
    const replyWhileActive = await postEvent(instance, {
      ...common,
      status: "waiting_confirm",
      source: "claude_code_stop_hook",
      autonomous_active: true,
    });
    expect(replyWhileActive.statusCode).toBe(200);

    for (const payload of [
      { ...common, autonomous_id: "a".repeat(63) },
      { ...common, source: "claude_code_stop_hook", autonomous_id: "a".repeat(64) },
      {
        ...common,
        source: "claude_code_stop_hook",
        autonomous_count: 1,
      },
      {
        ...common,
        status: "completed",
        source: "claude_code_user_prompt_submit_hook",
        autonomous_count: 1,
      },
      {
        ...common,
        status: "completed",
        source: "claude_code_stop_hook",
        autonomous_count: 257,
      },
      { ...common, status: "waiting_confirm", source: "claude_code_stop_hook" },
      { ...common, status: "waiting_confirm", source: "claude_code_stop_hook", autonomous_active: false },
      { ...common, status: "running", source: "claude_code_stop_hook", autonomous_active: true },
    ]) {
      const rejected = await postEvent(instance, payload);
      expect(rejected.statusCode).toBe(400);
    }
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(0);
  });
});
