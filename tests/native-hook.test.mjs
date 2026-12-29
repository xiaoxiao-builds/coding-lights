import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const TOKEN = "s".repeat(48);
const PRIVATE_FIELD = "native-private-field-sentinel";
const CLAUDE = {
  SessionStart: [{ kind: "session", op: "open", mode: "startup" }, { source: "startup" }],
  CwdChanged: [{ kind: "workspace", op: "assign" }, {}],
  Notification: [{ kind: "turn", op: "attention", attention: "approval" }, { notification_type: "permission_prompt" }],
  PermissionRequest: [{ kind: "turn", op: "attention", attention: "approval" }, { tool_name: "Bash" }],
  PermissionDenied: [{ kind: "turn", op: "progress", require_existing: true }, { tool_name: "Bash" }],
  PreToolUse: [{ kind: "turn", op: "attention", attention: "input" }, { tool_name: "AskUserQuestion", tool_use_id: "call-ask" }],
  Elicitation: [{ kind: "turn", op: "attention", attention: "input" }, { elicitation_id: "elicitation-1" }],
  ElicitationResult: [{ kind: "turn", op: "progress", require_existing: true }, { elicitation_id: "elicitation-1" }],
  UserPromptSubmit: [{ kind: "turn", op: "begin" }, {}],
  PostToolUse: [{ kind: "turn", op: "progress", require_existing: true }, { tool_name: "Read" }],
  PostToolUseFailure: [{ kind: "turn", op: "progress", require_existing: true }, { tool_name: "Bash" }],
  SubagentStart: [{ kind: "turn", op: "background" }, { agent_id: "fixture-worker" }],
  SubagentStop: [{ kind: "turn", op: "background" }, { agent_id: "fixture-worker" }],
  TeammateIdle: [{ kind: "turn", op: "background" }, { teammate_name: "fixture-team" }],
  Stop: [{ kind: "turn", op: "reply" }, { background_tasks: [], session_crons: [] }],
  StopFailure: [{ kind: "turn", op: "fail", failure: "failed" }, {}],
  SessionEnd: [{ kind: "session", op: "end" }, {}],
};
const GROK_BUILD = {
  beforeSubmitPrompt: [{ kind: "turn", op: "begin" }, {}],
  preToolUse: [{ kind: "turn", op: "attention", attention: "input" }, { tool_name: "AskQuestion" }],
  postToolUse: [{ kind: "turn", op: "progress", passive: true, require_existing: true }, {}],
  afterAgentThought: [{ kind: "turn", op: "progress", passive: true, require_existing: true }, {}],
  stop: [{ kind: "turn", op: "reply" }, { status: "completed" }],
  sessionEnd: [{ kind: "session", op: "end" }, {}],
};

