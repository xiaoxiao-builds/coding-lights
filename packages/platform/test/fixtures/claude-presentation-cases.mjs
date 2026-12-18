import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, open, opendir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createClaudePresentationPublisher,
  readCurrentClaudeSessionObservations,
  readCurrentPresentations,
} from "../../src/macos/claude-conversation-metadata.mjs";
import { createMacosClaudeTransport, taskKey } from "../../src/macos/claude-watcher-transport.mjs";

const CURRENT = "local_11111111-1111-1111-1111-111111111111";
const PARENT = "local_22222222-2222-2222-2222-222222222222";
const OTHER = "local_33333333-3333-3333-3333-333333333333";
const GENERATION = "a".repeat(32);

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "lights-claude-presentation-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = await realpath(base);
  const first = path.join(root, "a".repeat(24));
  const second = path.join(root, "b".repeat(24), "c".repeat(24));
  await mkdir(first);
  await mkdir(second, { recursive: true });
  function write(scope, id, values) {
    return writeFile(path.join(scope, `${id}.json`), JSON.stringify({ sessionId: id, ...values }));
  }
  return { root, first, second, write };
}

test("selected Claude display decodes the exact session, direct same-scope parent and no private values", async (t) => {
  const { root, first, second, write } = await fixture(t);
  await write(first, CURRENT, { title: "  Cafe\u0301", spawnedFrom: { sessionId: PARENT.substring(6), sideSession: true,
    handOff: true, body: "SYNTHETIC_PRIVATE_SENTINEL" }, transcript: ["SYNTHETIC_PRIVATE_SENTINEL"] });
  await write(first, PARENT, { title: "😀".repeat(70), forkedFromSessionId: OTHER });
  await write(first, OTHER, { title: "SYNTHETIC_PRIVATE_OTHER" });
  await write(second, PARENT, { title: "SYNTHETIC_PRIVATE_CROSS_SCOPE" });
  const decoded = [];
  async function read() {
    return (await readCurrentPresentations(new Set([CURRENT]), {
      root,
      decode(raw, kind) {
        if (kind === "value") decoded.push(raw);
        return JSON.parse(raw);
      },
    })).get(CURRENT);
  }
  assert.deepEqual(await read(), { id: CURRENT, title: "Café", parent_id: PARENT,
    parent_title: "😀".repeat(64), relation: "handoff" });
  assert.equal(decoded.some((value) => value.includes("SYNTHETIC_PRIVATE")), false);

  await write(first, CURRENT, { title: "Independent", lineageDetached: {},
    spawnedFrom: { sessionId: PARENT, sideSession: true } });
  assert.deepEqual(await read(), { id: CURRENT, title: "Independent" });
  await rm(path.join(first, `${PARENT}.json`));
  await symlink(path.join(second, `${PARENT}.json`), path.join(first, `${PARENT}.json`));
  await write(first, CURRENT, { title: "Current", forkedFromSessionId: PARENT });
  assert.deepEqual(await read(), { id: CURRENT, title: "Current" });

  await write(second, CURRENT, { title: "Duplicate" });
  decoded.length = 0;
  assert.equal(await read(), null);
  assert.deepEqual(decoded, []);
});

test("presentation reads only valid opt-in current desktop tasks and posts generation-only metadata CAS", async (t) => {
  const { root, first, write } = await fixture(t);
  await write(first, CURRENT, { title: "Fixture" });
  const config = path.join(root, "runtime.json");
  const env = { CODING_LIGHT_RUNTIME_CONFIG_FILE: config };
  const emitted = [];
  const decoded = [];
  const transport = { async postEvent(event) { emitted.push(event); return true; } };
  const publish = createClaudePresentationPublisher({ env, root, transport, decode(raw) {
    decoded.push(raw);
    return JSON.parse(raw);
  } });
  const task = { agent: "claude-code", platform: "macos", project_id: "fixture", task_id: "current",
    _host_session_id: CURRENT, _client_surface: "desktop", _generation: GENERATION };
  const tasks = new Map([[taskKey(task), task]]);
  const before = { id: CURRENT, title: "Previous" };
  await writeFile(config, '{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}', { mode: 0o600 });
  await chmod(config, 0o644);
  await publish({ tasks, retiring: new Set() });
  assert.deepEqual(decoded, []);
  assert.deepEqual(emitted, []);

  await chmod(config, 0o600);
  await publish({ tasks, retiring: new Set([taskKey(task)]) });
  assert.deepEqual(decoded, []);
  await publish({ tasks, retiring: new Set() });
  assert.deepEqual(emitted, [{
    agent: "claude-code", platform: "macos", client_surface: "desktop", project_id: "fixture",
    task_id: "current", claude_desktop_session_id: CURRENT, expected_generation: GENERATION,
    status: "metadata", source: "claude_desktop_metadata", conversation: { id: CURRENT, title: "Fixture" },
  }]);

  tasks.set(taskKey(task), { ...task, _conversation: before });
  await writeFile(config, '{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":false}}');
  const after = decoded.length;
  await publish({ tasks, retiring: new Map() });
  assert.equal(decoded.length, after);
  assert.equal(emitted.length, 2);
  assert.equal(emitted.at(-1).conversation, null);
  assert.equal(emitted.at(-1).expected_generation, GENERATION);

  const abort = new AbortController();
  abort.abort();
  await publish({ tasks, retiring: new Set(), signal: abort.signal });
  assert.equal(emitted.length, 2);
});

