import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  GROK_BUILD_WORKSPACE_WAKE_BYTE,
  discardWorkspaceWakeInput,
  resolveGrokBuildWorkspaceWakePath,
  sendGrokBuildWorkspaceWake,
} from "../../../adapters/grok-build/hooks/workspace-wake.mjs";
test("workspace wake discards arbitrary metadata and bounds oversize and stalled input", async () => {
  const small = new PassThrough();
  const accepted = discardWorkspaceWakeInput(small);
  small.end("PRIVATE-not-json-prompt-and-token");
  assert.equal(await accepted, true);
  const huge = new PassThrough();
  const rejected = discardWorkspaceWakeInput(huge, { maxBytes: 8 });
  huge.end(Buffer.alloc(9));
  assert.equal(await rejected, false);
  const stalled = new PassThrough();
  const start = performance.now();
  assert.equal(await sendGrokBuildWorkspaceWake({ input: stalled, deadlineMs: 25 }), false);
  assert.ok(performance.now() - start < 1000);
  assert.equal(stalled.listenerCount("data"), 0);
  stalled.destroy();
});
test("workspace wake resolves production support consistently and refuses conflicting overrides", () => {
  assert.equal(resolveGrokBuildWorkspaceWakePath({ home: "/Users/fixture", env: {} }),
    "/Users/fixture/Library/Application Support/CodingLights/grok-wake-v2/w.sock");
  assert.equal(resolveGrokBuildWorkspaceWakePath({ env: { CODING_LIGHT_APP_SUPPORT_DIR: "/private/support" } }), "/private/support/grok-wake-v2/w.sock");
  assert.throws(() => resolveGrokBuildWorkspaceWakePath({ env: { CODING_LIGHT_APP_SUPPORT_DIR: "/one", CODING_LIGHT_SUPPORT_DIR: "/two" } }));
  assert.throws(() => resolveGrokBuildWorkspaceWakePath({ env: { CODING_LIGHT_SUPPORT_DIR: "relative" } }));
  assert.throws(() => resolveGrokBuildWorkspaceWakePath({ env: { CODING_LIGHT_SUPPORT_DIR: "/" + "x".repeat(100) } }), /too long/u);
  const suffix = "/grok-wake-v2/w.sock";
  const exact = "/" + "x".repeat(102 - 1 - Buffer.byteLength(suffix));
  assert.equal(Buffer.byteLength(resolveGrokBuildWorkspaceWakePath({ env: { CODING_LIGHT_SUPPORT_DIR: exact } })), 102);
  assert.throws(() => resolveGrokBuildWorkspaceWakePath({ env: { CODING_LIGHT_SUPPORT_DIR: `${exact}x` } }), /too long/u);
  assert.throws(() => resolveGrokBuildWorkspaceWakePath({ env: { CODING_LIGHT_SUPPORT_DIR: "/" + "界".repeat(30) } }), /too long/u);
});

test("workspace wake CLI fails open silently for oversized or stalled input", async () => {
  const script = fileURLToPath(new URL("../../../adapters/grok-build/hooks/workspace-wake.mjs", import.meta.url));
  for (const oversized of [true, false]) {
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.stdin.on("error", () => {});
    if (oversized) child.stdin.end("PRIVATE_SENTINEL".repeat(5000));
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { child.kill(); reject(new Error("wake CLI did not respect its total deadline")); }, 2000);
      child.once("error", reject);
      child.once("exit", (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
    });
    assert.deepEqual(result, { code: 0, signal: null });
    assert.equal(Buffer.concat(stdout).toString(), "{}\n");
    assert.equal(Buffer.concat(stderr).toString(), "");
  }
});

