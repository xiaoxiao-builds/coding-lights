import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createMacosClaudeTransport,
  normalizeClaudeCurrentTasks,
  taskKey,
} from "../../src/macos/claude-watcher-transport.mjs";

const GENERATION = "a".repeat(32);
const CLI_TASK = `claude-cli-process-7-${"b".repeat(32)}`;
const DIRECT_TASK = {
  project_id: "fixture",
  agent: "claude-code",
  platform: "macos",
  task_id: "synthetic-hook",
  source: "claude_code_notification_hook",
  current_status: "waiting_input",
  updated_at: "2026-11-01T12:00:00Z",
  generation: GENERATION,
  client_surface: "terminal",
  terminal_tty: "/dev/ttys007",
  linked_process_task_id: CLI_TASK,
};

function payload(rows = [DIRECT_TASK], acknowledgements = []) {
  return {
    ok: true, data: [{ project_id: "fixture", project_name: "Fixture", tasks: rows }],
    acknowledged_completions: acknowledgements,
  };
}

test("Claude sees only valid direct task ownership and acknowledgements", () => {
  const directAck = { ...DIRECT_TASK, source: "ui_user_ack", task_id: "synthetic-ack" };
  const foreignAck = { ...directAck, agent: "grok-build", task_id: "grok-build-hook-foreign", linked_process_task_id: undefined };
  const windows = { ...DIRECT_TASK, platform: "windows", task_id: "windows" };
  const tasks = normalizeClaudeCurrentTasks(payload([DIRECT_TASK, windows], [directAck, foreignAck]));
  assert.deepEqual([...tasks.keys()], [
    "claude-code:synthetic-hook", "claude-code:synthetic-ack",
  ]);
  const direct = tasks.get("claude-code:synthetic-hook");
  assert.equal(direct._linked_process_task_id, CLI_TASK);
  assert.equal(direct._task_updated_at_ms, Date.parse(DIRECT_TASK.updated_at));
  assert.equal(direct.terminal_tty, "ttys007");
  assert.equal(tasks.get("claude-code:synthetic-ack")._acknowledgement, true);
  assert.equal(taskKey({ ...direct, task_id: "unknown" }), "claude-code:fixture:unknown");
  assert.equal(normalizeClaudeCurrentTasks(payload([])).size, 0);

  // Confirmed desktop tasks legitimately coexist in both data and acknowledged_completions.
  const ackGen = "c".repeat(32);
  const confirmedRow = {
    ...DIRECT_TASK,
    source: "ui_user_ack",
    current_status: "confirmed",
    client_surface: "desktop",
    terminal_tty: "",
    linked_process_task_id: undefined,
    generation: GENERATION,
    updated_at: "2026-11-01T12:00:00Z",
  };
  const matchingAck = {
    project_id: "fixture",
    task_id: "synthetic-hook",
    agent: "claude-code",
    platform: "macos",
    source: "ui_user_ack",
    generation: ackGen,
    updated_at: "2026-11-01T12:00:05Z",
  };
  const merged = normalizeClaudeCurrentTasks(payload([confirmedRow], [matchingAck]));
  assert.equal(merged?.size, 1);
  const mergedTask = merged.get("claude-code:synthetic-hook");
  assert.equal(mergedTask._generation, GENERATION);
  assert.equal(mergedTask._acknowledgement_generation, ackGen);
  assert.equal(mergedTask._acknowledgement, undefined);
  assert.equal(mergedTask._task_updated_at_ms, Date.parse("2026-11-01T12:00:05Z"));
});

test("daemon malformed-owned and over-bound rows cannot masquerade as an empty snapshot", () => {
  const validAck = { ...DIRECT_TASK, source: "ui_user_ack", task_id: "synthetic-ack" };
  for (const malformed of [
    payload([DIRECT_TASK, DIRECT_TASK]),
    payload([DIRECT_TASK], [{ ...validAck, task_id: DIRECT_TASK.task_id, project_id: "other-project" }]),
    payload([], [validAck, validAck]),
    payload([], [{ ...validAck, task_id: CLI_TASK }]),
    payload([{ ...DIRECT_TASK, project_id: "foreign" }]),
    payload([{ ...DIRECT_TASK, generation: "wrong" }]),
    payload([{ ...DIRECT_TASK, agent: "grok-build", task_id: CLI_TASK }]),
    payload([{ ...DIRECT_TASK, platform: "linux" }]),
    payload([{ ...DIRECT_TASK, source: "claude_desktop_watcher", task_id: CLI_TASK }]),
    payload(Array.from({ length: 257 }, () => ({ agent: "grok-build" }))),
    { ...payload(), acknowledged_completions: null },
  ]) {
    assert.equal(normalizeClaudeCurrentTasks(malformed), null);
  }
});

