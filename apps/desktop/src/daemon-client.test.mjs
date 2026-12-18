import { decodeDesktopProjectsResponse, listToolDescriptors } from "@coding-lights/shared";
import assert from "node:assert/strict";
import test from "node:test";

import {
  bindDaemonWebSocket,
  createCoalescedRequestCoordinator,
  createDaemonClient,
  createSnapshotRecovery,
  createWebSocketReconnectBackoff,
  daemonEndpoints,
  daemonRequestUrl,
  daemonWebSocketUrl,
  decodeDaemonWebSocketMessage,
  INVALID_DAEMON_FRAME_NOTICE,
  recoverDaemonTransport,
  websocketReconnectDelayMs,
} from "./daemon-client.ts";
import { createDaemonTransportAuthority, classifyWebSocketHealthMessage } from "./daemon-health.ts";

const TOKEN_ONE = "A".repeat(43);
const TOKEN_TWO = "B".repeat(43);

const envelope = {tools: listToolDescriptors(), global_color: "green"};
const wireTask = {
  opaque_jump_handle: "a".repeat(64), row_kind: "session",
  task_id: "task", project_id: "project", agent: "codex-desktop", source: "codex-desktop-adapter",
  platform: "macos", current_status: "working", current_color: "green", generation: "a".repeat(32),
};
const wireProject = {
  project_id: "project", project_name: "Fixture", current_status: "working", current_color: "green", tasks: [wireTask],
};
const runningHealth = { type: "health_updated", status: "running", state_store: "memory" };

test("desktop REST, snapshot and delta reject reconciliation fields and malformed tasks identically", () => {
  const base = { ...envelope, ok: true, daemon_epoch: "a".repeat(32), revision: 2, quotas: [], global_color: "green" };
  for (const extra of [{}, { codex_hook_session: true }, { codex_process_instance: "42:1796365586180" },
    { unexpected: "field" }, { current_color: "blue" }, { project_id: "other" }]) {
    const project = { ...wireProject, tasks: [{ ...wireTask, ...extra }] };
    const allowed = Object.keys(extra).length === 0;
    assert.equal(Boolean(decodeDesktopProjectsResponse({ ...base, data: [project] })), allowed);
    assert.equal(Boolean(decodeDaemonWebSocketMessage(JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [project] }))), allowed);
    const delta = { project_id: project.project_id, project_name: project.project_name,
      status: project.current_status, color: project.current_color, tasks: project.tasks };
    assert.equal(decodeDaemonWebSocketMessage(JSON.stringify({type: "project_status_updated", project: delta})), null);
  }
});

test("decodes every existing daemon message shape including nested task identity", () => {
  const messages = [
    runningHealth, { ...runningHealth, status: "degraded" },
    { type: "projects_snapshot", ...envelope, projects: [wireProject] },
    { type: "global_status_updated", global_color: "yellow" },
    { type: "project_status_updated", project: { project_id: "project", project_name: "Fixture", status: "working", color: "green", completed: true } },
  ];
  for (const message of messages) assert.deepEqual(decodeDaemonWebSocketMessage(JSON.stringify(message)), message);
});

const invalidFrames = [
  new Uint8Array([1]), new ArrayBuffer(1), null, "{", "null", "[]", "1",
  JSON.stringify({ type: "unrecognized", payload: "must-not-reflect" }),
  JSON.stringify({ type: "global_status_updated", global_color: "blue" }),
  JSON.stringify({ type: "global_status_updated", global_color: "green", raw: "must-not-reflect" }),
  JSON.stringify({ ...runningHealth, status: "unknown" }),
  JSON.stringify({ ...runningHealth, state_store: "database" }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: {} }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, tasks: null }] }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, project_name: 1 }] }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, quota_source: "codex_settings", quota_status: "quota_unknown" }] }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, quota_status: "quota_blocked" }] }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, quota_source: "codex_settings", quota_message: "Codex 额度已用尽" }] }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, tasks: [{ ...wireTask, project_id: "other" }] }] }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, tasks: [{ ...wireTask, generation: false }] }] }),
  JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [{ ...wireProject, tasks: [{ ...wireTask, cwd: {} }] }] }),
  JSON.stringify({ type: "project_status_updated", project: { project_id: "project", project_name: "Fixture", status: "working", color: "green", completed: "yes" } }),
];

