import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { WEBSOCKET_MAX_PAYLOAD_BYTES as websocketMaxPayloadBytes } from "./app.js";
import {
  useDaemonAppTestHarness,
  ACCESS_TOKEN,
  WRONG_TOKEN,
  AUTHORIZATION,
  PRODUCTION_ORIGINS,
  DEVELOPMENT_ORIGINS,
  websocketStatus,
} from "./__tests__/app-fixture.js";
import {
  codexEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

const {
  createApp, closeApp, postEvent, makeTempDir, setTaskObservedAtForTests, stateStoreMetricsForTests,
  getProjects, processEvent, observeBroadcasts, runtime,
} = useDaemonAppTestHarness();

describe("platform quota transport", () => {
  it("binds status line consent, REST totals and revocation to the current private config", async () => {
    const instance = await createApp();
    const file = path.join(makeTempDir("platform-quota-config-"), "runtime.json");
    const setConsent = (enabled: boolean) => fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 1, claude: {statusLineQuotaAccessEnabled: enabled},
    }), {mode: 0o600});
    vi.stubEnv("CODING_LIGHT_RUNTIME_CONFIG_FILE", file);
    const headers = {authorization: AUTHORIZATION};
    const access = () => instance.inject({method: "HEAD", url: "/quota/claude-code", headers});
    setConsent(false);
    expect((await access()).statusCode).toBe(403);
    if (process.platform === "win32") return; // Native status lines are managed on macOS.
    setConsent(true);
    expect((await access()).statusCode).toBe(204);
    const platform = "claude-code";
    const sample = {windows: [{key: "five_hour", remaining_percent: 0}, {key: "seven_day", remaining_percent: 65}]};
    const post = (payload: object) => instance.inject({method: "POST", url: "/quota", headers, payload});
    expect((await post({platform, sample, unexpected: true})).statusCode).toBe(400);
    expect((await post({platform, sample})).json().data.state_changed).toBe(true);
    expect((await post({platform, sample})).json().data.state_changed).toBe(false);
    const read = async () => (await instance.inject({method: "GET", url: "/projects", headers})).json();
    expect((await instance.inject({method: "GET", url: "/activity-summary", headers})).json())
      .toEqual({hasPendingAttention: false, allGreenRunning: false, hasActiveTool: false});
    expect(await read()).toMatchObject({data: [], global_color: "red",
      quotas: [{platform, status: "quota_blocked", ...sample}]});
    setConsent(false);
    expect(await read()).toMatchObject({data: [], global_color: "green", quotas: []});
  });
});

describe("authenticated break activity summary", () => {
  it("projects only actionable task evidence into three booleans", async () => {
    const instance = await createApp();
    const read = async () => (await instance.inject({method: "GET", url: "/activity-summary",
      headers: {authorization: AUTHORIZATION}})).json();
    const task = (task_id: string, status: string) => processEvent(grokBuildEvent({
      project_id: "summary-fixture",
      project_name: "Fixture",
      task_id,
      status,
      source: "grok_build_macos_watcher",
    }));
    const empty = {hasPendingAttention: false, allGreenRunning: false, hasActiveTool: false};
    expect(await read()).toEqual(empty);
    expect(task("idle", "idle").ok).toBe(true);
    expect(await read()).toEqual(empty);
    expect(task("one", "running").ok).toBe(true);
    expect(await read()).toEqual({...empty, allGreenRunning: true, hasActiveTool: true});
    expect(task("two", "failed").ok).toBe(true);
    expect(await read()).toEqual({...empty, hasActiveTool: true, hasPendingAttention: true});
    expect(task("three", "waiting_input").ok).toBe(true);
    expect(await read()).toEqual({...empty, hasActiveTool: true, hasPendingAttention: true});
  });
});