test("presentation fails closed on a fixture scope or file replacement before reading any bytes", async (t) => {
  const { root, first, second, write } = await fixture(t);
  await write(first, CURRENT, { title: "First scope" });
  await write(second, CURRENT, { title: "Synthetic other scope" });
  let readCalls = 0;
  let unexpectedEntries = 0;
  const scoped = await readCurrentPresentations(new Set([CURRENT]), {
    root,
    async openDirectory(dir, options) {
      if (dir === first) {
        await rename(first, path.join(root, "moved-scope"));
        await symlink(second, first);
        const rebound = await opendir(dir, options);
        return {
          close: () => rebound.close(),
          [Symbol.asyncIterator]() {
            unexpectedEntries++;
            return rebound[Symbol.asyncIterator]();
          },
        };
      }
      return opendir(dir, options);
    },
    openFile() { readCalls++; throw new Error("file open must be unreachable"); },
  });
  assert.equal(scoped.get(CURRENT), null);
  assert.equal(readCalls, 0);
  assert.equal(unexpectedEntries, 0);

  await rm(first);
  const leaf = path.join(second, `${CURRENT}.json`);
  const replaced = await readCurrentPresentations(new Set([CURRENT]), {
    root,
    async openFile(filename, flags) {
      assert.equal(filename, leaf);
      await rename(leaf, path.join(second, "moved.json"));
      await write(second, CURRENT, { title: "Synthetic replaced leaf" });
      const handle = await open(filename, flags);
      return {
        stat: (...args) => handle.stat(...args),
        close: () => handle.close(),
        read() { readCalls++; throw new Error("replacement bytes must be unreachable"); },
      };
    },
  });
  assert.equal(replaced.get(CURRENT), null);
  assert.equal(readCalls, 0);
});

test("presentation bounds exact current IDs and caps independent metadata CAS attempts", async (t) => {
  const { root, first, write } = await fixture(t);
  let decodeCount = 0;
  await write(first, CURRENT, { title: "Too large", body: "x".repeat(256 * 1024) });
  const decode = (raw) => { decodeCount++; return JSON.parse(raw); };
  assert.equal((await readCurrentPresentations(new Set([CURRENT]), { root, decode })).get(CURRENT), null);
  assert.equal(decodeCount, 0);
  const tooMany = new Set(Array.from({ length: 33 }, (_, index) =>
    `local_00000000-0000-0000-0000-${String(index).padStart(12, "0")}`));
  assert.equal((await readCurrentPresentations(tooMany, { root, decode })).size, 0);
  assert.equal(decodeCount, 0);

  const task = { agent: "claude-code", platform: "macos", project_id: "fixture", _host_session_id: CURRENT,
    _client_surface: "desktop", _generation: GENERATION, _conversation: { id: CURRENT, title: "Withdraw" } };
  const tasks = new Map(Array.from({ length: 10 }, (_, index) => {
    const entry = { ...task, task_id: `fixture-${index}` };
    return [taskKey(entry), entry];
  }));
  const posted = [];
  await createClaudePresentationPublisher({ root, env: {}, readRuntimeConfig: async () => null,
    transport: { async postEvent(event) { posted.push(event); return false; } },
  })({ tasks, retiring: new Set() });
  assert.equal(posted.length, 8);
  assert(posted.every((event) => event.conversation === null && event.expected_generation === GENERATION));
});