function fakeSocket() {
  return { closes: 0, close() { this.closes += 1; this.onclose?.({}); } };
}

test("invalid after valid changes no product state, emits one fixed notice and closes once", () => {
  for (const invalid of invalidFrames) {
    const socket = fakeSocket();
    const received = [];
    const notices = [];
    let closures = 0;
    let connected = true;
    bindDaemonWebSocket(socket, {
      isCurrent: () => true, onOpen() {}, onMessage: (message) => received.push(message),
      onInvalid: (notice) => { notices.push(notice); connected = false; }, onClose: () => { closures += 1; },
    });
    socket.onmessage({ data: JSON.stringify(runningHealth) });
    socket.onmessage({ data: invalid });
    socket.onmessage({ data: invalid });
    socket.onerror({});
    socket.onclose({});
    socket.onmessage({ data: JSON.stringify(runningHealth) });
    assert.deepEqual(received, [runningHealth]);
    assert.deepEqual(notices, [INVALID_DAEMON_FRAME_NOTICE]);
    assert.equal(connected, false);
    assert.equal(socket.closes, 1);
    assert.equal(closures, 1);
  }
});

test("old socket and old generation handlers cannot affect a replacement", () => {
  const old = fakeSocket();
  const replacement = fakeSocket();
  let current = old;
  let generation = 1;
  let effects = 0;
  bindDaemonWebSocket(old, {
    isCurrent: () => current === old && generation === 1,
    onOpen: () => { effects += 1; }, onMessage: () => { effects += 1; },
    onInvalid: () => { effects += 1; }, onClose: () => { effects += 1; },
  });
  for (const replace of [() => { current = replacement; }, () => { current = old; generation = 2; }]) {
    replace();
    old.onopen({}); old.onmessage({ data: "{" }); old.onerror({}); old.onclose({});
    assert.equal(effects, 0);
    assert.equal(old.closes, 0);
    assert.equal(replacement.closes, 0);
  }
});

test("invalid connection runs actual REST authority/coordinator/backoff recovery with one timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const authority = createDaemonTransportAuthority();
  const requests = createCoalescedRequestCoordinator(10);
  const backoff = createWebSocketReconnectBackoff();
  const reconnectTimer = { current: null };
  let connected = false;
  let notice = null;
  let projects = [wireProject];
  let current;
  let generation = 1;
  let restMode = "timeout";
  let restCalls = 0;
  let reconnectCalls = 0;
  const settle = async () => { for (let index = 0; index < 12; index += 1) await Promise.resolve(); };
  async function refresh() {
    const requestGeneration = authority.beginRest();
    try {
      const result = await requests.run((signal) => {
        restCalls += 1;
        if (restMode === "failure") return Promise.reject(new Error("synthetic REST failure"));
        if (restMode === "ready") return Promise.resolve([wireProject]);
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("synthetic REST timeout")), { once: true }));
      });
      if (!authority.shouldApplyRest(requestGeneration)) return;
      projects = result; connected = true; notice = null;
    } catch {
      if (authority.shouldApplyRest(requestGeneration)) connected = false;
    }
  }
  function attach() {
    const socket = fakeSocket();
    current = socket;
    const ownGeneration = generation;
    bindDaemonWebSocket(socket, {
      isCurrent: () => current === socket && generation === ownGeneration,
      onOpen: () => { authority.webSocketOpened(); requests.abort(); },
      onMessage: (message) => {
        const health = classifyWebSocketHealthMessage(message);
        if (health !== undefined) { authority.webSocketHealthUpdated(); requests.abort(); connected = health; if (health) notice = null; }
        if (message.type === "projects_snapshot") projects = message.projects;
      },
      onInvalid: (value) => { notice = value; connected = false; },
      onClose: () => {
        current = null;
        recoverDaemonTransport({
          markDisconnected: () => { connected = false; }, authority, requests, resetAccessToken() {}, refresh,
          reconnect: () => { reconnectCalls += 1; attach(); }, reconnectTimer, backoff,
        });
      },
    });
    socket.onopen({});
    return socket;
  }
  const old = attach();
  old.onmessage({ data: JSON.stringify(runningHealth) });
  assert.equal(connected, true);
  old.onmessage({ data: "{" });
  old.onmessage({ data: "{" }); old.onerror({}); old.onclose({});
  assert.equal(connected, false);
  assert.equal(notice, INVALID_DAEMON_FRAME_NOTICE);
  assert.deepEqual(projects, [wireProject]);
  assert.equal(restCalls, 1);
  assert.equal(backoff.failureCount(), 1);
  t.mock.timers.tick(10); await settle();
  assert.equal(connected, false);
  restMode = "failure"; await refresh();
  assert.equal(connected, false);
  restMode = "ready"; await refresh();
  assert.equal(connected, true);
  assert.equal(notice, null);
  t.mock.timers.tick(2_990); await settle();
  assert.equal(reconnectCalls, 1);
  assert.equal(reconnectTimer.current, null);
  old.onmessage({ data: "{" }); old.onerror({});
  assert.equal(reconnectCalls, 1);
  current.onmessage({ data: JSON.stringify(runningHealth) });
  assert.equal(connected, true);
  assert.equal(notice, null);
  generation += 1;
  current.onmessage({ data: "{" });
  assert.equal(connected, true);
  requests.abort();
});

