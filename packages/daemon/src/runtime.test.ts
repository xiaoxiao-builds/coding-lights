import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import { buildDaemonApp } from "./app.js";
import { createDaemonRuntime } from "./runtime.js";
import { ACCESS_TOKEN, AUTHORIZATION, postEvent } from "./__tests__/app-fixture.js";
import { codexHookEvent, createTempDirTracker, grokBuildEvent } from "./__tests__/event-factory.js";
import { stateDiagnostics } from "./__tests__/state-diagnostics.js";

const headers = { authorization: AUTHORIZATION };
const options = { accessToken: ACCESS_TOKEN, timeDerivedSnapshotIntervalMs: 20 };

async function projects(app: FastifyInstance, desktop = false) {
  return (await app.inject({ url: desktop ? "/projects?cursor=0" : "/projects", headers })).json();
}

async function resolve(app: FastifyInstance, handle: string) {
  return (await app.inject({ method: "POST", url: "/resolve-jump-target", headers,
    payload: { opaque_jump_handle: handle } })).json();
}

async function stream(app: FastifyInstance) {
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const frames: string[] = [];
  const socket = new WebSocket(address.replace(/^http/u, "ws") + "/stream",
    ["coding-lights", "coding-lights.auth." + ACCESS_TOKEN]);
  socket.on("message", data => frames.push(data.toString()));
  await vi.waitFor(() => expect(frames.map(frame => JSON.parse(frame).type))
    .toEqual(["projects_snapshot", "health_updated"]));
  return { socket, frames };
}

it("gives concurrent default apps separate epochs, revisions, handles and task stores", async () => {
  const [a, b] = await Promise.all([buildDaemonApp(options), buildDaemonApp(options)]);
  try {
    const before = await projects(b, true);
    const event = grokBuildEvent({ task_id: "grok-build-hook-shared" });
    expect((await postEvent(a, event)).statusCode).toBe(200);
    expect(await projects(b, true)).toEqual(before);
    expect((await postEvent(b, event)).statusCode).toBe(200);
    const [left, right] = await Promise.all([projects(a, true), projects(b, true)]);
    expect(left.daemon_epoch).not.toBe(right.daemon_epoch);
    const first = left.data[0].tasks[0].opaque_jump_handle;
    const second = right.data[0].tasks[0].opaque_jump_handle;
    expect(first).not.toBe(second);
    expect(await resolve(a, first)).toMatchObject({ ok: true });
    expect(await resolve(b, second)).toMatchObject({ ok: true });
    expect(await resolve(a, second)).toMatchObject({ stale: true });
    expect(await resolve(b, first)).toMatchObject({ stale: true });
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

it("isolates live streams, health, quotas and receipts and keeps the other daemon's timers running", async () => {
  const left = createDaemonRuntime();
  const right = createDaemonRuntime();
  const [a, b] = await Promise.all([left, right].map(runtime => buildDaemonApp({ ...options, runtime })));
  const tracker = createTempDirTracker();
  try {
    const [one, two] = await Promise.all([stream(a), stream(b)]);
    const before = await projects(b);
    const initial = [...two.frames];
    const attempt = "a".repeat(32);
    expect((await a.inject({ method: "HEAD", url: "/projects", headers: {
      ...headers, "x-coding-lights-grok-build-hook-receipt": attempt + ":entered",
    } })).statusCode).toBe(200);
    const event = grokBuildEvent({ task_id: "grok-build-hook-isolated" });
    expect((await a.inject({ method: "POST", url: "/event", payload: event,
      headers: { ...headers, "x-coding-lights-grok-build-hook-attempt": attempt } })).statusCode).toBe(200);
    if (process.platform !== "win32") {
      const file = path.join(tracker.makeTempDir("runtime-quota-"), "runtime.json");
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, claude: { statusLineQuotaAccessEnabled: true } }), { mode: 0o600 });
      vi.stubEnv("CODING_LIGHT_RUNTIME_CONFIG_FILE", file);
      const payload = { platform: "claude-code", sample: { windows: [{ key: "five_hour", remaining_percent: 25 }] } };
      expect((await a.inject({ method: "POST", url: "/quota", headers, payload })).json().data.state_changed).toBe(true);
      expect((await projects(a)).quotas).toHaveLength(1);
    }
    await a.inject({ method: "POST", url: "/monitor-health", headers, payload: { lane: "claude", healthy: false } });
    expect(await projects(a)).toMatchObject({ grok_build_hook_transport: "delivered", monitoring_reasons: ["claude"],
      data: [{ project_id: event.project_id }] });
    await vi.waitFor(() => expect(one.frames.map(frame => JSON.parse(frame))).toContainEqual(
      expect.objectContaining({ type: "projects_snapshot", monitoring_reasons: ["claude"] }),
    ));
    expect(two.frames).toEqual(initial);
    expect(await projects(b)).toEqual(before);

    const start = Date.now() - 1000;
    const timestamp = (offset: number) => new Date(start + offset).toISOString().replace("Z", "000001Z");
    const submit = codexHookEvent({ codex_turn_id: "b".repeat(64), timestamp: timestamp(0) });
    const stop = { ...submit, source: "codex_hook_stop", status: "waiting_confirm", timestamp: timestamp(1) };
    await Promise.all([a, b].map(async app => {
      expect((await postEvent(app, submit)).statusCode).toBe(200);
      expect((await postEvent(app, stop)).statusCode).toBe(200);
    }));
    expect((await projects(b)).data[0].tasks[0].current_status).toBe("running");
    await a.close();
    left.close();
    await vi.waitFor(() => expect(one.socket.readyState).toBe(WebSocket.CLOSED));
    expect(left.websocket.clientCount()).toBe(0);
    expect(right.websocket.clientCount()).toBe(1);
    const messages = () => two.frames.map(frame => JSON.parse(frame));
    await vi.waitFor(() => expect(messages()).toContainEqual(expect.objectContaining({
      type: "project_status_updated", project: expect.objectContaining({ project_id: submit.project_id, completed: true }),
    })), { timeout: 3000 });
    expect((await projects(b)).data[0].tasks[0].current_status).toBe("waiting_confirm");
    // Only the periodic snapshot reader can publish this change.
    right.monitorHealth.observe("codex", false);
    await vi.waitFor(() => expect(messages()).toContainEqual(expect.objectContaining({
      type: "projects_snapshot", monitoring_reasons: ["codex"],
    })));
    expect(two.socket.readyState).toBe(WebSocket.OPEN);
    expect(two.frames.some(frame => frame.includes(event.project_id))).toBe(false);
  } finally {
    await Promise.all([a.close(), b.close()]);
    left.close();
    right.close();
    vi.unstubAllEnvs();
    tracker.cleanup();
  }
});