test("Claude Desktop focus confirms the exact current completion through the real transport", async t => {
  const { root, first, write } = await fixture(t);
  const updated = Date.now() - 60_000;
  const task = {
    project_id: "fixture", task_id: "current", agent: "claude-code", platform: "macos",
    current_status: "waiting_confirm", source: "claude_code_stop_hook", generation: GENERATION,
    completion_id: "b".repeat(64), client_surface: "desktop", claude_desktop_session_id: CURRENT,
    updated_at: new Date(updated).toISOString(),
  };
  const events = [];
  const transport = createMacosClaudeTransport({
    env: {},
    tokenCache: { get: () => "fixture" },
    fetchImpl: async (_url, { method, body }) => {
      if (method === "POST") {
        events.push(JSON.parse(body));
        return { ok: true, status: 200 };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [
        { project_id: "fixture", project_name: "Fixture", tasks: [task] },
      ] }) };
    },
  });
  const publish = createClaudePresentationPublisher({
    root, transport, readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: true }),
  });
  await write(first, CURRENT, { title: "Fixture label", lastFocusedAt: updated, lastTurnEdgeAt: updated });
  await write(first, OTHER, { lastFocusedAt: updated + 1000 });
  await publish({ tasks: await transport.readTasks() });
  assert.deepEqual(events, [
    { project_id: "fixture", task_id: "current", agent: "claude-code", platform: "macos",
      status: "confirmed", source: "ui_user_ack", expected_generation: GENERATION, completion_id: task.completion_id },
    { project_id: "fixture", task_id: "current", agent: "claude-code", platform: "macos",
      status: "metadata", source: "claude_desktop_metadata", expected_generation: GENERATION,
      client_surface: "desktop", claude_desktop_session_id: CURRENT, conversation: { id: CURRENT, title: "Fixture label" } },
  ]);
});

test("Claude Desktop retries a rejected read without another focus change", async t => {
  const { root, first, write } = await fixture(t);
  const updated = Date.now() - 1_000;
  const task = { agent: "claude-code", platform: "macos", project_id: "fixture", task_id: "current",
    _host_session_id: CURRENT, _client_surface: "desktop", _generation: GENERATION,
    status: "waiting_confirm", _task_updated_at_ms: updated };
  await write(first, CURRENT, { lastFocusedAt: updated, lastTurnEdgeAt: updated });
  const attempts = [];
  const publish = createClaudePresentationPublisher({
    root, readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: true }),
    transport: { async postEvent(event) { attempts.push(event); return attempts.length > 1; } },
  });
  const tasks = new Map([[taskKey(task), task]]);
  await publish({ tasks });
  await publish({ tasks });
  await publish({ tasks });
  assert.deepEqual(attempts.map(event => event.expected_generation), [GENERATION, GENERATION]);
});

test("Claude Desktop ignores stale, future, missing or malformed focus and respects privacy and status", async t => {
  const { root, first, write } = await fixture(t);
  const updated = Date.now() - 60_000;
  const task = { agent: "claude-code", platform: "macos", project_id: "fixture", task_id: "current",
    _host_session_id: CURRENT, _client_surface: "desktop", _generation: GENERATION,
    status: "waiting_confirm", _task_updated_at_ms: updated };
  const events = [];
  let enabled = true;
  const publish = createClaudePresentationPublisher({
    root, readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: enabled }),
    transport: { async postEvent(event) { events.push(event); return true; } },
  });
  const poll = (current = task) => publish({ tasks: new Map([[taskKey(current), current]]) });
  await write(first, OTHER, { lastFocusedAt: updated });
  await poll();
  for (const times of [
    { lastFocusedAt: updated - 5_001, lastTurnEdgeAt: updated - 5_001 },
    { lastFocusedAt: updated - 3_000, lastTurnEdgeAt: null },
    { lastFocusedAt: updated - 1 },
    { lastFocusedAt: updated, lastTurnEdgeAt: updated + 1 },
    { lastFocusedAt: Date.now() + 60_000 },
    { lastFocusedAt: updated + 0.5 },
    { lastFocusedAt: String(updated) },
    { lastFocusedAt: updated, lastTurnEdgeAt: 9_007_199_254_740_992 },
    { lastFocusedAt: updated, lastTurnEdgeAt: {} },
  ]) {
    await write(first, CURRENT, times);
    await poll();
  }
  const filename = path.join(first, `${CURRENT}.json`);
  await writeFile(filename, `{"sessionId":"${CURRENT}","lastFocusedAt":${updated},"lastFocusedAt":${updated}}`);
  await poll();
  await write(first, CURRENT, { lastFocusedAt: updated - 3_000, lastTurnEdgeAt: updated - 3_000 });
  await poll();
  assert.equal(events.length, 0, "without a baseline an old focus could belong to the previous reply");
  await write(first, CURRENT, { lastFocusedAt: updated, lastTurnEdgeAt: updated });
  await poll();
  assert.equal(events.length, 1);
  assert.equal(events[0].status, "confirmed");
  events.length = 0;
  // A quick second turn on the same session cannot reuse Turn 1's already-confirmed lastTurnEdgeAt via the 5s lag tolerance.
  await poll({ ...task, _generation: "9".repeat(32), _task_updated_at_ms: updated + 1_000 });
  assert.equal(events.length, 0);
  await write(first, CURRENT, { lastFocusedAt: updated, lastTurnEdgeAt: null });
  for (const override of [
    { status: "waiting_input" }, { status: "waiting_approval" }, { _acknowledgement: true },
    { _task_updated_at_ms: null }, { terminal_tty: "ttys007" }, { _generation: "invalid" },
  ]) await poll({ ...task, ...override });
  enabled = false;
  await poll();
  assert.deepEqual(events, []);
  const observations = await readCurrentClaudeSessionObservations(new Set([CURRENT]), { root });
  assert.deepEqual(observations.get(CURRENT), { presentation: null, lastFocusedAtMs: updated, lastTurnEdgeAtMs: null });
  assert.equal((await readCurrentPresentations(new Set([CURRENT]), { root })).get(CURRENT), null);
  enabled = true;
  await poll();
  assert.deepEqual(events.map(event => [event.source, event.expected_generation]), [["ui_user_ack", GENERATION]]);
});