function testClient(overrides = {}) {
  return createDaemonClient({
    ...daemonEndpoints(),
    isDesktopRuntime: () => true,
    readAccessToken: async () => TOKEN_ONE,
    fetch: async () => new Response(null, { status: 200 }),
    createWebSocket: () => ({}),
    ...overrides,
  });
}

test("does not fetch outside Tauri or when the access token is unavailable", async (t) => {
  await t.test("plain browser runtime", async () => {
    let fetchCalls = 0;
    let tokenReads = 0;
    const client = testClient({
      isDesktopRuntime: () => false,
      readAccessToken: async () => {
        tokenReads += 1;
        return TOKEN_ONE;
      },
      fetch: async () => {
        fetchCalls += 1;
        return new Response();
      },
    });

    await assert.rejects(client.fetch("/projects"), /desktop runtime/);
    assert.equal(tokenReads, 0);
    assert.equal(fetchCalls, 0);
  });

  await t.test("invalid token", async () => {
    let fetchCalls = 0;
    const client = testClient({
      readAccessToken: async () => "invalid",
      fetch: async () => {
        fetchCalls += 1;
        return new Response();
      },
    });

    await assert.rejects(client.fetch("/projects"), /token is unavailable/);
    assert.equal(fetchCalls, 0);
  });
});

test("refreshes the access token and retries only once after 401", async () => {
  let tokenReads = 0;
  const requests = [];
  const client = testClient({
    readAccessToken: async () => {
      tokenReads += 1;
      return tokenReads === 1 ? TOKEN_ONE : TOKEN_TWO;
    },
    fetch: async (url, init) => {
      requests.push({
        url,
        authorization: new Headers(init.headers).get("Authorization"),
        redirect: init.redirect,
      });
      return new Response(null, { status: 401 });
    },
  });

  const response = await client.fetch("/projects");

  assert.equal(response.status, 401);
  assert.equal(tokenReads, 2);
  assert.deepEqual(requests, [
    {
      url: "http://127.0.0.1:18765/projects",
      authorization: `Bearer ${TOKEN_ONE}`,
      redirect: "error",
    },
    {
      url: "http://127.0.0.1:18765/projects",
      authorization: `Bearer ${TOKEN_TWO}`,
      redirect: "error",
    },
  ]);
});