async function fixture(t, { parentDir = os.tmpdir() } = {}) {
  const parent = await fs.realpath(parentDir);
  const root = await fs.mkdtemp(path.join(parent, "cl-hook-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const support = path.join(root, "native-hook-fixture");
  const binaryDir = path.join(support, "native-hook-bin");
  const project = path.join(root, "fixture-workspace");
  await fs.mkdir(binaryDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(project, { mode: 0o700 });
  await fs.writeFile(path.join(project, ".coding-light.json"), '{"project_id":"hook-fixture-project","project_name":"Fixture"}');
  const source = process.env.CODING_LIGHT_NATIVE_HELPER;
  assert.ok(source && path.isAbsolute(source), "root runtime must publish the native helper");
  const binary = path.join(binaryDir, "coding-lights-native-helper");
  await fs.copyFile(source, binary);
  await fs.chmod(binary, 0o500);
  const digest = createHash("sha256").update(await fs.readFile(binary)).digest("hex");
  assert.equal(digest, process.env.CODING_LIGHT_NATIVE_HELPER_SHA256);
  const write = (name, data) => fs.writeFile(path.join(support, name), data, { mode: 0o600 });
  await write("daemon-access-token", TOKEN + "\n");
  const calls = [];
  let withholdResponse = false;
  let withholdPostOnly = false;
  let connection = 0;
  const ids = new WeakMap();
  const server = http.createServer((request, response) => {
    const entry = {
      method: request.method, path: request.url, auth: request.headers.authorization,
      attempt: request.headers["x-coding-lights-grok-build-hook-attempt"],
      receipt: request.headers["x-coding-lights-grok-build-hook-receipt"],
      socket: ids.get(request.socket), body: "",
    };
    request.setEncoding("utf8");
    request.on("data", (chunk) => { entry.body += chunk; });
    request.on("end", async () => {
      calls.push(entry);
      if (withholdResponse || (withholdPostOnly && entry.method === "POST")) return;
      response.writeHead(204, { Connection: "keep-alive" }).end();
    });
  });
  server.on("connection", (socket) => ids.set(socket, ++connection));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const stopped = once(server, "close");
    server.close();
    server.closeAllConnections();
    await stopped;
  });
  await write("fixture-port", String(server.address().port) + "\n");

  async function invoke(host, event, input, { stall = false } = {}) {
    const statusLine = event === "statusline";
    const args = statusLine ? ["fixture-statusline", host] : ["fixture-hook", host, event];
    const child = spawn("/bin/sh", ["-c", 'exec "$@"', "fixture-native-hook", binary, ...args], {
      cwd: project, env: { HOME: root, PATH: "/usr/bin:/bin", TZ: "UTC0" }, timeout: 3500,
    });
    child.stdin.on("error", () => {});
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const done = once(child, "close");
    if (stall) child.stdin.write(input);
    else child.stdin.end(input);
    assert.deepEqual(await done, [0, null], stderr);
    assert.equal(stderr, "");
    const neutral = statusLine ? "" : host === "antigravity" && event === "Stop" ? '{"decision":"allow"}\n'
      : host === "grok-build" || host === "antigravity" ? "{}\n" : "";
    assert.equal(stdout, neutral);
  }
  return {
    binary, project, support, calls, invoke,
    withholdResponse: () => { withholdResponse = true; },
    withholdPostOnly: () => { withholdPostOnly = true; },
  };
}

const unsupported = process.platform !== "darwin" ? "local native transport fixture requires macOS" : false;

test("managed native Claude and Grok Build hooks preserve status, privacy and single-connection receipts", { skip: unsupported }, async (t) => {
  const f = await fixture(t);
  for (const [name, [expected, extra]] of Object.entries(CLAUDE)) {
    const start = f.calls.length;
    await f.invoke("claude", name, JSON.stringify({
      hook_event_name: name, cwd: f.project, new_cwd: f.project, session_id: "hook-fixture-claude",
      prompt: PRIVATE_FIELD, tool_input: { value: PRIVATE_FIELD }, ...extra,
    }));
    const delivered = f.calls.slice(start);
    assert.equal(delivered.length, 1, name);
    assert.equal(delivered[0].method, "POST", name);
    const parsed = JSON.parse(delivered[0].body);
    assert.equal(parsed.via, "hook", name);
    for (const [k, v] of Object.entries(expected)) assert.equal(parsed[k], v, `${name}.${k}`);
  }
  for (const [name, [expected, extra]] of Object.entries(GROK_BUILD)) {
    const start = f.calls.length;
    await f.invoke("grok-build", name, JSON.stringify({
      hook_event_name: name, workspace_roots: [f.project], conversation_id: "hook-fixture-grok-build",
      prompt: PRIVATE_FIELD, transcript_path: PRIVATE_FIELD, ...extra,
    }));
    const [receipt, event, surplus] = f.calls.slice(start);
    assert.equal(surplus, undefined, name);
    assert.equal(receipt.method, "HEAD", name);
    assert.equal(receipt.path, "/projects", name);
    assert.equal(event.method, "POST", name);
    assert.equal(event.socket, receipt.socket, name);
    assert.match(event.attempt, /^[0-9a-f]{32}$/u, name);
    assert.equal(receipt.receipt, `${event.attempt}:entered`, name);
    const parsed = JSON.parse(event.body);
    assert.equal(parsed.via, "hook", name);
    for (const [k, v] of Object.entries(expected)) assert.equal(parsed[k], v, `${name}.${k}`);
  }
  for (const extra of [
    { status: "completed", project_id: "shared-project" },
    { generation_id: "turn", status: "unknown" },
    { conversation_id: "session", status: "" },
    { session_id: "session" },
  ]) {
    const before = f.calls.length;
    await f.invoke("grok-build", "stop", JSON.stringify({ hook_event_name: "stop", workspace_roots: [f.project], ...extra }));
    assert.deepEqual(f.calls.slice(before).map(call => call.method), ["HEAD", "HEAD"]);
    assert.match(f.calls.at(-1).receipt, /:event_ignored$/u);
  }
  for (const [status, expected] of [
    ["failure", { kind: "turn", op: "fail", failure: "failed" }],
    ["cancelled", { kind: "turn", op: "idle" }],
    ["done", { kind: "turn", op: "reply" }],
  ]) {
    const before = f.calls.length;
    await f.invoke("grok-build", "stop", JSON.stringify({
      hook_event_name: "stop", generation_id: "standalone-turn", workspace_roots: [f.project], status,
    }));
    const delivery = f.calls.slice(before);
    assert.deepEqual(delivery.map(call => call.method), ["HEAD", "POST"]);
    const event = JSON.parse(delivery[1].body);
    for (const [k, v] of Object.entries(expected)) assert.equal(event[k], v, `${status}.${k}`);
    assert.equal(event.task_id, "grok-build-hook-standalone-turn");
  }
  const sessionStartIdx = f.calls.length;
  await f.invoke("grok-build", "sessionStart", JSON.stringify({
    hook_event_name: "sessionStart", conversation_id: "hook-fixture-grok-build-draft",
    prompt: PRIVATE_FIELD,
  }));
  const sessionStartCalls = f.calls.slice(sessionStartIdx);
  assert.equal(sessionStartCalls.some((c) => c.method === "POST"), false, "sessionStart must not emit running task");
  assert.ok(sessionStartCalls.some((c) => c.receipt?.endsWith(":event_ignored")), "sessionStart should record event_ignored");
  assert.ok(f.calls.every((call) => call.auth === `Bearer ${TOKEN}` && !call.body.includes(PRIVATE_FIELD)));
});

test("native hooks reject ambiguous JSON, oversized or stalled stdin and never consult the old pointer", { skip: unsupported }, async (t) => {
  const f = await fixture(t);
  const pointer = path.join(f.support, "active-runtime.json");
  await fs.symlink("nonexistent-synthetic-pointer", pointer);
  for (const payload of [
    '{"hook_event_name":"stop","hook_event_name":"postToolUse"}',
    "[".repeat(129) + "0" + "]".repeat(129),
    Buffer.alloc(1024 * 1024 + 1, 32),
  ]) {
    const start = f.calls.length;
    await f.invoke("grok-build", "stop", payload);
    assert.deepEqual(f.calls.slice(start).map((call) => call.method), ["HEAD", "HEAD"]);
    assert.match(f.calls.at(-1).receipt, /:input_rejected$/u);
  }
  const start = f.calls.length;
  await f.invoke("grok-build", "stop", "{", { stall: true });
  assert.ok(f.calls.slice(start).every((call) => call.method === "HEAD"));
  assert.equal(await fs.readlink(pointer), "nonexistent-synthetic-pointer");
  await f.invoke("claude", "Stop", JSON.stringify({
    hook_event_name: "Stop", cwd: f.project, session_id: "hook-fixture-after-unsafe-pointer",
    background_tasks: [], session_crons: [],
  }));
  assert.equal(f.calls.at(-1).method, "POST");
  const before = f.calls.length;
  await f.invoke("grok-build", "workspaceOpen", "synthetic-workspace");
  await delay(15);
  assert.equal(f.calls.length, before);
});

test("native grok-build workspaceOpen delivers single-byte wake to private Unix socket", { skip: unsupported }, async (t) => {
  const f = await fixture(t, { parentDir: "/tmp" });
  const wakeDir = path.join(f.support, "grok-wake-v2");
  await fs.mkdir(wakeDir, { mode: 0o700 });
  const bindPath = path.join(wakeDir, "b.sock");
  const wakePath = path.join(wakeDir, "w.sock");
  let wakes = 0;
  let notifyWake;
  const woke = new Promise((resolve) => { notifyWake = resolve; });
  const wakeServer = net.createServer((socket) => {
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.once("end", () => {
      const buf = Buffer.concat(chunks);
      if (buf.length === 1 && buf[0] === 0x01) {
        wakes += 1;
        notifyWake();
      }
      socket.destroy();
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    wakeServer.once("error", reject);
    wakeServer.listen(bindPath, resolve);
  });
  await fs.chmod(bindPath, 0o600);
  await fs.link(bindPath, wakePath);
  try {
    await f.invoke("grok-build", "workspaceOpen", "synthetic-workspace");
    await Promise.race([woke, delay(1500).then(() => { throw new Error("native wake did not arrive"); })]);
    assert.equal(wakes, 1);
    assert.equal(f.calls.length, 0);
  } finally {
    await new Promise((resolve) => wakeServer.close(() => resolve()));
  }
});

test("Antigravity admits only five hooks, drops subagents, and sends no private fields or fallback cwd", { skip: unsupported }, async (t) => {
  const f = await fixture(t);
  const payload = {
    conversationId: "antigravity-fixture",
    workspacePaths: [f.project],
    lastUserInput: PRIVATE_FIELD,
    transcriptPath: PRIVATE_FIELD,
    artifactDirectoryPath: PRIVATE_FIELD,
    modelName: PRIVATE_FIELD,
    toolCall: { args: ["nested", PRIVATE_FIELD] },
    error: { body: PRIVATE_FIELD },
  };
  for (const [name, expected] of [
    ["SessionStart", { kind: "session", op: "open" }],
    ["PreInvocation", { kind: "turn", op: "begin" }],
    ["PostToolUse", { kind: "turn", op: "progress" }],
    ["PostInvocation", { kind: "turn", op: "progress" }],
    ["Stop", { kind: "turn", op: "reply" }],
  ]) {
    const start = f.calls.length;
    await f.invoke("antigravity", name, JSON.stringify({
      ...payload, hookEventName: name, terminationReason: "NO_TOOL_CALL", fullyIdle: true,
      executionNum: 7, continuationActive: false,
    }));
    assert.equal(f.calls.length, start + 1, name);
    const entry = f.calls.at(-1);
    assert.equal(entry.auth, `Bearer ${TOKEN}`);
    assert.equal(entry.method, "POST");
    assert.equal(entry.path, "/event");
    assert(!entry.body.includes(PRIVATE_FIELD));
    const event = JSON.parse(entry.body);
    assert.equal(event.kind, expected.kind, name);
    assert.equal(event.op, expected.op, name);
    assert.equal(event.via, "hook", name);
    assert.equal(event.project_id, "hook-fixture-project");
    assert.equal(event.task_id, payload.conversationId);
    assert.equal(event.order?.execution_seq, name === "Stop" ? 7 : undefined);
    assert.equal(event.order?.readonly, name === "PostInvocation" ? true : undefined);
  }
  for (const name of ["PreInvocation", "Stop"]) {
    const before = f.calls.length;
    await f.invoke("antigravity", name, JSON.stringify({
      ...payload, hookEventName: name, lastUserInput: PRIVATE_FIELD.repeat(8192),
    }));
    assert.equal(f.calls.length, before + 1);
    assert(!f.calls.at(-1).body.includes(PRIVATE_FIELD));
    assert.equal(JSON.parse(f.calls.at(-1).body).require_existing, undefined);
  }
  await f.invoke("antigravity", "SessionStart", JSON.stringify({
    ...payload, workspacePaths: [f.project, "/other/project"], cwd: f.project,
  }));
  const unlinked = JSON.parse(f.calls.at(-1).body);
  assert.equal(unlinked.kind, "session");
  assert.equal(unlinked.op, "presence");
  assert.equal(unlinked.scope, "host");
  assert.equal(unlinked.project_id, "antigravity-unlinked");
  assert.equal(unlinked.workspace?.cwd, "");

  // Outside-of-project desktop chat omits workspacePaths and falls back cwd to brain/<id>/scratch.
  const scratchRoot = path.join(path.dirname(f.project), "brain", "standalone-conv");
  const scratchDir = path.join(scratchRoot, "scratch");
  await fs.mkdir(scratchDir, { recursive: true });
  await f.invoke("antigravity", "PreInvocation", JSON.stringify({
    conversationId: "standalone-conv",
    cwd: scratchDir,
    artifactDirectoryPath: scratchRoot,
    lastUserInput: PRIVATE_FIELD,
  }));
  const standalone = JSON.parse(f.calls.at(-1).body);
  assert.equal(standalone.kind, "turn");
  assert.equal(standalone.op, "begin");
  assert.equal(standalone.project_id, "antigravity-unlinked");
  assert.equal(standalone.workspace?.cwd, "");

  // Empty lastUserInput marks require_existing=true so an unseeded subagent cannot create a phantom task.
  await f.invoke("antigravity", "PreInvocation", JSON.stringify({
    conversationId: "subagent-empty-input",
    cwd: f.project,
    lastUserInput: "",
  }));
  assert.equal(JSON.parse(f.calls.at(-1).body).require_existing, true);

  // Subagent hooks with explicit parentConversationId and invalid hooks emit zero calls.
  const count = f.calls.length;
  for (const [name, input] of [
    ["Stop", JSON.stringify({
      conversationId: "subagent-with-parent",
      parentConversationId: "delegation-parent",
      cwd: f.project,
      executionNum: 1,
      fullyIdle: true,
      terminationReason: "NO_TOOL_CALL",
    })],
    ["PreToolUse", JSON.stringify(payload)],
    ["Unknown", JSON.stringify(payload)],
    ["Stop", '{"conversationId":"safe","toolCall":{"secret":1,"secret":2}}'],
    ["Stop", '{"conversationId":"safe","hookEventName":"PostInvocation"}'],
    ["Stop", JSON.stringify({ ...payload, lastUserInput: "x".repeat(1024 * 1024) })],
  ]) {
    await f.invoke("antigravity", name, input);
  }
  await f.invoke("antigravity", "Stop", "{", { stall: true });
  assert.equal(f.calls.length, count);

  f.withholdResponse();
  const started = performance.now();
  await f.invoke("antigravity", "Stop", JSON.stringify(payload));
  assert(performance.now() - started < 1000, "host must not wait for the daemon");
  assert.equal(f.calls.length, count + 1);
});

test("official status lines read only with consent and send only numeric quota windows", { skip: unsupported }, async t => {
  const f = await fixture(t);
  const configPath = path.join(f.support, "runtime.json");
  const writeConfig = config => fs.writeFile(configPath, JSON.stringify({ schemaVersion: 1, ...config }), { mode: 0o600 });
  const samples = [
    ["claude", "claude-code", { rate_limits: { five_hour: { used_percentage: 99.875, resets_at: 2000000000 } } },
      [{ key: "five_hour", remaining_percent: 0.125, reset_at: 2000000000 }]],
    ["antigravity", "antigravity", { quota: { gemini: { remaining_fraction: 0.94 }, claude: { remaining_amount: 40 } } },
      [{ key: "gemini", remaining_percent: 94 }]],
  ];
  await writeConfig({});
  for (const [host, , sample] of samples) await f.invoke(host, "statusline", JSON.stringify(sample));
  assert.deepEqual(f.calls, []);
  await writeConfig({ claude: { statusLineQuotaAccessEnabled: true }, antigravity: { cliStatusLineQuotaAccessEnabled: true } });
  for (const [host, platform, sample, windows] of samples) {
    const previous = f.calls.length;
    await f.invoke(host, "statusline", JSON.stringify({ ...sample, email: PRIVATE_FIELD, transcript_path: PRIVATE_FIELD }));
    assert.deepEqual(f.calls.slice(previous).map(call => [call.method, call.path]), [["HEAD", "/quota/" + platform], ["POST", "/quota"]]);
    const call = f.calls.at(-1);
    assert.equal(call.auth, "Bearer " + TOKEN);
    const { observed_at_ms, ...observation } = JSON.parse(call.body);
    assert.ok(Number.isSafeInteger(observed_at_ms));
    assert.deepEqual(observation, { platform, sample: { windows } });
  }
  await f.invoke("antigravity", "statusline", '{"agent_state":"authenticating"}');
  assert.equal(JSON.parse(f.calls.at(-1).body).clear, true);
  await f.invoke("claude", "Notification", '{"notification_type":"auth_success"}');
  assert.equal(JSON.parse(f.calls.at(-1).body).clear, true);
  f.withholdResponse();
  const before = f.calls.length;
  await f.invoke("claude", "statusline", JSON.stringify(samples[0][2]));
  assert.deepEqual(f.calls.slice(before).map(call => call.method), ["HEAD"]);
});

test("native Codex, Claude, and Grok Build binaries drop malformed/ephemeral inputs locally and stay bounded on stalled HTTP or full stdout pipe", { skip: unsupported }, async (t) => {
  const f = await fixture(t);

  // 1. Codex ephemeral desktop threads (null/empty transcript_path), subagents, and malformed JSON emit zero HTTP calls.
  const beforeCodex = f.calls.length;
  const eph = "00000000-0000-4000-8000-000000000099";
  for (const [event, extra] of [
    ["SessionStart", { session_id: eph, source: "startup", transcript_path: null }],
    ["UserPromptSubmit", { session_id: eph, turn_id: "e1", transcript_path: null }],
    ["Stop", { session_id: eph, turn_id: "e1", transcript_path: "" }],
    ["Stop", { session_id: eph, turn_id: "e2", agent_id: "child", transcript_path: "/tmp/t.jsonl" }],
    ["PreToolUse", { session_id: eph, turn_id: "e2", tool_name: "other", transcript_path: "/tmp/t.jsonl" }],
    ["Stop", { session_id: eph, turn_id: "e2", prompt: "x".repeat(64 * 1024), transcript_path: "/tmp/t.jsonl" }],
  ]) {
    await f.invoke("codex", event, JSON.stringify({ cwd: f.project, hook_event_name: event, ...extra }));
  }
  await f.invoke("codex", "Stop", '{"tool_input":{"ignored":1,"ignored":2}}');
  await f.invoke("codex", "Stop", "{", { stall: true });
  assert.equal(f.calls.length, beforeCodex, "Codex helper must drop ephemeral, subagent, oversized, and malformed inputs locally");

  // 2. Claude malformed agent_id and tool_use_id payloads are dropped locally (zero HTTP calls).
  const claudeId = "claude-e2e-approval-isolation";
  const droppedBefore = f.calls.length;
  for (const badAgentId of ["x".repeat(129), "", null]) {
    await f.invoke("claude", "PermissionDenied", JSON.stringify({
      hook_event_name: "PermissionDenied", session_id: claudeId, cwd: f.project, agent_id: badAgentId,
    }));
  }
  for (const badToolUseId of ["x".repeat(257), "", null]) {
    await f.invoke("claude", "PermissionDenied", JSON.stringify({
      hook_event_name: "PermissionDenied", session_id: claudeId, cwd: f.project, tool_name: "Bash", tool_use_id: badToolUseId,
    }));
  }
  assert.equal(f.calls.length, droppedBefore, "malformed agent_id/tool_use_id must be dropped locally without emitting HTTP events");

  // 3. HEAD /projects succeeds (204) while POST /event stalls -> helper exits within its ~1s end-to-end budget.
  const mainId = "00000030-0000-4000-8000-000000000001";
  f.withholdPostOnly();
  const postCallsBefore = f.calls.length;
  const started = performance.now();
  await f.invoke("grok-build", "beforeSubmitPrompt", JSON.stringify({
    hook_event_name: "beforeSubmitPrompt", conversation_id: mainId, workspace_roots: [f.project],
  }));
  const elapsed = performance.now() - started;
  assert(elapsed >= 850 && elapsed < 1450, `expected ~1s bounded exit on stalled POST, got ${elapsed}ms`);
  assert.equal(f.calls.slice(postCallsBefore).some(c => c.method === "POST"), true, "must reach stalled POST /event");

  // 4. Full unread stdout pipe (topped off to the last byte, parent write-fd kept open):
  // proves bounded exit under Antigravity Stop (340ms), Grok workspaceOpen (500ms), and Grok afterAgentThought (1s),
  // verifies sampled + post-exit shared O_NONBLOCK flag preservation (including a real concurrent sibling pipe writer),
  // and verifies normal readable stdout returns exact neutral JSON.
  const fullPipeCases = [
    ["antigravity", "Stop", "0.75", "{\"decision\":\"allow\"}\n"],
    ["grok-build", "workspaceOpen", "0.90", "{}\n"],
    ["grok-build", "afterAgentThought", "1.45", "{}\n"],
  ];
  for (const [host, hookEvent, maxSeconds, expectedJson] of fullPipeCases) {
    const fullPipeCheck = spawn("python3", ["-c", `
import fcntl, os, subprocess, sys, threading, time
binary, project, host, event, max_s, expected = sys.argv[1:7]

# Normal readable stdout control returns exact neutral JSON response.
ok = subprocess.run([binary, "fixture-hook", host, event], input=b"{}", capture_output=True, cwd=project, timeout=2.5)
assert ok.returncode == 0, f"{host}/{event} normal rc={ok.returncode}"
assert ok.stdout.decode() == expected, f"{host}/{event} expected {expected!r}, got {ok.stdout!r}"

def run_full_pipe(observe_flags, concurrent_writer):
    r, w = os.pipe()
    orig_flags = fcntl.fcntl(w, fcntl.F_GETFL)
    os.set_blocking(w, False)
    for chunk in (b"x" * 4096, b"x" * 64, b"x"):
        while True:
            try:
                os.write(w, chunk)
            except BlockingIOError:
                break
    fcntl.fcntl(w, fcntl.F_SETFL, orig_flags)
    stop = threading.Event()
    saw_nonblock = False
    writer_eagain = False
    samples = 0
    t_obs = None
    t_writer = None
    w_dup = os.dup(w) if concurrent_writer else None
    if observe_flags:
        def observer():
            nonlocal saw_nonblock, samples
            while not stop.is_set():
                cur = fcntl.fcntl(w, fcntl.F_GETFL)
                samples += 1
                if (cur & os.O_NONBLOCK) != (orig_flags & os.O_NONBLOCK):
                    saw_nonblock = True
                time.sleep(0.0005)
        t_obs = threading.Thread(target=observer, daemon=True)
        t_obs.start()
    if concurrent_writer:
        def sibling_writer():
            nonlocal writer_eagain
            try:
                os.write(w_dup, b"S")
            except BlockingIOError:
                writer_eagain = True
            except OSError:
                pass
        t_writer = threading.Thread(target=sibling_writer, daemon=True)
        t_writer.start()
    t0 = time.monotonic()
    proc = subprocess.Popen([binary, "fixture-hook", host, event], stdin=subprocess.PIPE, stdout=w, stderr=subprocess.PIPE, cwd=project)
    proc.stdin.write(b"{}")
    proc.stdin.close()
    rc = proc.wait(timeout=2.5)
    dt = time.monotonic() - t0
    if t_obs is not None:
        stop.set()
        t_obs.join(timeout=0.5)
    after_flags = fcntl.fcntl(w, fcntl.F_GETFL)
    if concurrent_writer:
        os.read(r, 4096)
        t_writer.join(timeout=1.0)
        assert not t_writer.is_alive(), f"{host}/{event} concurrent writer did not exit cleanly"
        os.close(w_dup)
    os.close(w)
    os.close(r)
    mode = "concurrent" if concurrent_writer else ("observed" if observe_flags else "static")
    assert rc == 0, f"{host}/{event} ({mode}) bad rc={rc}"
    assert dt < float(max_s), f"{host}/{event} ({mode}) blocked on full stdout pipe: {dt:.3f}s >= {max_s}s"
    assert not saw_nonblock, f"{host}/{event} ({mode}) flipped shared stdout O_NONBLOCK (sampled)"
    assert not writer_eagain, f"{host}/{event} ({mode}) caused BlockingIOError on concurrent blocking writer"
    assert (not observe_flags) or samples > 0, f"{host}/{event} ({mode}) observer did not sample"
    assert (after_flags & os.O_NONBLOCK) == (orig_flags & os.O_NONBLOCK), f"{host}/{event} ({mode}) mutated shared stdout O_NONBLOCK"

run_full_pipe(False, False)
run_full_pipe(True, True)
`, f.binary, f.project, host, hookEvent, maxSeconds, expectedJson], { timeout: 6000 });
    const [pipeRc] = await once(fullPipeCheck, "close");
    assert.equal(pipeRc, 0, `${host}/${hookEvent} must stay bounded and preserve shared fd flags on full stdout pipe`);
  }
});
