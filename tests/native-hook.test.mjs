import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const TOKEN = "s".repeat(48);
const PRIVATE_FIELD = "native-private-field-sentinel";
const CLAUDE = {
  SessionStart: ["idle", { source: "startup" }],
  CwdChanged: ["running", {}],
  Notification: ["waiting_approval", { notification_type: "permission_prompt" }],
  PermissionRequest: ["waiting_approval", {}],
  PreToolUse: ["waiting_input", { tool_name: "AskUserQuestion" }],
  UserPromptSubmit: ["running", {}],
  PostToolUse: ["running", { tool_name: "Read" }],
  PostToolUseFailure: ["failed", {}],
  SubagentStart: ["running", { agent_id: "fixture-worker" }],
  SubagentStop: ["inactive", { agent_id: "fixture-worker" }],
  TeammateIdle: ["inactive", { teammate_name: "fixture-team" }],
  Stop: ["completed", { background_tasks: [], session_crons: [] }],
  StopFailure: ["failed", {}],
  SessionEnd: ["inactive", {}],
};
const GROK_BUILD = {
  beforeSubmitPrompt: ["running", {}],
  preToolUse: ["waiting_input", { tool_name: "AskQuestion" }],
  postToolUse: ["running", {}], afterAgentThought: ["running", {}],
  stop: ["waiting_confirm", { status: "completed" }], sessionEnd: ["inactive", {}],
};

