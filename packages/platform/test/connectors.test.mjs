import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("a private connector goes from approval to desktop events and removal without a host hook", async t => {
  const {spawnSync} = await import("node:child_process");
  const {fileURLToPath} = await import("node:url");
  const {loadLocalConnectors} = await import("../../daemon/dist/adapters/connector.js");
  const {buildDaemonApp} = await import("../../daemon/dist/app.js");
  const {decodeDesktopProjectsResponse, resolveToolDescriptor, __resetToolDescriptorsForTests} =
    await import("../../shared/dist/index.js");
  const {sendObservation} = await import("../../../scripts/connect.mjs");
  const {readSignal} = await import("../../../scripts/connectors/hardware.mjs");
  const support = fs.mkdtempSync(path.join(os.tmpdir(), "cl-connect-test-"));
  t.after(() => { __resetToolDescriptorsForTests(); fs.rmSync(support, {recursive: true, force: true}); });
  const cli = fileURLToPath(new URL("../../../scripts/connect.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {encoding: "utf8", timeout: 10000});
  const dir = path.join(support, "connectors");
  const id = "local-" + crypto.randomUUID().slice(0, 8);
  const example = path.join(support, "new-tool.json");
  fs.writeFileSync(example, JSON.stringify({version: 1, id, name: "Local Studio", events: {
    TurnStarted: "running", HumanApprovalRequired: "waiting_approval", Question: "waiting_input",
    ReplyReady: "waiting_confirm", Interrupted: "failed", SessionClosed: "inactive",
  }}));
  assert.equal(resolveToolDescriptor(id), undefined);
  const checked = run("check", example);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /replay quiet, next reply yellow, stale receipt rejected/u);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(run("enable", example, support).status, 0);
  assert.notEqual(run("enable", example, support).status, 0);
  const config = path.join(dir, id + ".coding-lights.json");
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  fs.chmodSync(config, 0o644);
  loadLocalConnectors(support);
  assert.equal(resolveToolDescriptor(id), undefined);
  fs.chmodSync(config, 0o600);
  const manifest = JSON.parse(fs.readFileSync(example, "utf8"));
  for (const changes of [{id: "codex"}, {id: "copy", name: "Claude"}, {id: "extra", command: "unused"},
    {id: "confirmation", events: {Read: "confirmed"}}, {id: "unknown", version: 2}]) {
    fs.writeFileSync(path.join(dir, changes.id + ".coding-lights.json"), JSON.stringify({...manifest, ...changes}), {mode: 0o600});
  }
  const link = path.join(support, "outside.coding-lights.json");
  fs.writeFileSync(link, JSON.stringify({...manifest, id: "linked"}), {mode: 0o600});
  fs.symlinkSync(link, path.join(dir, "linked.coding-lights.json"));
  assert.notEqual(run("disable", "linked", support).status, 0);
  assert.notEqual(run("disable", "../outside", support).status, 0);
  assert.ok(fs.existsSync(link) && fs.lstatSync(path.join(dir, "linked.coding-lights.json")).isSymbolicLink());
  fs.writeFileSync(path.join(dir, "duplicate.coding-lights.json"), '{"version":1,"id":"a","id":"duplicate","name":"New","events":{"Open":"running"}}', {mode: 0o600});
  loadLocalConnectors(support);
  for (const other of ["copy", "extra", "confirmation", "unknown", "linked", "duplicate"]) {
    assert.equal(resolveToolDescriptor(other), undefined);
  }
  assert.equal(resolveToolDescriptor("codex").id, "codex-desktop");
  assert.equal(resolveToolDescriptor(id).display_name, manifest.name);
  const accessToken = "T".repeat(48);
  fs.writeFileSync(path.join(support, "daemon-access-token"), accessToken, {mode: 0o600});
  const app = await buildDaemonApp({accessToken});
  t.after(() => app.close());
  const port = Number(new URL(await app.listen({host: "127.0.0.1", port: 0})).port);
  const headers = {authorization: "Bearer " + accessToken, origin: "tauri://localhost"};
  const snapshot = async () => decodeDesktopProjectsResponse((await app.inject({url: "/projects", headers})).json());
  const send = (event, extra) => sendObservation(id, support,
    JSON.stringify({event, cwd: support, session: "opaque-host-session", ...extra}), port);
  for (const [event, extra] of [["AutomaticReview"], ["ReplyReady"], ["TurnStarted", {body: "ignored"}],
    ["TurnStarted", {agent: "codex-desktop"}], ["TurnStarted", {cwd: "relative"}]]) {
    await assert.rejects(send(event, extra));
  }
  assert.deepEqual((await snapshot()).data, []);
  await send("TurnStarted");
  assert.equal((await snapshot()).global_color, "green");
  assert.equal(await readSignal(support, port), "green");
  await send("Interrupted");
  assert.equal(await readSignal(support, port), "red");
  await send("TurnStarted");
  await send("Question");
  assert.equal((await snapshot()).data[0].tasks[0].current_status, "waiting_input");
  await send("HumanApprovalRequired");
  assert.equal((await snapshot()).global_color, "yellow");
  assert.equal(await readSignal(support, port), "yellow");
  const tokenFile = path.join(support, "daemon-access-token");
  fs.chmodSync(tokenFile, 0o644);
  assert.equal(await readSignal(support, port), "offline");
  fs.chmodSync(tokenFile, 0o600);
  assert.equal(await readSignal(support, port), "yellow");
  await send("TurnStarted");
  const reply = {completion: "result-id"};
  await send("ReplyReady", reply);
  const task = (await snapshot()).data[0].tasks[0];
  assert.equal(task.agent, id);
  assert.equal(task.current_status, "waiting_confirm");
  assert.doesNotMatch(JSON.stringify(task), /opaque-host-session|result-id/u);
  const ack = {project_id: task.project_id, task_id: task.task_id, agent: id, status: "confirmed",
    platform: "macos", source: "ui_user_ack", completion_id: task.completion_id, expected_generation: task.generation};
  const confirm = async () => (await app.inject({method: "POST", url: "/event", headers, payload: ack})).statusCode;
  for (const completion_id of [undefined, "0".repeat(64)]) {
    const payload = {...ack, completion_id};
    assert.equal((await app.inject({method: "POST", url: "/event", headers, payload})).statusCode, 409);
    assert.equal((await snapshot()).global_color, "yellow");
  }
  assert.equal(await confirm(), 200);
  await send("ReplyReady", reply);
  assert.equal((await snapshot()).global_color, "green");
  await send("TurnStarted");
  await send("ReplyReady", {completion: "next-result"});
  assert.equal(await confirm(), 409);
  assert.equal((await snapshot()).global_color, "yellow");
  await send("SessionClosed");
  assert.deepEqual((await snapshot()).data, []);
  fs.writeFileSync(config, "{");
  await assert.rejects(send("TurnStarted"));
  assert.equal(run("disable", id, support).status, 0);
  assert.ok(!fs.existsSync(config) && fs.existsSync(example));
  await assert.rejects(send("TurnStarted"));
  __resetToolDescriptorsForTests();
  loadLocalConnectors(support);
  assert.equal(resolveToolDescriptor(id), undefined);
});

test("the standalone hardware receiver reads a pipe and turns off at EOF", async () => {
  const {spawnSync} = await import("node:child_process");
  const {fileURLToPath} = await import("node:url");
  const file = fileURLToPath(new URL("../../../examples/hardware/indicator.mjs", import.meta.url));
  const input = JSON.stringify({version: 1, simulated: true, signal: "yellow", expires_at_ms: Date.now() + 3000});
  const result = spawnSync(process.execPath, [file], {input: input + "\n", encoding: "utf8", timeout: 5000});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /off\n.*yellow.*\n.*off\n$/u);
});