test("does not let an obsolete in-flight token read repopulate cache or open a socket", async () => {
  const resolvers = [];
  const socketProtocols = [];
  const client = testClient({
    readAccessToken: () => new Promise((resolve) => resolvers.push(resolve)),
    createWebSocket: (_url, protocols) => {
      socketProtocols.push(protocols);
      return {};
    },
  });

  const obsolete = client.openWebSocket();
  const obsoleteRejected = assert.rejects(obsolete, /token is unavailable/);
  await Promise.resolve();
  client.resetAccessToken();
  const current = client.openWebSocket();
  await Promise.resolve();
  assert.equal(resolvers.length, 2);

  resolvers[1](TOKEN_TWO);
  await current;
  assert.equal(socketProtocols.length, 1);

  resolvers[0](TOKEN_ONE);
  await obsoleteRejected;
  await client.openWebSocket();
  assert.equal(resolvers.length, 2);
  assert.deepEqual(socketProtocols, [
    ["coding-lights", `coding-lights.auth.${TOKEN_TWO}`],
    ["coding-lights", `coding-lights.auth.${TOKEN_TWO}`],
  ]);
});

test("does not let a reset cached credential create a physical request or socket", async () => {
  let tokenReads = 0;
  const fetchTokens = [];
  const socketTokens = [];
  const client = testClient({
    readAccessToken: async () => {
      tokenReads += 1;
      return tokenReads === 1 ? TOKEN_ONE : TOKEN_TWO;
    },
    fetch: async (_url, init) => {
      fetchTokens.push(new Headers(init.headers).get("Authorization"));
      return new Response(null, { status: 200 });
    },
    createWebSocket: (_url, protocols) => {
      socketTokens.push(protocols[1]);
      return {};
    },
  });

  await client.openWebSocket();
  assert.deepEqual(socketTokens, [`coding-lights.auth.${TOKEN_ONE}`]);

  const obsoleteFetch = client.fetch("/projects");
  const obsoleteSocket = client.openWebSocket();
  client.resetAccessToken();

  await assert.rejects(obsoleteFetch, /token is unavailable/);
  await assert.rejects(obsoleteSocket, /token is unavailable/);
  assert.deepEqual(fetchTokens, []);
  assert.deepEqual(socketTokens, [`coding-lights.auth.${TOKEN_ONE}`]);

  await client.fetch("/projects");
  await client.openWebSocket();
  assert.equal(tokenReads, 2);
  assert.deepEqual(fetchTokens, [`Bearer ${TOKEN_TWO}`]);
  assert.deepEqual(socketTokens, [
    `coding-lights.auth.${TOKEN_ONE}`,
    `coding-lights.auth.${TOKEN_TWO}`,
  ]);
});

test("rejects unsafe daemon request targets before reading the token", async () => {
  let tokenReads = 0;
  let fetchCalls = 0;
  const client = testClient({
    readAccessToken: async () => {
      tokenReads += 1;
      return TOKEN_ONE;
    },
    fetch: async () => {
      fetchCalls += 1;
      return new Response();
    },
  });

  for (const path of [
    "@attacker.invalid/event",
    "//attacker.invalid/event",
    "http://attacker.invalid/event",
    "/events",
    "/projects?next=remote", "/projects?cursor=-1", "/projects?limit=65", "/projects?limit=0",
    "/projects?revision=2&revision=2", "/projects?cursor=0#extra", "/event?limit=2",
    "/projects?limit=1&", "/projects?cursor=9007199254740992", "/projects?limit=%31",

  ]) {
    await assert.rejects(client.fetch(path), /allowed loopback endpoint/);
  }
  assert.equal(tokenReads, 0);
  assert.equal(fetchCalls, 0);

  assert.equal(daemonRequestUrl("http://127.0.0.1:8765", "/event"), "http://127.0.0.1:8765/event");
  assert.throws(() => daemonRequestUrl("http://attacker.invalid:8765", "/event"), /allowed loopback endpoint/);
});

test("puts the WebSocket token only in protocols and keeps the public protocol first", async () => {
  let socketArguments;
  const endpoints = daemonEndpoints("18765");
  const client = testClient({
    ...endpoints,
    createWebSocket: (url, protocols) => {
      socketArguments = { url, protocols };
      return {};
    },
  });

  await client.openWebSocket();

  assert.deepEqual(socketArguments, {
    url: "ws://127.0.0.1:18765/stream",
    protocols: ["coding-lights", `coding-lights.auth.${TOKEN_ONE}`],
  });
  assert.equal(socketArguments.url.includes(TOKEN_ONE), false);
  assert.equal(socketArguments.protocols[0], "coding-lights");
});