async function fixture(t, { deliver } = {}) {
  const parent = await fs.realpath(os.tmpdir());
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
  await write("native-hook-roots.json", JSON.stringify({ schema_version: 1, project_search_roots: [root] }));
  const calls = [];
  let withholdResponse = false;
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
      if (withholdResponse) return;
      const status = deliver && entry.method === "POST" ? await deliver(entry) : 204;
      response.writeHead(status, { Connection: "keep-alive" }).end();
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
  return { project, support, calls, invoke, withholdResponse: () => { withholdResponse = true; } };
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
    assert.equal(JSON.parse(delivered[0].body).status, expected, name);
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
    assert.equal(JSON.parse(event.body).status, expected, name);
  }
  for (const extra of [
    { status: "completed", project_id: "shared-project" },
    { generation_id: "turn", status: "unknown" },
    { conversation_id: "session", status: "" },
    { session_id: "session" },
  ]) {
    const before = f.calls.length;
    await f.invoke("grok-build", "stop", JSON.stringify({hook_event_name: "stop", workspace_roots: [f.project], ...extra}));
    assert.deepEqual(f.calls.slice(before).map(call => call.method), ["HEAD", "HEAD"]);
    assert.match(f.calls.at(-1).receipt, /:event_ignored$/u);
  }
  for (const [status, expected] of [["failure", "failed"], ["cancelled", "idle"], ["done", "waiting_confirm"]]) {
    const before = f.calls.length;
    await f.invoke("grok-build", "stop", JSON.stringify({
      hook_event_name: "stop", generation_id: "standalone-turn", workspace_roots: [f.project], status,
    }));
    const delivery = f.calls.slice(before);
    assert.deepEqual(delivery.map(call => call.method), ["HEAD", "POST"]);
    const event = JSON.parse(delivery[1].body);
    assert.equal(event.status, expected);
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

test("Antigravity admits only five hooks and sends no private fields or fallback cwd", { skip: unsupported }, async (t) => {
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
    ["SessionStart", "idle"], ["PreInvocation", "running"], ["PostToolUse", "running"],
    ["PostInvocation", "running"], ["Stop", "waiting_confirm"],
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
    assert.equal(event.status, expected);
    assert.equal(event.project_id, "hook-fixture-project");
    assert.equal(event.task_id, payload.conversationId);
    assert.equal(event.antigravity_execution_num, name === "Stop" ? 7 : undefined);
  }
  for (const name of ["PreInvocation", "Stop"]) {
    const before = f.calls.length;
    await f.invoke("antigravity", name, JSON.stringify({
      ...payload, hookEventName: name, lastUserInput: PRIVATE_FIELD.repeat(8192),
    }));
    assert.equal(f.calls.length, before + 1);
    assert(!f.calls.at(-1).body.includes(PRIVATE_FIELD));
    assert.equal(JSON.parse(f.calls.at(-1).body).antigravity_user_initiated, true);
  }
  await f.invoke("antigravity", "SessionStart", JSON.stringify({
    ...payload, workspacePaths: [f.project, "/other/project"], cwd: f.project,
  }));
  const unlinked = JSON.parse(f.calls.at(-1).body);
  assert.equal(unlinked.status, "presence");
  assert.equal(unlinked.project_id, "antigravity-unlinked");
  assert.equal(unlinked.cwd, "");

  const count = f.calls.length;
  for (const [name, input] of [
    ["PreToolUse", JSON.stringify(payload)],
    ["Unknown", JSON.stringify(payload)],
    ["Stop", '{"conversationId":"safe","toolCall":{"secret":1,"secret":2}}'],
    ["Stop", '{"conversationId":"safe","hookEventName":"PostInvocation"}'],
    ["Stop", JSON.stringify({...payload, lastUserInput: "x".repeat(1024 * 1024)})],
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

test("Antigravity native parent lifecycle folds a process-identified Codex child then releases it", { skip: unsupported }, async (t) => {
  const { buildDaemonApp } = await import("../packages/daemon/dist/app.js");
  const { resolveMacosProcessOrchestration } = await import("../packages/platform/src/macos/process-snapshot-broker.mjs");
  const daemon = await buildDaemonApp({ accessToken: TOKEN });
  t.after(() => daemon.close());
  const headers = { authorization: `Bearer ${TOKEN}` };
  const hookReplies = [];
  const f = await fixture(t, { async deliver(entry) {
    const reply = await daemon.inject({ method: "POST", url: "/event", headers, payload: JSON.parse(entry.body) });
    hookReplies.push(reply.statusCode);
    return reply.statusCode;
  } });
  const parent = { conversationId: "delegation-parent", cwd: f.project, lastUserInput: "fixture-user-prompt" };
  await f.invoke("antigravity", "PreInvocation", JSON.stringify(parent));
  // Subagent hooks (explicit parentConversationId or empty lastUserInput) must never
  // create a second conversation or emit a false yellow waiting_confirm reminder.
  await f.invoke("antigravity", "Stop", JSON.stringify({
    conversationId: "subagent-with-parent",
    parentConversationId: "delegation-parent",
    cwd: f.project,
    executionNum: 1,
    fullyIdle: true,
    terminationReason: "NO_TOOL_CALL",
  }));
  await f.invoke("antigravity", "PreInvocation", JSON.stringify({
    conversationId: "subagent-empty-input",
    cwd: f.project,
    lastUserInput: "",
  }));
  await f.invoke("antigravity", "Stop", JSON.stringify({
    conversationId: "subagent-empty-input",
    cwd: f.project,
    executionNum: 1,
    fullyIdle: true,
    terminationReason: "NO_TOOL_CALL",
  }));
  const afterSubagents = (await daemon.inject({ url: "/projects", headers })).json().data.flatMap(project => project.tasks);
  assert.deepEqual(afterSubagents.map(task => task.task_id), ["delegation-parent"]);
  assert.equal(afterSubagents[0].current_status, "running");
  const processRows = [
    { pid: 20, parentPid: 10, commandName: "/Applications/Antigravity.app/Contents/MacOS/Antigravity" },
    { pid: 21, parentPid: 20, commandName: "/fixture/bin/codex" },
  ];
  const delegation = resolveMacosProcessOrchestration(processRows, 21, { selfAgent: "codex-desktop" });
  assert.equal(delegation.orchestratorAgent, "antigravity");
  const childPayload = {
    project_id: "hook-fixture-project", agent: "codex-desktop", task_id: "codex-cli-process-21-0123456789abcdef",
    status: "running", source: "codex-cli-adapter", platform: "macos",
    orchestrator_agent: delegation.orchestratorAgent, delegation_origin: delegation.delegationOrigin,
  };
  const postChild = () => daemon.inject({ method: "POST", url: "/event", headers, payload: childPayload });
  assert.equal((await postChild()).statusCode, 200);
  const snapshot = async () => (await daemon.inject({ url: "/projects", headers })).json().data.flatMap(project => project.tasks);
  assert.deepEqual((await snapshot()).map(task => task.agent), ["antigravity"]);
  assert.deepEqual((await snapshot())[0].delegated_agents, ["codex-desktop"]);
  await f.invoke("antigravity", "PreInvocation", JSON.stringify(parent));
  assert.deepEqual((await snapshot())[0].delegated_agents, ["codex-desktop"]);
  await f.invoke("antigravity", "Stop", JSON.stringify({
    ...parent, executionNum: 4, fullyIdle: true, terminationReason: "NO_TOOL_CALL",
  }));
  assert.equal(hookReplies.every(code => code === 200), true);
  assert.equal(hookReplies.length, 5);
  const final = await snapshot();
  assert.equal(final.find(task => task.agent === "antigravity").current_status, "waiting_confirm");
  assert.equal(final.some(task => task.agent === "codex-desktop"), false);
  assert(final.every(task => !task.delegated_agents));
  await f.invoke("antigravity", "PreInvocation", JSON.stringify(parent));
  assert.equal((await postChild()).statusCode, 200);
  assert.deepEqual((await snapshot()).map(task => [task.agent, task.delegated_agents]), [["antigravity", undefined]]);
});

test("official status lines read only with consent and send only numeric quota windows", {skip: unsupported}, async t => {
  const f = await fixture(t);
  const configPath = path.join(f.support, "runtime.json");
  const writeConfig = config => fs.writeFile(configPath, JSON.stringify({schemaVersion: 1, ...config}), {mode: 0o600});
  const samples = [
    ["claude", "claude-code", {rate_limits: {five_hour: {used_percentage: 99.875, resets_at: 2000000000}}},
      [{key: "five_hour", remaining_percent: 0.125, reset_at: 2000000000}]],
    ["antigravity", "antigravity", {quota: {gemini: {remaining_fraction: 0.94}, claude: {remaining_amount: 40}}},
      [{key: "gemini", remaining_percent: 94}]],
  ];
  await writeConfig({});
  for (const [host, , sample] of samples) await f.invoke(host, "statusline", JSON.stringify(sample));
  assert.deepEqual(f.calls, []);
  await writeConfig({claude: {statusLineQuotaAccessEnabled: true}, antigravity: {cliStatusLineQuotaAccessEnabled: true}});
  for (const [host, platform, sample, windows] of samples) {
    const previous = f.calls.length;
    await f.invoke(host, "statusline", JSON.stringify({...sample, email: PRIVATE_FIELD, transcript_path: PRIVATE_FIELD}));
    assert.deepEqual(f.calls.slice(previous).map(call => [call.method, call.path]), [["HEAD", "/quota/" + platform], ["POST", "/quota"]]);
    const call = f.calls.at(-1);
    assert.equal(call.auth, "Bearer " + TOKEN);
    const {observed_at_ms, ...observation} = JSON.parse(call.body);
    assert.ok(Number.isSafeInteger(observed_at_ms));
    assert.deepEqual(observation, {platform, sample: {windows}});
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

test("Codex native hook, watcher and daemon keep foreground chat independent from a background completion", {skip: unsupported}, async t => {
  const {buildDaemonApp} = await import("../packages/daemon/dist/app.js");
  const {codexUnreadCompletionId} = await import("../adapters/codex-desktop/dist/cold-boot-unread-enhancer.js");
  const {markInactiveCodexTasks} = await import("../adapters/codex-desktop/dist/watcher.js");
  const app = await buildDaemonApp({accessToken: TOKEN});
  t.after(() => app.close());
  const headers = {authorization: `Bearer ${TOKEN}`};
  const post = async payload => {
    const response = await app.inject({method: "POST", url: "/event", headers, payload});
    assert.equal(response.statusCode, 200, response.body);
    return response.statusCode;
  };
  const snapshot = async () => (await app.inject({method: "GET", url: "/projects", headers: {...headers, "x-coding-lights-watcher-lease": "codex-macos"}})).json();
  const f = await fixture(t, {deliver: entry => post(JSON.parse(entry.body))});
  const a = "00000000-0000-4000-8000-000000000001", b = "00000000-0000-4000-8000-000000000002";
  const base = {cwd: f.project, prompt: PRIVATE_FIELD, transcript_path: PRIVATE_FIELD,
    tool_input: {text: PRIVATE_FIELD}, last_assistant_message: PRIVATE_FIELD};
  const send = (id, event, turn, extra = {}) => f.invoke("codex", event, JSON.stringify({
    ...base, session_id: id, hook_event_name: event, turn_id: turn, ...extra,
  }));
  const task = async id => (await snapshot()).data.flatMap(p => p.tasks).find(row => row.task_id === id);
  const evidence = {desktopRunning: true, mapped: new Set([a, b]), unread: new Set(), views: new Map(),
    processes: new Map(), readScope: "fixture-account-and-host", observedUnread: new Map()};
  const poll = async (reports = []) => {
    const ok = await markInactiveCodexTasks(new Set(), undefined,
      async () => ({ok: true, status: 200, data: await snapshot()}),
      async (name, status, message, cwd, id, source, tty, timestamp, _force, completion, generation, project) => {
        await post({project_id: project || "hook-fixture-project", project_name: name, cwd, task_id: id, source, status,
          agent: "codex-desktop", platform: "macos", message, terminal_tty: tty,
          ...(timestamp ? {timestamp} : {}), ...(completion ? {completion_id: completion} : {}),
          ...(generation ? {expected_generation: generation} : {})});
        return "delivered";
      }, reports, undefined, "complete", undefined, evidence);
    assert.equal(ok, true, JSON.stringify((await snapshot()).data.flatMap(project => project.tasks.map(task => [task.task_id, task.source, task.updated_at]))));
  };
  const eph = "00000000-0000-4000-8000-000000000099";
  for (const [event, turn, extra] of [
    ["SessionStart", undefined, {source: "startup", transcript_path: null}],
    ["UserPromptSubmit", "e1", {transcript_path: null}],
    ["Stop", "e1", {transcript_path: null}],
    ["Stop", "e2", {transcript_path: ""}],
  ]) {
    await send(eph, event, turn, extra);
  }
  assert.equal(await task(eph), undefined, "ephemeral desktop internal threads with null/empty transcript_path must not appear");
  await send(a, "SessionStart", undefined, {source: "startup"});
  await send(a, "UserPromptSubmit", "a1");
  await send(b, "UserPromptSubmit", "b1");
  await send(b, "PermissionRequest", "b1");
  assert.equal((await task(b)).current_color, "green");
  await send(b, "PreToolUse", "b1", {tool_name: "request_user_input"});
  assert.equal((await task(b)).current_status, "waiting_input");
  await send(b, "PermissionRequest", "b1");
  assert.equal((await task(b)).current_status, "waiting_input");
  const toolCwd = await fs.mkdtemp(path.join(path.dirname(f.project), "output-"));
  await send(b, "PostToolUse", "b1", {cwd: toolCwd});
  assert.equal((await task(b)).current_status, "running");
  assert.equal((await task(b)).cwd, f.project);
  await send(b, "Stop", "b1");
  const first = await task(b);
  assert.equal(first.current_status, "waiting_confirm");
  const sampling = {kind: "sampling", thread_id: b};
  for (const extra of [
    {kind: "background_compaction"}, {kind: "foreground_compaction"}, {thread_id: a},
    {agent_id: a}, {transcript_path: null},
  ]) {
    await send(b, "PreModelRequest", "b1", {...sampling, ...extra});
    assert.equal((await task(b)).generation, first.generation);
  }
  await send(b, "PreModelRequest", "b1", sampling);
  assert.equal((await task(b)).current_status, "running");
  assert.equal((await task(b)).current_color, "green");
  await send(b, "Stop", "b1");
  const done = await task(b);
  assert.equal(done.current_status, "waiting_confirm");
  assert.notEqual(done.completion_id, first.completion_id);
  evidence.views.set(a, Date.now());
  await poll();
  assert.equal((await task(b)).generation, done.generation);
  evidence.unread.add(b);
  const sqlite = {projectName: "Fixture", projectPath: f.project, taskId: b, source: "codex_desktop_unread",
    status: "waiting_confirm", message: "Codex 有未读结果", completionId: codexUnreadCompletionId(b)};
  await poll([sqlite]);
  assert.equal((await task(b)).completion_id, done.completion_id);
  evidence.mapped.delete(b); // Exact host view is sufficient before SQLite maps the thread.
  evidence.views.set(b, Date.now());
  await poll([sqlite]);
  const viewed = await task(b);
  assert.equal(viewed.current_status, "confirmed");
  await poll([]);
  assert.equal((await task(b)).generation, viewed.generation);
  assert.equal((await task(a)).current_status, "running");
  await send(b, "UserPromptSubmit", "b2");
  await send(b, "Stop", "b1"); // delayed previous turn
  await poll([sqlite]);
  assert.equal((await task(b)).current_status, "running");
  await send(b, "Stop", "b2");
  evidence.views.clear();
  evidence.mapped.add(b);
  await poll([sqlite]); // bind the observed unread to this exact completion
  evidence.unread.delete(b);
  await poll();
  assert.equal((await task(b)).current_status, "confirmed");
  await send(a, "Interrupt", "a1", {reason: "interrupt"});
  assert.equal((await task(a)).current_status, "idle");
  await send(a, "SessionEnd", undefined, {reason: "exit"});
  assert.equal(await task(a), undefined);
  assert.ok(f.calls.every(entry => !entry.body.includes(PRIVATE_FIELD)));
  const count = f.calls.length;
  await send(b, "Stop", "b2", {agent_id: "child"});
  await send(b, "PreToolUse", "b2", {tool_name: "other"});
  await send(b, "Stop", "b2", {prompt: "x".repeat(64 * 1024)});
  await f.invoke("codex", "Stop", '{"tool_input":{"ignored":1,"ignored":2}}');
  await f.invoke("codex", "Stop", "{", {stall: true});
  assert.equal(f.calls.length, count);
});

test("four native hooks deliver through the loopback daemon to the same desktop REST and WS schema", {skip: unsupported}, async t => {
  const { buildDaemonApp } = await import("../packages/daemon/dist/app.js");
  const { decodeDesktopProjectsResponse, decodeDaemonWebSocketMessage } = await import("../packages/shared/dist/index.js");
  const { createRequire } = await import("node:module");
  const { WebSocket } = createRequire(new URL("../packages/daemon/package.json", import.meta.url))("ws");
  const app = await buildDaemonApp({ accessToken: TOKEN });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  const origin = "tauri://localhost";
  const ws = new WebSocket(base.replace("http:", "ws:") + "/stream", ["coding-lights", "coding-lights.auth." + TOKEN], { origin });
  const frames = [];
  ws.on("message", data => frames.push(data.toString()));
  try {
    await once(ws, "open");
    const f = await fixture(t);
    await fs.writeFile(path.join(f.support, "fixture-port"), new URL(base).port + "\n");
    const id = "00000000-0000-4000-8000-000000000099";
    const hooks = [
      ["claude", "UserPromptSubmit", "claude-code", { session_id: "wire-claude" }],
      ["grok-build", "beforeSubmitPrompt", "grok-build", { conversation_id: "wire-grok-build", workspace_roots: [f.project] }],
      ["codex", "UserPromptSubmit", "codex-desktop", { session_id: id, turn_id: "wire-turn" }],
      ["antigravity", "PreInvocation", "antigravity", { conversationId: "wire-antigravity", lastUserInput: "fixture" }],
    ];
    for (const [host, event, agent, extra] of hooks) {
      await f.invoke(host, event, JSON.stringify({ cwd: f.project, hook_event_name: event, ...extra }));
      const res = await fetch(base + "/projects", { headers: { origin, authorization: "Bearer " + TOKEN } });
      assert.equal(res.status, 200);
      const page = decodeDesktopProjectsResponse(await res.json());
      assert.ok(page?.data.flatMap(project => project.tasks).some(task => task.agent === agent), host);
      const matching = () => frames.map(decodeDaemonWebSocketMessage).find(
        frame => frame?.type === "projects_snapshot" && frame.revision === page.revision,
      );
      for (let i = 0; i < 100 && !matching(); i++) await delay(10);
      const frame = matching();
      assert.ok(frame, host);
      assert.deepEqual(frame.projects, page.data);
      assert.equal(frame.daemon_epoch, page.daemon_epoch);
      assert.equal(frame.global_color, page.global_color);
      assert.ok(frames.every(raw => decodeDaemonWebSocketMessage(raw) !== null));
    }
  } finally {
    ws.terminate();
    await app.close();
  }
});