test("watcher uses exact loopback, independent lease, protected rotation, and finite event data", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lights-claude-daemon-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "fixture-token");
  const token1 = "a".repeat(43);
  const token2 = "b".repeat(43);
  await writeFile(filename, token1, { mode: 0o600 });

  const observed = [];
  const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    observed.push({ url: req.url, lease: req.headers["x-coding-lights-watcher-lease"],
      token: req.headers.authorization, body: Buffer.concat(body).toString("utf8") });
    if (req.headers.authorization === `Bearer ${token1}`) {
      const replacement = path.join(root, "replacement");
      await writeFile(replacement, token2, { mode: 0o600 });
      await rename(replacement, filename);
      res.writeHead(401).end();
    } else {
      res.end(req.url === "/projects" ? JSON.stringify(payload()) : JSON.stringify({ ok: true }));
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  const port = server.address().port;
  const env = {
    CODING_LIGHT_DAEMON_URL: `http://localhost:${port}/event`,
    CODING_LIGHT_ACCESS_TOKEN_FILE: filename,
    HTTP_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1",
  };
  const direct = createMacosClaudeTransport({ env });
  const passive = createMacosClaudeTransport({ env, refreshLease: false });
  assert.equal((await direct.readTasks()).size, 1);
  assert.equal((await passive.readTasks()).size, 1);
  assert.equal(await direct.postEvent({
    project_id: "fixture", task_id: "synthetic-hook", agent: "claude-code",
    source: "claude_desktop_metadata", status: "metadata", expected_generation: GENERATION,
    transcript: "SYNTHETIC_PRIVATE_SENTINEL",
    conversation: { id: "synthetic", title: "Fixture title", body: "SYNTHETIC_PRIVATE_SENTINEL" },
  }), true);
  assert.equal(await direct.postEvent({ message: "x".repeat(17 * 1024) }), false);
  assert.deepEqual(observed.map(({ url, lease, token }) => [url, lease, token]), [
    ["/projects", "claude-macos", `Bearer ${token1}`],
    ["/projects", "claude-macos", `Bearer ${token2}`],
    ["/projects", undefined, `Bearer ${token2}`],
    ["/event", undefined, `Bearer ${token2}`],
  ]);
  const event = JSON.parse(observed.at(-1).body);
  assert.deepEqual(event.conversation, { id: "synthetic", title: "Fixture title" });
  assert.equal(event.expected_generation, GENERATION);
  assert.equal(observed.at(-1).body.includes("SYNTHETIC_PRIVATE_SENTINEL"), false);
});

test("invalid endpoint, redirect, overlarge response and cancellation are fail-closed", async (t) => {
  let tokenReads = 0;
  const unsafe = createMacosClaudeTransport({
    eventUrl: "http://127.0.0.1.example.invalid:18765/event",
    tokenCache: { get() { tokenReads++; } },
  });
  assert.equal(await unsafe.readTasks(), null);
  assert.equal(await unsafe.postEvent({ status: "idle" }), false);
  assert.equal(tokenReads, 0);

  let responseMode = "redirect";
  let redirected = 0;
  let notifyRequest;
  const received = new Promise((resolve) => { notifyRequest = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/destination") {
      redirected++;
      res.end("{}");
    } else if (responseMode === "redirect") {
      res.writeHead(302, { Location: "/destination" }).end();
    } else if (responseMode === "large") {
      res.writeHead(200, { "Content-Length": 256 * 1024 + 1 }).end();
    } else {
      notifyRequest();
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  const env = { CODING_LIGHT_DAEMON_URL: `http://127.0.0.1:${server.address().port}/event`,
    CODING_LIGHT_ACCESS_TOKEN: "x".repeat(43) };
  const transport = createMacosClaudeTransport({ env });
  assert.equal(await transport.readTasks(), null);
  assert.equal(redirected, 0);
  responseMode = "large";
  assert.equal(await transport.readTasks(), null);
  responseMode = "wait";
  const abort = new AbortController();
  const pending = transport.readTasks({ signal: abort.signal });
  await received;
  abort.abort();
  assert.equal(await pending, null);
});

test("Claude watcher transport distinguishes explicit stale CAS 409 from capacity and bare 409 failures", async () => {
  const responses = [
    { ok: true, status: 200, json: async () => ({ ok: true }) },
    { ok: true, status: 200, json: async () => ({}) },
    { ok: false, status: 409, json: async () => ({ ok: false, error: "Stale watcher reconciliation", code: "stale_generation" }) },
    { ok: false, status: 409, json: async () => ({ ok: false, error: "Stale acknowledgement", code: "stale_acknowledgement" }) },
    { ok: false, status: 409, json: async () => ({ ok: false, error: "Current task capacity reached", code: "task_capacity_reached" }) },
    { ok: false, status: 409, json: async () => ({ ok: false }) },
    { ok: false, status: 503, json: async () => ({ ok: false }) },
  ];
  const transport = createMacosClaudeTransport({
    env: { CODING_LIGHT_ACCESS_TOKEN: "x".repeat(43) },
    fetchImpl: async () => responses.shift(),
  });
  const outcomes = [];
  for (let i = 0; i < 7; i++) {
    outcomes.push(await transport.deliverEvent({ status: "idle" }));
  }
  assert.deepEqual(outcomes, [
    "delivered",
    "failed",
    "conflict",
    "conflict",
    "failed",
    "failed",
    "failed",
  ]);
});