test("interrupting the hardware demo turns it off without waiting for later frames", {
  skip: process.platform === "win32", timeout: 8000,
}, async t => {
  const {spawn} = await import("node:child_process");
  const {once} = await import("node:events");
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    'import {hardware} from "./scripts/connectors/hardware.mjs"; await hardware("demo");'],
    {cwd: new URL("../../../", import.meta.url), stdio: ["ignore", "pipe", "pipe"]});
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
  let output = "";
  let interrupted;
  child.stdout.setEncoding("utf8").on("data", chunk => {
    output += chunk;
    if (!interrupted && output.includes("green")) {
      interrupted = performance.now();
      child.kill("SIGINT");
    }
  });
  const [status] = await once(child, "close");
  assert.equal(status, 0);
  assert.match(output, /green.*\n.*off\n$/u);
  assert.ok(performance.now() - interrupted < 800, "demo stayed alive until the next frame");
});

test("hardware preview clears a broken or expired signal, recovers and goes dark at EOF", async () => {
  const {Readable} = await import("node:stream");
  const {preview, receive} = await import("../../../examples/hardware/indicator.mjs");
  const sample = {version: 1, simulated: false, signal: "green", expires_at_ms: 4000};
  const line = patch => JSON.stringify({...sample, ...patch});
  assert.equal(receive(line({}), 1000).remaining, 3000);
  assert.equal(receive(line({}), 4000), null);
  assert.equal(receive(line({}), 999), null);
  for (const patch of [{version: 2}, {simulated: "no"}, {signal: "offline"}, {signal: "unknown"}]) {
    assert.equal(receive(line(patch), 1500), null);
  }
  const fresh = signal => line({signal, expires_at_ms: Date.now() + 3000}) + "\n";
  const seen = [];
  await preview(Readable.from([fresh("green"), "{\n", fresh("yellow"), fresh("offline"), fresh("red")]),
    frame => seen.push(frame?.signal ?? "off"));
  assert.deepEqual(seen, ["off", "green", "off", "yellow", "off", "red", "off"]);
});