test("rejects unsafe WebSocket targets before reading the token", async () => {
  let tokenReads = 0;
  let socketCalls = 0;
  const client = testClient({
    webSocketUrl: "ws://127.0.0.1:8765@attacker.invalid/stream",
    readAccessToken: async () => {
      tokenReads += 1;
      return TOKEN_ONE;
    },
    createWebSocket: () => {
      socketCalls += 1;
      return {};
    },
  });

  await assert.rejects(client.openWebSocket(), /loopback stream endpoint/);
  assert.equal(tokenReads, 0);
  assert.equal(socketCalls, 0);
  assert.equal(daemonWebSocketUrl("ws://localhost:8765/stream"), "ws://localhost:8765/stream");
});

test("uses an isolated valid daemon port and otherwise keeps the source default", () => {
  assert.deepEqual(daemonEndpoints("18765"), {
    baseUrl: "http://127.0.0.1:18765",
    webSocketUrl: "ws://127.0.0.1:18765/stream",
  });
  assert.deepEqual(daemonEndpoints(), {
    baseUrl: "http://127.0.0.1:18765",
    webSocketUrl: "ws://127.0.0.1:18765/stream",
  });
  assert.deepEqual(daemonEndpoints("8765"), {
    baseUrl: "http://127.0.0.1:8765",
    webSocketUrl: "ws://127.0.0.1:8765/stream",
  });
  assert.deepEqual(daemonEndpoints("not-a-port"), daemonEndpoints());
  assert.deepEqual(daemonEndpoints("65536"), daemonEndpoints());
});

test("backs WebSocket reconnects off and resets only after a stable connection", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 99].map((attempt) => websocketReconnectDelayMs(attempt)),
    [3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000],
  );
  assert.equal(websocketReconnectDelayMs(1), 3_000);
  assert.equal(websocketReconnectDelayMs(10_000), 60_000);

  const backoff = createWebSocketReconnectBackoff();
  assert.deepEqual(
    [backoff.nextDelayMs(), backoff.nextDelayMs(), backoff.nextDelayMs()],
    [3_000, 6_000, 12_000],
  );
  assert.equal(backoff.failureCount(), 3);
  backoff.markStable();
  assert.equal(backoff.failureCount(), 0);
  assert.equal(backoff.nextDelayMs(), 3_000);
  backoff.reset();
  assert.equal(backoff.failureCount(), 0);
});