test("Claude desktop metadata publisher rotates cleanly across more than 32 sessions without stalling read receipts", async (t) => {
  const { root, first, write } = await fixture(t);
  const updated = Date.now() - 10_000;
  const tasks = new Map();
  const makeSessionId = (index) => `local_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  // 34 eligible sessions: 33 running/idle + 1 pending completion placed at the end.
  for (let i = 1; i <= 34; i++) {
    const sessionId = makeSessionId(i);
    const isPending = i === 34;
    await write(first, sessionId, {
      title: `Session ${i}`,
      ...(isPending ? { lastFocusedAt: updated + 2_000, lastTurnEdgeAt: updated } : {}),
    });
    const row = {
      agent: "claude-code", platform: "macos", project_id: "p", task_id: `task-${i}`,
      _client_surface: "desktop", _host_session_id: sessionId, _generation: GENERATION,
      status: isPending ? "waiting_confirm" : "idle",
      _task_updated_at_ms: updated,
    };
    tasks.set(taskKey(row), row);
  }
  const events = [];
  const publish = createClaudePresentationPublisher({
    root,
    readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: true }),
    transport: { async postEvent(event) { events.push(event); return true; } },
  });
  const fastPoll = await publish({ tasks });
  // Pending completion was prioritized into the first batch of 32 and immediately confirmed.
  assert.equal(fastPoll, false);
  const ack = events.find(event => event.status === "confirmed");
  assert.equal(ack?.task_id, "task-34");
  assert.equal(ack?.source, "ui_user_ack");
});

test("Claude desktop metadata publisher confirms shared-session tasks independently across multi-round rotation and retries failed deliveries", async (t) => {
  const { root, first, write } = await fixture(t);
  const updated = Date.now() - 10_000;
  const makeSessionId = (index) => `local_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const sharedSessionId = makeSessionId(1);
  const retrySessionId = makeSessionId(34);
  const tasks = new Map();

  // 35 eligible tasks across 34 distinct session IDs:
  // - task-1 and task-35 share sharedSessionId and are both pending completion
  // - task-34 is pending completion on retrySessionId and fails its first delivery attempt
  // - task-2..task-33 are idle across distinct sessions to force >32 rotation across rounds
  for (let i = 1; i <= 34; i++) {
    const sessionId = makeSessionId(i);
    await write(first, sessionId, {
      title: `Session ${i}`,
      ...(i === 1 || i === 34 ? { lastFocusedAt: updated + 2_000, lastTurnEdgeAt: updated + 2_000 } : {}),
    });
    const row = {
      agent: "claude-code", platform: "macos", project_id: "p", task_id: `task-${i}`,
      _client_surface: "desktop", _host_session_id: sessionId, _generation: GENERATION,
      status: i === 1 || i === 34 ? "waiting_confirm" : "idle",
      _task_updated_at_ms: updated,
    };
    tasks.set(taskKey(row), row);
  }
  const sharedSibling = {
    agent: "claude-code", platform: "macos", project_id: "p", task_id: "task-35",
    _client_surface: "desktop", _host_session_id: sharedSessionId, _generation: "c".repeat(32),
    status: "waiting_confirm",
    _task_updated_at_ms: updated,
  };
  tasks.set(taskKey(sharedSibling), sharedSibling);

  const confirmedIds = [];
  const metadataSessions = new Set();
  let failRetryOnce = true;
  let deliveryFailures = 0;
  const publish = createClaudePresentationPublisher({
    root,
    readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: true }),
    transport: {
      async deliverEvent(event) {
        if (event.status === "confirmed") {
          if (event.task_id === "task-34" && failRetryOnce) {
            failRetryOnce = false;
            return "failed";
          }
          confirmedIds.push(event.task_id);
          return "delivered";
        }
        return "delivered";
      },
      async postEvent(event) {
        if (event.status === "metadata") {
          metadataSessions.add(event.claude_desktop_session_id);
          const existing = tasks.get(`claude-code:${event.task_id}`);
          if (existing) tasks.set(`claude-code:${event.task_id}`, { ...existing, _conversation: event.conversation });
        }
        return true;
      },
    },
  });

  // Round 1: both shared-session tasks confirm in the same poll; task-34 fails once and reports failure.
  const fastPoll1 = await publish({ tasks, onReceiptDeliveryFailed: () => { deliveryFailures += 1; } });
  assert.deepEqual(confirmedIds, ["task-1", "task-35"]);
  assert.equal(deliveryFailures, 1);
  assert.equal(fastPoll1, true);

  // Move task-1 and task-35 to confirmed (simulating daemon state after Round 1) and add a new sibling task-36 on the same session.
  tasks.set(taskKey(tasks.get("claude-code:task-1")), { ...tasks.get("claude-code:task-1"), status: "confirmed" });
  tasks.set(taskKey(sharedSibling), { ...sharedSibling, status: "confirmed" });
  const lateSharedSibling = {
    agent: "claude-code", platform: "macos", project_id: "p", task_id: "task-36",
    _client_surface: "desktop", _host_session_id: sharedSessionId, _generation: "d".repeat(32),
    status: "waiting_confirm",
    _task_updated_at_ms: updated + 500,
  };
  tasks.set(taskKey(lateSharedSibling), lateSharedSibling);

  // Round 2: confirmed markers for task-1/task-35 must NOT block lateSharedSibling or retry of task-34.
  const fastPoll2 = await publish({ tasks, onReceiptDeliveryFailed: () => { deliveryFailures += 1; } });
  assert.deepEqual(confirmedIds.sort(), ["task-1", "task-34", "task-35", "task-36"]);
  assert.equal(deliveryFailures, 1);
  assert.equal(fastPoll2, false);

  // Mark remaining tasks confirmed and verify multi-round rotation covers sessions beyond the initial 32.
  for (const id of ["task-34", "task-36"]) {
    tasks.set(`claude-code:${id}`, { ...tasks.get(`claude-code:${id}`), status: "confirmed" });
  }
  for (let round = 0; round < 6; round++) {
    await publish({ tasks });
  }
  assert.ok(metadataSessions.has(makeSessionId(33)), "rotation visits sessions beyond index 32");
  assert.ok(metadataSessions.has(retrySessionId), "rotation visits retry session metadata");
});