test("draft and sender prepare a new Node host offline, projecting only mapped fields in order", async t => {
  const {spawnSync} = await import("node:child_process");
  const {fileURLToPath, pathToFileURL} = await import("node:url");
  const {setTimeout: delay} = await import("node:timers/promises");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-sender-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const cli = fileURLToPath(new URL("../../../scripts/connect.mjs", import.meta.url));
  const run = (args, input) => spawnSync(process.execPath, [cli, ...args], {input, encoding: "utf8", cwd: dir, timeout: 10000});
  const draft = ["draft", "tiny-cli", "Tiny CLI"];
  for (const input of ['{"read":"confirmed"}', '{"x":"failed","x":"running"}', '{"x":"running","url":"other"}']) {
    const rejected = run(draft, input);
    assert.notEqual(rejected.status, 0);
    assert.equal(rejected.stdout, "");
  }
  const events = {start: "running", finish: "waiting_confirm", exit: "inactive"};
  const result = run(draft, JSON.stringify(events));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {id: "tiny-cli", name: "Tiny CLI", version: 1, events});
  assert.match(result.stderr, /Not mapped.*waiting_approval/);
  assert.match(result.stderr, /stale receipt rejected/);
  assert.deepEqual(fs.readdirSync(dir), []);
  const manifest = path.join(dir, "tool.json");
  fs.writeFileSync(manifest, result.stdout);
  const output = run(["sender", manifest]);
  assert.equal(output.status, 0, output.stderr);
  const module = path.join(dir, "producer.mjs");
  fs.writeFileSync(module, output.stdout);
  const {bind} = await import(pathToFileURL(module).href);
  const helper = path.join(dir, "capture");
  const log = path.join(dir, "events");
  fs.writeFileSync(helper, '#!/bin/sh\n[ "$*" = "send tiny-cli installed" ] || exit 1\n'
    + 'cd "$(/usr/bin/dirname "$0")" || exit 1\n/bin/cat >>events\necho >>events\n', {mode: 0o700});
  const callbacks = bind(helper);
  assert.deepEqual(Object.keys(callbacks), Object.keys(events));
  const turn = {session: "s1", cwd: dir, tty: "ttys001"};
  callbacks.start({...turn, event: "other", completion: "stale", extra: true});
  callbacks.start(null);
  callbacks.finish(turn);
  callbacks.finish({...turn, completion: {id: "not-scalar"}});
  callbacks.start({...turn, session: "x".repeat(16384)});
  callbacks.finish({...turn, completion: "c1"});
  callbacks.exit(turn);
  const rows = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").slice(0, -1) : [];
  for (let i = 0; i < 150 && rows().length < 3; i++) await delay(20);
  assert.deepEqual(rows().map(row => JSON.parse(row)), [
    {...turn, event: "start"}, {...turn, event: "finish", completion: "c1"}, {...turn, event: "exit"},
  ]);
});