test("coalesces daemon refreshes, aborts them at the deadline, and recovers after settlement", async () => {
  const coordinator = createCoalescedRequestCoordinator(20);
  let calls = 0;
  let release;
  const firstRequest = (signal) => {
    calls += 1;
    return new Promise((resolve, reject) => {
      release = resolve;
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  };

  const first = coordinator.run(firstRequest);
  const duplicate = coordinator.run(firstRequest);
  assert.equal(first, duplicate);
  assert.equal(calls, 1);
  release("ready");
  assert.equal(await first, "ready");

  assert.equal(await coordinator.run(async () => {
    calls += 1;
    return "recovered";
  }), "recovered");
  assert.equal(calls, 2);

  await assert.rejects(
    coordinator.run((signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    })),
    (error) => error?.name === "AbortError",
  );

  const manuallyAborted = coordinator.run((signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  coordinator.abort();
  assert.equal(await coordinator.run(async () => "replacement"), "replacement");
  await assert.rejects(manuallyAborted, (error) => error?.name === "AbortError");
});

test("conversation metadata is bounded display data for session rows", () => {
  const decode = (conversation, extra) => decodeDaemonWebSocketMessage(JSON.stringify({
    type: "projects_snapshot", ...envelope, projects: [{...wireProject, tasks: [{...wireTask, conversation, ...extra}]}],
  }));
  const metadata = {id: "child", parent_id: "parent", relation: "fork", title: "Fixture"};
  assert.ok(decode(metadata));
  for (const extra of [{row_kind: "host_presence"}, {terminal_tty: "ttys001"}, {claude_desktop_session_id: "private"}]) {
    assert.equal(decode(metadata, extra), null);
  }
  for (const fields of [{body: "private"}, {id: ""}, {title: "x".repeat(129)}, {title: "x\nline"},
    {parent_id: "child"}, {relation: ["fork"]}, {parent_id: undefined}, {relation: undefined}]) {
    assert.equal(decode({...metadata, ...fields}), null);
  }
});

test('strict task decoder validates optional delegated_agents list',()=>{
 const frame=t=>JSON.stringify({type:'projects_snapshot',...envelope,projects:[{...wireProject,tasks:[t]}]});
 assert.ok(decodeDaemonWebSocketMessage(frame({...wireTask,delegated_agents:['codex-desktop']})));
 assert.ok(decodeDaemonWebSocketMessage(frame({...wireTask,delegated_agents:['claude-code','codex-desktop']})));
 for(const delegated_agents of [
  [],
  ['unknown'],
  ['codex-desktop','codex-desktop'],
  'codex-desktop',
  ['claude-code','codex-desktop','cursor','antigravity','extra'],
 ]) {
  assert.equal(decodeDaemonWebSocketMessage(frame({...wireTask,delegated_agents})),null);
 }
});

test("a desktop without the daemon extension installed decodes its task, state and delegated badge", () => {
  const tool = {...envelope.tools[0], id: "remote-fixture", aliases: [], display_name: "Fixture"};
  assert.ok(!listToolDescriptors().some(registered => registered.id === tool.id));
  const tools = [...envelope.tools, tool];
  const project = {...wireProject, tasks: [{...wireTask, agent: tool.id}, {...wireTask, task_id: "parent", delegated_agents: [tool.id]}]};
  const common = {...envelope, tools, tool_states: [{agent: tool.id, dismissed: true}], daemon_epoch: "a".repeat(32), revision: 1};
  assert.ok(decodeDesktopProjectsResponse({ok: true, ...common, quotas: [], data: [project]}));
  assert.ok(decodeDaemonWebSocketMessage(JSON.stringify({type: "projects_snapshot", ...common, projects: [project]})));
});

test("REST and WS reject invalid or conflicting tool descriptors and unbound IDs", () => {
  for (const tools of [undefined, {}, [envelope.tools[0], envelope.tools[0]], [{...envelope.tools[0], thread_kind: "other"}],
    [{...envelope.tools[0], thread_kind: "会话"}],
    [{...envelope.tools[0], aliases: [envelope.tools[0].id]}], [], [{...envelope.tools[0], rail_label: []}]]) {
    const fields = {...envelope, tools};
    assert.equal(decodeDaemonWebSocketMessage(JSON.stringify({type: "projects_snapshot", ...fields, projects: [wireProject]})), null);
    assert.equal(decodeDesktopProjectsResponse({ok: true, ...fields, quotas: [], data: [wireProject], revision: 1,
      daemon_epoch: "a".repeat(32)}), null);
  }
});

test("accepts a quota-only snapshot and rejects duplicate platforms or contradictory colors", () => {
  const quota = {platform: "claude-code", status: "quota_limited", windows: [{key: "five_hour", remaining_percent: 0.4}]};
  const frame = quotas => JSON.stringify({type: "projects_snapshot", ...envelope, projects: [], quotas});
  assert.deepEqual(decodeDaemonWebSocketMessage(frame([quota])).quotas, [quota]);
  for (const invalid of [[quota, quota], [{...quota, status: "quota_blocked"}], [{...quota, extra: true}]]) {
    assert.equal(decodeDaemonWebSocketMessage(frame(invalid)), null);
  }
});

test("stale notices share one live socket read, and a later full frame or reconnect fences off old pages", async () => {
  const pending = [];
  const commits = [];
  const sync = createSnapshotRecovery(signal => new Promise(resolve => pending.push({ signal, resolve })),
    snapshot => commits.push(snapshot.revision), () => assert.fail("unexpected sync failure"));
  const socket = fakeSocket();
  const version = revision => ({ daemon_epoch: "a".repeat(32), revision });
  bindDaemonWebSocket(socket, {
    isCurrent: () => true, onOpen() {}, onInvalid: () => assert.fail("invalid frame"),
    onMessage(msg) {
      if (msg.type === "snapshot_stale") sync.stale(msg);
      if (msg.type === "projects_snapshot" && sync.acceptFull(msg.daemon_epoch, msg.revision)) commits.push(msg.revision);
    },
    onClose: () => sync.reset(),
  });
  const notify = revision => socket.onmessage({ data: JSON.stringify({ type: "snapshot_stale", ...version(revision) }) });
  const finish = (i, revision) => pending[i].resolve({ connected: true, snapshot: { ...version(revision), data: [] } });
  notify(1);
  notify(2);
  assert.equal(pending.length, 1);
  assert.deepEqual(commits, []);
  finish(0, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commits, [2]);
  notify(2);
  socket.onmessage({ data: JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [], ...version(1) }) });
  assert.equal(pending.length, 1);
  assert.deepEqual(commits, [2]);
  notify(3);
  socket.onmessage({ data: JSON.stringify({ type: "projects_snapshot", ...envelope, projects: [], ...version(4) }) });
  assert.equal(pending[1].signal.aborted, true);
  finish(1, 3);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commits, [2, 4]);
  assert.equal(socket.closes, 0);
  notify(5);
  socket.close();
  assert.equal(pending[2].signal.aborted, true);
  finish(2, 5);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commits, [2, 4]);
});