test("workspace wake sends exactly one fixed byte with EOF only to a private direct owned socket", async () => {
  const support = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cw-")));
  const env = { CODING_LIGHT_APP_SUPPORT_DIR: support };
  const socketPath = resolveGrokBuildWorkspaceWakePath({ env });
  const bindPath = path.join(path.dirname(socketPath), "b.sock");
  fs.mkdirSync(path.dirname(socketPath), { mode: 0o700 });
  const received = [];
  let finishReceive;
  const complete = new Promise((resolve) => { finishReceive = resolve; });
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("end", () => { finishReceive(); socket.end(); });
  });
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(bindPath, resolve); });
    fs.chmodSync(bindPath, 0o600);
    fs.linkSync(bindPath, socketPath);
    const tooLong = new PassThrough(); tooLong.end();
    assert.equal(await sendGrokBuildWorkspaceWake({ input: tooLong, env: { CODING_LIGHT_SUPPORT_DIR: "/" + "x".repeat(100) } }), false);
    assert.equal(received.length, 0);
    const input = new PassThrough();
    input.end("PRIVATE_PROMPT_TOKEN_PATH");
    assert.equal(await sendGrokBuildWorkspaceWake({ input, env }), true);
    await complete;
    assert.deepEqual(Buffer.concat(received), Buffer.from([GROK_BUILD_WORKSPACE_WAKE_BYTE]));
    for (const mode of [0o666, 0o644, 0o700, 0o777, 0o4600]) {
      fs.chmodSync(socketPath, mode);
      const rejected = new PassThrough(); rejected.end("anything");
      assert.equal(await sendGrokBuildWorkspaceWake({ input: rejected, env }), false);
    }
    fs.chmodSync(socketPath, 0o600);
    const wrongUid = new PassThrough(); wrongUid.end();
    assert.equal(await sendGrokBuildWorkspaceWake({ input: wrongUid, env, expectedUid: process.getuid() + 1 }), false);
    for (const mode of [0o755, 0o2700]) {
      fs.chmodSync(path.dirname(socketPath), mode);
      const unsafeParent = new PassThrough(); unsafeParent.end();
      assert.equal(await sendGrokBuildWorkspaceWake({ input: unsafeParent, env }), false);
    }
    fs.chmodSync(path.dirname(socketPath), 0o700);
    const alias = `${support}-alias`;
    fs.symlinkSync(support, alias);
    try {
      const linked = new PassThrough(); linked.end();
      assert.equal(await sendGrokBuildWorkspaceWake({ input: linked, env: { CODING_LIGHT_SUPPORT_DIR: alias } }), false);
    } finally { fs.unlinkSync(alias); }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(support, { recursive: true, force: true });
  }
});

test("workspace wake requires the complete fixed pair before and after connect", async () => {
  const support = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cw-pair-")));
  const env = { CODING_LIGHT_APP_SUPPORT_DIR: support };
  const endpoint = resolveGrokBuildWorkspaceWakePath({ env });
  const alias = path.join(path.dirname(endpoint), "b.sock");
  fs.mkdirSync(path.dirname(endpoint), { mode: 0o700 });
  let bytes = 0;
  const server = net.createServer((socket) => { socket.on("data", (chunk) => { bytes += chunk.length; }); socket.on("end", () => socket.end()); });
  const send = () => { const input = new PassThrough(); input.end(); return sendGrokBuildWorkspaceWake({ input, env }); };
  const connect = net.createConnection;
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(alias, resolve); });
    fs.chmodSync(alias, 0o600);
    assert.equal(await send(), false, "private alias is not a published endpoint");
    fs.linkSync(alias, endpoint);
    const extra = path.join(support, "extra");
    fs.linkSync(alias, extra);
    assert.equal(await send(), false, "extra hardlink is not the fixed pair");
    fs.unlinkSync(extra);
    fs.unlinkSync(endpoint);
    fs.symlinkSync(alias, endpoint);
    assert.equal(await send(), false, "symlink is not publication");
    fs.unlinkSync(endpoint);
    fs.linkSync(alias, endpoint);
    const retained = path.join(support, "retained-bound-socket");
    fs.renameSync(alias, retained);
    assert.equal(await send(), false, "nlink two without fixed alias must fail");
    fs.writeFileSync(alias, "owned-sentinel", { mode: 0o600, flag: "wx" });
    assert.equal(await send(), false, "ordinary file cannot stand in for alias");
    fs.unlinkSync(alias);
    fs.renameSync(retained, alias);
    let connected = false;
    net.createConnection = (...args) => {
      const socket = connect(...args);
      socket.once("connect", () => { connected = true; fs.unlinkSync(alias); });
      return socket;
    };
    assert.equal(await send(), false, "pair removed after connect must not send");
    assert.equal(connected, true, "negative proof must reach the actual connect boundary");
    assert.equal(bytes, 0);
  } finally {
    net.createConnection = connect;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(support, { recursive: true, force: true });
  }
});