// Install only into a private fixture. The fake helper records just the projected envelope.
test("OpenCode relays a finished primary turn once, tolerates a missing helper and protects local edits", async t => {
  const {pathToFileURL} = await import("node:url");
  const {setTimeout: delay} = await import("node:timers/promises");
  const {manageOpenCode, preset} = await import("../../../scripts/connectors/opencode-install.mjs");
  const config = JSON.parse(fs.readFileSync(preset, "utf8"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cl-opencode-"));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const support = path.join(home, "support");
  const host = path.join(home, ".config/opencode");
  const plugins = path.join(host, "plugins");
  const plugin = path.join(plugins, "coding-lights.js");
  const approval = path.join(support, "connectors/opencode.coding-lights.json");
  const helper = path.join(home, "capture events");
  const log = path.join(home, "events");
  const setup = action => manageOpenCode(action, home, support, config, helper);
  fs.mkdirSync(support, {mode: 0o700});
  fs.mkdirSync(host, {recursive: true, mode: 0o700});
  fs.writeFileSync(helper, '#!/bin/sh\n[ "$*" = "send opencode installed" ] || exit 1\n'
    + 'cd "$(/usr/bin/dirname "$0")" || exit 1\n/bin/cat >>events\necho >>events\n', {mode: 0o700});
  fs.symlinkSync(support, plugins);
  assert.throws(() => setup("enable"));
  fs.unlinkSync(plugins);
  fs.rmdirSync(host);
  setup("enable");
  assert.throws(() => setup("enable"));
  const source = fs.readFileSync(plugin, "utf8");
  const {CodingLights} = await import(pathToFileURL(plugin));
  let hooks = await CodingLights();
  const emit = (type, properties) => hooks.event({event: {type, properties}});
  const status = type => emit("session.status", {sessionID: "primary", status: {type}});
  const message = info => emit("message.updated", {info: {sessionID: "primary", ...info}});
  await emit("session.created", {info: {id: "child", parentID: "primary", directory: home}});
  await emit("session.status", {sessionID: "child", status: {type: "busy"}});
  await emit("session.created", {info: {id: "primary", directory: home}});
  await message({role: "user", id: "u1"});
  await status("busy");
  await emit("permission.asked", {sessionID: "primary"});
  const reply = {role: "assistant", id: "a1", parentID: "u1", finish: "stop"};
  await message(reply);
  await status("busy");
  await status("idle");
  await status("busy");
  await message({role: "user", id: "u2"});
  await message({...reply, time: {completed: 1}});
  await message({...reply, id: "a2", parentID: "u2", time: {completed: 2}});
  await status("idle");
  await emit("session.idle", {sessionID: "primary"});
  await emit("session.deleted", {info: {id: "primary"}});
  await message({role: "user", id: "u3"});
  await emit("session.updated", {sessionID: "primary", info: {id: "primary", directory: home}});
  await status("busy");
  await message({...reply, id: "a3", parentID: "u3", time: {completed: 3}});
  await status("idle");
  await emit("session.deleted", {sessionID: "primary"});
  // A record is complete only when the helper has written its newline.
  const lines = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").slice(0, -1) : [];
  const expectEvents = async expected => {
    for (let i = 0; i < 150 && lines().length < expected.length; i++) await delay(20);
    assert.deepEqual(lines().map(line => JSON.parse(line)), expected.map(event =>
      ({session: "primary", cwd: home, ...(typeof event === "string" ? {event} : event)})));
  };
  const expected = ["started", "cancelled", "started", {event: "reply", completion: "a2"}, "closed",
    "started", {event: "reply", completion: "a3"}, "closed"];
  await expectEvents(expected);
  // The last line can be visible before the child exits. Start the missing-helper
  // case with an empty queue so restoring the file cannot race a queued send.
  hooks = await CodingLights();
  fs.renameSync(helper, helper + ".away");
  await emit("session.created", {sessionID: "primary", info: {id: "primary", directory: home}});
  await status("busy");
  fs.renameSync(helper + ".away", helper);
  await emit("session.deleted", {sessionID: "primary"});
  await expectEvents([...expected, "closed"]);
  fs.appendFileSync(plugin, "\n");
  assert.throws(() => setup("disable"));
  assert.ok(fs.existsSync(approval) && fs.existsSync(plugin));
  fs.writeFileSync(plugin, source);
  setup("disable");
  assert.ok(!fs.existsSync(approval) && !fs.existsSync(plugin));
});