test("manual sync reads while the stream is open without undoing a newer update", async () => {
  const epoch = "a".repeat(32);
  const snapshot = revision => ({daemon_epoch: epoch, revision});
  const pending = [];
  const commits = [];
  const recovery = createSnapshotRecovery(() => new Promise(resolve => pending.push(resolve)),
    value => commits.push(value.revision), () => assert.fail("unexpected retry"));
  recovery.acceptFull(epoch, 3);
  const first = recovery.refresh();
  pending[0]({connected: true, snapshot: snapshot(4)});
  await first;
  assert.deepEqual(commits, [4]);
  const next = recovery.refresh();
  recovery.acceptFull(epoch, 6);
  pending[1]({connected: true, snapshot: snapshot(5)});
  await next;
  assert.deepEqual(commits, [4]);
  assert.equal(recovery.acceptFull(epoch, 5), false);
  recovery.reset();
});

test("an incomplete desktop snapshot cannot advertise green over REST or WebSocket", () => {
  for (const global_color of ["red", "green"]) {
    const fields = { ...envelope, daemon_epoch: "a".repeat(32), revision: 2, quotas: [], global_color, monitoring_incomplete: true };
    const expected = global_color === "red";
    assert.equal(Boolean(decodeDesktopProjectsResponse({ ...fields, ok: true, data: [] })), expected);
    const message = JSON.stringify({ type: "projects_snapshot", ...fields, projects: [] });
    assert.equal(Boolean(decodeDaemonWebSocketMessage(message)), expected);
  }
});

test("monitoring_reasons requires monitoring_incomplete and only accepts capacity, monitor, or declared tools", () => {
  const base = { ...envelope, daemon_epoch: "a".repeat(32), revision: 2, quotas: [], global_color: "red", monitoring_incomplete: true };
  for (const reasons of [["capacity"], ["monitor"], ["claude", "codex"], ["grok-build", "antigravity", "capacity"]]) {
    assert.deepEqual(
      decodeDesktopProjectsResponse({ ...base, ok: true, data: [], monitoring_reasons: reasons })?.monitoring_reasons,
      reasons,
    );
    const ws = decodeDaemonWebSocketMessage(JSON.stringify({ type: "projects_snapshot", ...base, projects: [], monitoring_reasons: reasons }));
    assert.deepEqual(ws?.type === "projects_snapshot" ? ws.monitoring_reasons : null, reasons);
  }
  for (const invalid of [
    { ...base, monitoring_reasons: [] },
    { ...base, monitoring_reasons: ["claude", "claude"] },
    { ...base, monitoring_reasons: ["unknown-tool"] },
    { ...envelope, daemon_epoch: "a".repeat(32), revision: 2, quotas: [], global_color: "green", monitoring_reasons: ["claude"] },
  ]) {
    assert.equal(decodeDesktopProjectsResponse({ ...invalid, ok: true, data: [] }), null);
    assert.equal(decodeDaemonWebSocketMessage(JSON.stringify({ type: "projects_snapshot", ...invalid, projects: [] })), null);
  }
});