describe("Grok Build Hook transport receipt", () => {
  const first = "1".repeat(32);
  const second = "2".repeat(32);
  const phaseHeader = "x-coding-lights-grok-build-hook-receipt";
  const attemptHeader = "x-coding-lights-grok-build-hook-attempt";
  it("keeps one current phase without producing task state, broadcasts or history", async () => {
    let instance = await createApp();
    const probe = observeBroadcasts();
    const before = stateStoreMetricsForTests();
    const phase = async (id: string, value: string) => instance.inject({
      method: "HEAD", url: "/projects",
      headers: { authorization: AUTHORIZATION, [phaseHeader]: `${id}:${value}` },
    });
    expect((await phase(first, "entered")).statusCode).toBe(200);
    expect(getProjects().grok_build_hook_transport).toBe("entered");
    expect((await phase(second, "entered")).statusCode).toBe(200);
    await phase(first, "delivery_failed");
    expect(getProjects().grok_build_hook_transport).toBe("entered");
    expect(getProjects().data).toEqual([]);
    expect(stateStoreMetricsForTests()).toEqual(before);
    expect(probe.sent).toEqual([]);
    const response = await instance.inject({ method: "POST", url: "/event",
      headers: { authorization: AUTHORIZATION, [attemptHeader]: second },
      payload: { project_id: "receipt-fixture", agent: "grok-build", task_id: "grok-build-hook-fixture",
        status: "running", source: "grok_build_hook_activity", platform: "macos" },
    });
    expect(response.statusCode).toBe(200);
    expect(getProjects().grok_build_hook_transport).toBe("delivered");
    await phase(second, "delivery_failed");
    await phase(second, "entered");
    expect(getProjects().grok_build_hook_transport).toBe("delivered");
    probe.close();
    instance = await createApp();
    expect(getProjects().grok_build_hook_transport).toBeUndefined();
    expect(stateStoreMetricsForTests()).toEqual(before);
    expect((await phase(first, "input_rejected")).statusCode).toBe(200);
    expect(getProjects().grok_build_hook_transport).toBeUndefined();
    expect(probe.sent.filter(value => value.includes("grok_build_hook_transport"))).toEqual([]);
  });
  it("rejects unauthenticated, Origin, GET, malformed and foreign-source probes before mutation", async () => {
    const instance = await createApp();
    const cases = [
      { method: "HEAD" as const, headers: { [phaseHeader]: `${first}:entered` }, status: 401 },
      { method: "HEAD" as const, headers: { authorization: AUTHORIZATION, origin: "tauri://localhost", [phaseHeader]: `${first}:entered` }, status: 403 },
      { method: "GET" as const, headers: { authorization: AUTHORIZATION, [phaseHeader]: `${first}:entered` }, status: 400 },
      { method: "HEAD" as const, headers: { authorization: AUTHORIZATION, [phaseHeader]: `${first}:PRIVATE_INPUT` }, status: 400 },
    ];
    for (const item of cases) {
      expect((await instance.inject({ method: item.method, url: "/projects", headers: item.headers })).statusCode).toBe(item.status);
      expect(getProjects().grok_build_hook_transport).toBeUndefined();
    }
    const bodyProbe = await instance.inject({method: "HEAD", url: "/projects",
      headers: {authorization: AUTHORIZATION, [phaseHeader]: `${first}:entered`}, payload: "PRIVATE_INPUT"});
    expect(bodyProbe.statusCode).toBe(400);
    expect(getProjects().grok_build_hook_transport).toBeUndefined();
    const response = await instance.inject({ method: "POST", url: "/event",
      headers: { authorization: AUTHORIZATION, [attemptHeader]: first },
      payload: { project_id: "foreign-fixture", agent: "codex-desktop", task_id: "foreign",
        status: "running", source: "codex-desktop-adapter", platform: "macos" },
    });
    expect(response.statusCode).toBe(400);
    expect(getProjects().data).toEqual([]);
  });
  it("expires transport proof independently of task liveness and exposes no attempt ID or timestamp", async () => {
    const instance = await createApp();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_800_000_000_000);
      processEvent(grokBuildEvent({ project_id: "receipt-liveness-fixture", task_id: "grok-build-hook-liveness" }));
      await instance.inject({ method: "HEAD", url: "/projects", headers: {
        authorization: AUTHORIZATION, [phaseHeader]: `${first}:entered`,
      } });
      expect(getProjects().grok_build_hook_transport).toBe("entered");
      expect(JSON.stringify(getProjects())).not.toContain(first);
      vi.setSystemTime(1_800_000_090_000);
      expect(getProjects().grok_build_hook_transport).toBeUndefined();
      expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("running");
      expect(getProjects().watcher_leases).toEqual([]);
      vi.setSystemTime(1_800_002_000_000);
      expect(getProjects().data).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

describe("loopback daemon access boundary", () => {
  it.each([
    ["GET", "/health"],
    ["GET", "/activity-summary"],
    ["GET", "/projects"],
    ["GET", "/projects/missing-project"],
    ["GET", "/events"],
    ["GET", "/global-color"],
    ["POST", "/event"],
    ["POST", "/resolve-jump-target"],
  ] as const)("requires a bearer token for %s %s", async (method, url) => {
    const instance = await createApp();
    const missing = await instance.inject({
      method,
      url,
      headers: { "content-type": "application/json" },
      payload: method === "POST" ? {} : undefined,
    });
    const wrong = await instance.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${WRONG_TOKEN}`,
        "content-type": "application/json",
      },
      payload: method === "POST" ? {} : undefined,
    });

    expect(missing.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(missing.headers["www-authenticate"]).toBe('Bearer realm="coding-lights"');
  });

  it.each([
    ["GET", "/health", 200],
    ["GET", "/activity-summary", 200],
    ["GET", "/projects", 200],
    ["GET", "/projects/missing-project", 200],
    ["GET", "/events", 410],
    ["GET", "/global-color", 200],
    ["POST", "/event", 400],
    ["POST", "/resolve-jump-target", 400],
  ] as const)("allows bearer-authenticated native access to %s %s", async (method, url, expectedStatus) => {
    const instance = await createApp();
    const response = await instance.inject({
      method,
      url,
      headers: { authorization: AUTHORIZATION, "content-type": "application/json" },
      payload: method === "POST" ? {} : undefined,
    });

    expect(response.statusCode).toBe(expectedStatus);
  });

  it.each([
    ["GET", "/activity-summary"],
    ["GET", "/projects"],
    ["GET", "/projects/missing-project"],
    ["GET", "/events"],
    ["GET", "/global-color"],
    ["POST", "/event"],
    ["POST", "/resolve-jump-target"],
  ] as const)("rejects an evil Origin for %s %s before route execution", async (method, url) => {
    const instance = await createApp();
    const response = await instance.inject({
      method,
      url,
      headers: {
        origin: "https://evil.example",
        authorization: AUTHORIZATION,
        "content-type": "application/json",
      },
      payload: method === "POST" ? {} : undefined,
    });

    expect(response.statusCode).toBe(403);
  });

  it.each([
    "https://evil.example",
    "null",
    "tauri://localhost.evil.example",
    "https://tauri.localhost",
  ])("rejects untrusted browser Origin %s even with the token", async (origin) => {
    const instance = await createApp();
    const response = await instance.inject({
      method: "GET",
      url: "/health",
      headers: { origin, authorization: AUTHORIZATION },
    });

    expect(response.statusCode).toBe(403);
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it.each(PRODUCTION_ORIGINS)("allows trusted production Origin %s with the token", async (origin) => {
    const instance = await createApp();
    const response = await instance.inject({
      method: "GET",
      url: "/health",
      headers: { origin, authorization: AUTHORIZATION },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe(origin);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it.each(DEVELOPMENT_ORIGINS)("requires an explicit switch for development Origin %s", async (origin) => {
    let instance = await createApp();
    const denied = await instance.inject({
      method: "GET",
      url: "/health",
      headers: { origin, authorization: AUTHORIZATION },
    });
    expect(denied.statusCode).toBe(403);
    await closeApp();

    instance = await createApp(true);
    const allowed = await instance.inject({
      method: "GET",
      url: "/health",
      headers: { origin, authorization: AUTHORIZATION },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe(origin);
  });

  it("allows only trusted CORS preflight without a bearer token", async () => {
    const instance = await createApp();
    const trusted = await instance.inject({
      method: "OPTIONS",
      url: "/event",
      headers: {
        origin: "tauri://localhost",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    const watcherLease = await instance.inject({
      method: "OPTIONS",
      url: "/projects",
      headers: {
        origin: "tauri://localhost",
        "access-control-request-method": "GET",
        "access-control-request-headers":
          "authorization,x-coding-lights-watcher-lease",
      },
    });
    const untrusted = await instance.inject({
      method: "OPTIONS",
      url: "/event",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
      },
    });

    expect(trusted.statusCode).toBe(204);
    expect(trusted.headers["access-control-allow-origin"]).toBe("tauri://localhost");
    expect(watcherLease.statusCode).toBe(204);
    expect(watcherLease.headers["access-control-allow-headers"]).toBe(
      "Authorization, Content-Type",
    );
    expect(untrusted.statusCode).toBe(403);
  });

  it("accepts fixed process leases and exact content-bound Grok Build workspace leases", async () => {
    const instance = await createApp();
    const projectId = `watcher-lease-${Date.now()}`;
    const posted = await instance.inject({
      method: "POST",
      url: "/event",
      headers: {
        authorization: AUTHORIZATION,
        "content-type": "application/json",
      },
      payload: {
        project_id: projectId,
        project_name: "Watcher Lease",
        agent: "grok-build",
        task_id: "watcher-lease-task",
        status: "idle",
        cwd: makeTempDir("coding-lights-watcher-lease-"),
        source: "grok_build_macos_watcher",
        platform: "macos",
      },
    });
    expect(posted.statusCode).toBe(200);
    expect(setTaskObservedAtForTests(
      projectId,
      "watcher-lease-task",
      "grok-build",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);

    const unsupported = await instance.inject({
      method: "GET",
      url: "/projects",
      headers: {
        authorization: AUTHORIZATION,
        "x-coding-lights-watcher-lease": "arbitrary-client",
      },
    });
    expect(unsupported.statusCode).toBe(400);
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 1,
      tasks: 1,
      watcherLeases: 0,
    });

    const browserLease = await instance.inject({
      method: "GET",
      url: "/projects",
      headers: {
        origin: "tauri://localhost",
        authorization: AUTHORIZATION,
        "x-coding-lights-watcher-lease": "grok-build-macos",
      },
    });
    expect(browserLease.statusCode).toBe(403);
    expect(stateStoreMetricsForTests().watcherLeases).toBe(0);

    const stateBeforeReconciliation = stateStoreMetricsForTests();
    const probe = observeBroadcasts();
    try {
      const reconciled = await instance.inject({
        method: "GET",
        url: "/projects",
        headers: {
          authorization: AUTHORIZATION,
          "x-coding-lights-watcher-lease": "grok-build-macos",
        },
      });
      const body = reconciled.json();
      expect(reconciled.statusCode).toBe(200);
      expect(body.data).toEqual(
        expect.arrayContaining([expect.objectContaining({ project_id: projectId })]),
      );
      expect(body).not.toHaveProperty("state_changed");
      expect(body.watcher_leases).toEqual(["grok-build-macos"]);
      expect(stateStoreMetricsForTests()).toEqual({
        ...stateBeforeReconciliation,
        watcherLeases: 1,
      });
      expect(probe.sent).toEqual([]);
    } finally {
      probe.close();
    }
    expect(runtime().websocket.clientCount()).toBe(0);

    const fixedWorkspaceLease = await instance.inject({
      method: "GET",
      url: "/projects",
      headers: {
        authorization: AUTHORIZATION,
        "x-coding-lights-watcher-lease": "grok-build-workspace",
      },
    });
    expect(fixedWorkspaceLease.statusCode).toBe(400);

    const oldWorkspaceLease = `grok-build-workspace-${"b".repeat(64)}`;
    const currentWorkspaceLease = `grok-build-workspace-${"a".repeat(64)}`;
    expect((await instance.inject({
      method: "GET",
      url: "/projects",
      headers: {
        authorization: AUTHORIZATION,
        "x-coding-lights-watcher-lease": oldWorkspaceLease,
      },
    })).statusCode).toBe(200);
    const workspaceLease = await instance.inject({
      method: "GET",
      url: "/projects",
      headers: {
        authorization: AUTHORIZATION,
        "x-coding-lights-watcher-lease": currentWorkspaceLease,
      },
    });
    expect(workspaceLease.statusCode).toBe(200);
    expect(workspaceLease.json().watcher_leases).toEqual([
      "grok-build-macos",
      currentWorkspaceLease,
    ]);
  });

  it("allows a token-authenticated no-Origin client without a CORS header", async () => {
    const instance = await createApp();
    const response = await instance.inject({
      method: "GET",
      url: "/health",
      headers: { authorization: AUTHORIZATION },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it.each(["evil.example", "127.0.0.2:8765", "localhost.evil.example"])(
    "rejects non-loopback Host %s even with the token",
    async (host) => {
      const instance = await createApp();
      const response = await instance.inject({
        method: "GET",
        url: "/health",
        headers: { host, authorization: AUTHORIZATION },
      });
      expect(response.statusCode).toBe(403);
    },
  );

  it("rejects an untrusted POST before it can mutate state", async () => {
    const instance = await createApp();
    const projectId = `blocked-origin-${Date.now()}`;
    const blocked = await instance.inject({
      method: "POST",
      url: "/event",
      headers: {
        origin: "https://evil.example",
        authorization: AUTHORIZATION,
        "content-type": "application/json",
      },
      payload: {
        project_id: projectId,
        project_name: "Must Not Exist",
        agent: "grok-build",
        task_id: "blocked-task",
        status: "running",
      },
    });
    const project = await instance.inject({
      method: "GET",
      url: `/projects/${projectId}`,
      headers: { authorization: AUTHORIZATION },
    });

    expect(blocked.statusCode).toBe(403);
    expect(project.json().data).toBeUndefined();
  });
});

describe("WebSocket access boundary", () => {
  it("requires a valid token subprotocol", async () => {
    expect((await websocketStatus()).status).toBe(401);
    expect((await websocketStatus({ token: WRONG_TOKEN })).status).toBe(401);
  });

  it("rejects an untrusted Origin even with a valid token", async () => {
    expect((await websocketStatus({ origin: "https://evil.example", token: ACCESS_TOKEN })).status).toBe(403);
  });

  it("allows a trusted desktop Origin with a valid token", async () => {
    const result = await websocketStatus({ origin: "tauri://localhost", token: ACCESS_TOKEN });
    expect(result).toEqual({ status: 101, protocol: "coding-lights" });
  });

  it("does not echo the token when the public base protocol is missing", async () => {
    const result = await websocketStatus({ token: ACCESS_TOKEN, includeBaseProtocol: false });
    expect(result.status).not.toBe(101);
    expect(result.protocol).toBeUndefined();
  });

  it("allows an authenticated no-Origin native client", async () => {
    expect((await websocketStatus({ token: ACCESS_TOKEN })).status).toBe(101);
  });

  it("closes an authorized WebSocket that sends an oversized inbound frame", async () => {
    const instance = await createApp();
    const address = await instance.listen({ host: "127.0.0.1", port: 0 });
    const socket = new WebSocket(
      `${address.replace(/^http/u, "ws")}/stream`,
      ["coding-lights", `coding-lights.auth.${ACCESS_TOKEN}`],
    );

    const closeCode = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.terminate();
        reject(new Error("oversized WebSocket frame was not rejected"));
      }, 3000);
      socket.once("open", () => {
        socket.send(Buffer.alloc(websocketMaxPayloadBytes + 1, 0x78));
      });
      socket.once("close", (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });

    expect(closeCode).toBe(1009);
  });
});

describe("monitor health degradation", () => {
  it("propagates monitor lane degradation to global_color, health, activity-summary, and WebSocket without silent false green", async () => {
    const instance = await createApp();
    const headers = { authorization: AUTHORIZATION };

    // Start with a running task so the system is green before any monitor lane fails.
    expect((await postEvent(instance, codexEvent({
      project_id: "monitor-health-project",
      project_name: "Monitor Health",
      task_id: "healthy-task",
    }))).statusCode).toBe(200);

    expect((await instance.inject({ method: "GET", url: "/global-color", headers })).json().data.color).toBe("green");
    expect((await instance.inject({ method: "GET", url: "/health", headers })).json().data.status).toBe("running");

    // Auth, Origin, and schema guards on /monitor-health.
    expect((await instance.inject({
      method: "POST", url: "/monitor-health", payload: { lane: "codex", healthy: false },
    })).statusCode).toBe(401);
    expect((await instance.inject({
      method: "POST", url: "/monitor-health",
      headers: { ...headers, origin: "http://127.0.0.1:5173" },
      payload: { lane: "codex", healthy: false },
    })).statusCode).toBe(403);
    for (const invalid of [
      { lane: "unknown-lane", healthy: false },
      { lane: "codex", healthy: "false" },
      { lane: "codex", healthy: false, extra: true },
    ]) {
      expect((await instance.inject({
        method: "POST", url: "/monitor-health", headers, payload: invalid,
      })).statusCode).toBe(400);
    }

    const address = await instance.listen({ host: "127.0.0.1", port: 0 });
    const socket = new WebSocket(
      `${address.replace(/^http/u, "ws")}/stream`,
      ["coding-lights", `coding-lights.auth.${ACCESS_TOKEN}`],
      { headers: { Origin: "tauri://localhost" } },
    );
    const messages: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    socket.on("message", (raw) => {
      messages.push(JSON.parse(raw.toString("utf8")));
    });

    // Degrade codex and claude lanes: running task must turn red and incomplete, not stay false green.
    const degCodex = await instance.inject({
      method: "POST", url: "/monitor-health", headers, payload: { lane: "codex", healthy: false },
    });
    expect(degCodex.statusCode).toBe(200);
    expect(degCodex.json().data).toEqual({
      state_changed: true, degraded_lanes: ["codex"],
    });
    const degClaude = await instance.inject({
      method: "POST", url: "/monitor-health", headers, payload: { lane: "claude", healthy: false },
    });
    expect(degClaude.statusCode).toBe(200);

    const projectsDegraded = (await instance.inject({ method: "GET", url: "/projects", headers })).json();
    expect(projectsDegraded.monitoring_incomplete).toBe(true);
    expect(projectsDegraded.global_color).toBe("red");
    expect((await instance.inject({ method: "GET", url: "/global-color", headers })).json().data.color).toBe("red");
    expect((await instance.inject({ method: "GET", url: "/health", headers })).json().data.status).toBe("degraded");
    expect((await instance.inject({ method: "GET", url: "/activity-summary", headers })).json()).toEqual({
      allGreenRunning: false,
      hasActiveTool: true,
      hasPendingAttention: true,
    });

    // Recovering only one of two degraded lanes must remain degraded.
    const projectsBoth = (await instance.inject({ method: "GET", url: "/projects", headers })).json();
    expect(projectsBoth.monitoring_incomplete).toBe(true);
    expect(projectsBoth.monitoring_reasons).toEqual(["claude", "codex"]);

    const recCodex = await instance.inject({
      method: "POST", url: "/monitor-health", headers, payload: { lane: "codex", healthy: true },
    });
    expect(recCodex.statusCode).toBe(200);
    expect(recCodex.json().data).toEqual({ state_changed: true, degraded_lanes: ["claude"] });
    expect((await instance.inject({ method: "GET", url: "/global-color", headers })).json().data.color).toBe("red");
    const projectsOne = (await instance.inject({ method: "GET", url: "/projects", headers })).json();
    expect(projectsOne.monitoring_reasons).toEqual(["claude"]);

    // Recovering the final degraded lane restores green and running.
    const recClaude = await instance.inject({
      method: "POST", url: "/monitor-health", headers, payload: { lane: "claude", healthy: true },
    });
    expect(recClaude.statusCode).toBe(200);
    expect(recClaude.json().data).toEqual({
      state_changed: true, degraded_lanes: [],
    });
    const projectsRecovered = (await instance.inject({ method: "GET", url: "/projects", headers })).json();
    expect(projectsRecovered.monitoring_incomplete).toBeUndefined();
    expect(projectsRecovered.monitoring_reasons).toBeUndefined();
    expect(projectsRecovered.global_color).toBe("green");
    expect((await instance.inject({ method: "GET", url: "/health", headers })).json().data.status).toBe("running");

    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 2000;
      const timer = setInterval(() => {
        const sawDegraded = messages.some((m) => m.type === "health_updated" && m.status === "degraded")
          && messages.some((m) => m.type === "projects_snapshot" && m.monitoring_incomplete === true && m.global_color === "red");
        const sawRecovered = messages.some((m) => m.type === "health_updated" && m.status === "running")
          && messages.some((m) => m.type === "projects_snapshot" && m.monitoring_incomplete === undefined && m.global_color === "green");
        if ((sawDegraded && sawRecovered) || Date.now() > deadline) {
          clearInterval(timer);
          resolve();
        }
      }, 15);
    });
    expect(messages.filter((m) => m.type === "health_updated" && m.status === "degraded")).toHaveLength(1);
    expect(messages.filter((m) => m.type === "health_updated" && m.status === "running").length).toBeGreaterThanOrEqual(1);
    expect(messages.some((m) => m.type === "projects_snapshot" && m.monitoring_incomplete === true && m.global_color === "red")).toBe(true);
    expect(messages.some((m) => m.type === "projects_snapshot" && m.monitoring_incomplete === undefined && m.global_color === "green")).toBe(true);

    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.close();
    });
  });

  it("marks monitoring degraded when monitor heartbeats go stale and recovers on fresh heartbeat", async () => {
    const instance = await createApp({ timeDerivedSnapshotIntervalMs: 15 });
    const headers = { authorization: AUTHORIZATION };

    expect((await postEvent(instance, codexEvent({
      project_id: "monitor-stale-project",
      project_name: "Monitor Stale",
      task_id: "stale-test-task",
    }))).statusCode).toBe(200);

    runtime().monitorHealth.setStaleThresholdMsForTests(40);
    expect((await instance.inject({
      method: "POST", url: "/monitor-health", headers, payload: { lane: "monitor", healthy: true },
    })).statusCode).toBe(200);
    expect((await instance.inject({ method: "GET", url: "/global-color", headers })).json().data.color).toBe("green");

    const address = await instance.listen({ host: "127.0.0.1", port: 0 });
    const socket = new WebSocket(
      `${address.replace(/^http/u, "ws")}/stream`,
      ["coding-lights", `coding-lights.auth.${ACCESS_TOKEN}`],
      { headers: { Origin: "tauri://localhost" } },
    );
    const messages: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    socket.on("message", (raw) => {
      messages.push(JSON.parse(raw.toString("utf8")));
    });

    // Wait past the 40ms staleness window so the time-derived monitor observes freeze without any POST.
    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 2000;
      const timer = setInterval(() => {
        if (
          messages.some((m) => m.type === "health_updated" && m.status === "degraded")
          && messages.some((m) => m.type === "projects_snapshot" && m.monitoring_incomplete === true && m.global_color === "red")
        ) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          resolve();
        }
      }, 15);
    });
    expect((await instance.inject({ method: "GET", url: "/global-color", headers })).json().data.color).toBe("red");
    expect((await instance.inject({ method: "GET", url: "/projects", headers })).json().monitoring_reasons).toEqual(["monitor"]);
    expect((await instance.inject({ method: "GET", url: "/health", headers })).json().data.status).toBe("degraded");
    expect((await instance.inject({ method: "GET", url: "/activity-summary", headers })).json().hasPendingAttention).toBe(true);
    expect(messages.some((m) => m.type === "health_updated" && m.status === "degraded")).toBe(true);
    expect(messages.some((m) => m.type === "projects_snapshot"
      && m.monitoring_incomplete === true
      && Array.isArray(m.monitoring_reasons)
      && m.monitoring_reasons.includes("monitor")
      && m.global_color === "red")).toBe(true);

    // Fresh heartbeat restores healthy state immediately.
    runtime().monitorHealth.setStaleThresholdMsForTests(60_000);
    expect((await instance.inject({
      method: "POST", url: "/monitor-health", headers, payload: { lane: "monitor", healthy: true },
    })).statusCode).toBe(200);
    expect((await instance.inject({ method: "GET", url: "/global-color", headers })).json().data.color).toBe("green");
    expect((await instance.inject({ method: "GET", url: "/health", headers })).json().data.status).toBe("running");

    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.close();
    });
  });

  it("grants one bounded post-wake staleness grace without masking pre-sleep failures or racing reads", () => {
    const startMs = 1_800_000_000_000;
    runtime().monitorHealth.setStaleThresholdMsForTests(180_000);
    runtime().monitorHealth.observe("monitor", true, startMs);
    for (let offsetMs = 15_000; offsetMs <= 60_000; offsetMs += 15_000) {
      runtime().monitorHealth.observeClock(startMs + offsetMs);
    }
    const wakeMs = startMs + 3_660_000;

    // First post-wake read detects the sleep gap synchronously (no timer race / no red flash).
    expect(runtime().monitorHealth.isDegraded(wakeMs)).toBe(false);
    expect(runtime().monitorHealth.degradedNames(wakeMs)).toEqual([]);
    expect(runtime().monitorHealth.isDegraded(wakeMs + 30_000)).toBe(false);

    // Once the single 75s grace expires without a fresh heartbeat, staleness surfaces cleanly.
    expect(runtime().monitorHealth.isDegraded(wakeMs + 75_001)).toBe(true);
    expect(runtime().monitorHealth.degradedNames(wakeMs + 75_001)).toEqual(["monitor"]);

    // Waking just before the 180s staleness boundary still receives post-wake grace instead of flashing red 2s later.
    runtime().monitorHealth.reset();
    runtime().monitorHealth.setStaleThresholdMsForTests(180_000);
    runtime().monitorHealth.observe("monitor", true, startMs);
    runtime().monitorHealth.observeClock(startMs + 15_000);
    expect(runtime().monitorHealth.isDegraded(startMs + 179_000)).toBe(false);
    expect(runtime().monitorHealth.isDegraded(startMs + 181_000)).toBe(false);
    expect(runtime().monitorHealth.isDegraded(startMs + 179_000 + 75_001)).toBe(true);
    expect(runtime().monitorHealth.degradedNames(startMs + 179_000 + 75_001)).toEqual(["monitor"]);

    // Repeated sleep gaps without a fresh heartbeat must never renew grace.
    const secondWakeMs = startMs + 3_800_000;
    expect(runtime().monitorHealth.isDegraded(secondWakeMs)).toBe(true);
    expect(runtime().monitorHealth.degradedNames(secondWakeMs)).toEqual(["monitor"]);

    // A monitor that went stale while awake BEFORE sleep must stay degraded after wake.
    runtime().monitorHealth.reset();
    runtime().monitorHealth.setStaleThresholdMsForTests(180_000);
    runtime().monitorHealth.observe("monitor", true, startMs);
    for (let offsetMs = 15_000; offsetMs <= 195_000; offsetMs += 15_000) {
      runtime().monitorHealth.observeClock(startMs + offsetMs);
    }
    expect(runtime().monitorHealth.isDegraded(startMs + 195_000)).toBe(true);
    expect(runtime().monitorHealth.isDegraded(startMs + 3_795_000)).toBe(true);
    expect(runtime().monitorHealth.degradedNames(startMs + 3_795_000)).toEqual(["monitor"]);

    // Explicitly degraded lanes are never hidden by wake grace.
    runtime().monitorHealth.reset();
    runtime().monitorHealth.setStaleThresholdMsForTests(180_000);
    runtime().monitorHealth.observe("monitor", true, startMs);
    runtime().monitorHealth.observe("claude", false, startMs + 10_000);
    expect(runtime().monitorHealth.isDegraded(startMs + 3_610_000)).toBe(true);
    expect(runtime().monitorHealth.degradedNames(startMs + 3_610_000)).toEqual(["claude"]);
  });
});