test("Claude optional metadata posts stop cleanly when their independent time budget expires without aborting core poll", async (t) => {
  const { root } = await fixture(t);
  const task = {
    agent: "claude-code", platform: "macos", project_id: "fixture", _host_session_id: CURRENT,
    _client_surface: "desktop", _generation: GENERATION, _conversation: { id: CURRENT, title: "Slow revoke" },
  };
  const tasks = new Map(Array.from({ length: 8 }, (_, index) => {
    const entry = { ...task, task_id: `slow-meta-${index}` };
    return [taskKey(entry), entry];
  }));
  let attempted = 0;
  let sawMetadataAbort = false;
  const pollAbort = new AbortController();
  const publish = createClaudePresentationPublisher({
    root,
    env: {},
    metadataBudgetMs: 50,
    readRuntimeConfig: async () => null,
    transport: {
      async postEvent(_event, { signal }) {
        attempted += 1;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 40);
          signal?.addEventListener("abort", () => {
            sawMetadataAbort = true;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return true;
      },
    },
  });
  const fastPoll = await publish({ tasks, retiring: new Set(), signal: pollAbort.signal });
  assert.equal(fastPoll, false);
  assert.equal(pollAbort.signal.aborted, false, "outer poll signal remains healthy");
  assert.equal(sawMetadataAbort, true, "independent metadata budget aborts slow optional post");
  assert.ok(attempted < 8, `slow metadata loop stops once budget expires (attempted=${attempted})`);
});