it("keeps an externally owned runtime alive after its app closes so another app can reuse it", async () => {
  const runtime = createDaemonRuntime();
  const app1 = await buildDaemonApp({ ...options, runtime });
  const event = grokBuildEvent({ task_id: "grok-build-hook-shared-runtime" });
  try {
    expect((await postEvent(app1, event)).statusCode).toBe(200);
    await app1.close();
    const app2 = await buildDaemonApp({ ...options, runtime });
    try {
      const snapshot = await projects(app2, true);
      expect(snapshot.data[0]?.tasks[0]?.task_id).toBe(event.task_id);
    } finally {
      await app2.close();
    }
  } finally {
    runtime.close();
  }
});

it.each(["expired", "replaced", "dismissed", "moved"] as const)(
  "rejects a jump when its target is %s during async discovery", async change => {
    const runtime = createDaemonRuntime();
    const app = await buildDaemonApp({ ...options, runtime });
    const event = grokBuildEvent({ task_id: "grok-build-hook-race" });
    try {
      expect((await postEvent(app, event)).statusCode).toBe(200);
      const handle = (await projects(app, true)).data[0].tasks[0].opaque_jump_handle;
      const plan = runtime.planner(event.agent)!;
      runtime.planner = () => async (...args) => {
        const result = await plan(...args);
        if (change === "expired") {
          expect(stateDiagnostics(() => runtime).setTaskObservedAtForTests(
            event.project_id, event.task_id, event.agent, Date.now() - 3600_000,
          )).toBe(true);
        } else if (change === "dismissed") {
          runtime.toolGroupLifecycle.dismiss("grok-build", [], []);
        } else {
          const update = change === "moved" ? { project_id: "other" } : { status: "waiting_input", source: "grok_build_hook_attention" };
          expect((await postEvent(app, { ...event, ...update })).statusCode).toBe(200);
        }
        return result;
      };
      expect(await resolve(app, handle)).toMatchObject({ ok: false, stale: true });
    } finally {
      await app.close();
      runtime.close();
    }
  },
);
