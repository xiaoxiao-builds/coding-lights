import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import http from "node:http";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { fork, spawn } from "node:child_process";
import {
  MACOS_MONITOR_STABLE_WINDOW_MS,
  acquireMacosClaudePublisherLease,
  composeMacosMonitorSupervisor,
  createDefaultMacosMonitorSupervisor,
  createMacosMonitorSupervisor,
  createGrokBuildWorkspaceWakeServer,
} from "../src/macos/monitor-supervisor.mjs";
import * as monitorModule from "../src/macos/monitor-supervisor.mjs";
import { createMacosProcessSnapshotBroker } from "../src/macos/process-snapshot-broker.mjs";
import { MacosGrokBuildWatcherRunner } from "../src/macos/grok-build-runner.mjs";
import { probeInstalledCliQuota, resolveAntigravityCliExecutable } from "../src/macos/antigravity-quota-probe-enhancer.mjs";
import { createMacosClaudePoll } from "../src/macos/claude-watcher.mjs";
import { createAntigravityWatcherLane } from "../src/macos/antigravity-watcher.mjs";
import { createWatcherPollLane } from "../src/macos/watcher-poll-lane.mjs";
import "./claude-watcher.cases.mjs";
import "./fixtures/claude-transport-cases.mjs";
import "./fixtures/claude-presentation-cases.mjs";
import "./fixtures/antigravity-view-cases.mjs";

function wakeFixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cl-wake-"));
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, env: { CODING_LIGHT_SUPPORT_DIR: directory }, after: (cleanup) => cleanups.push(cleanup) };
}

async function sendWake(socketPath, data) {
  await new Promise((resolve) => {
    const socket = net.createConnection(socketPath, () => socket.end(data));
    socket.on("error", () => {});
    socket.once("close", resolve);
  });
}

const wakeWorkerPath = new URL("./fixtures/grok-build-wake-worker.mjs", import.meta.url);

function ownedWakeWorker(fixture, options) {
  const child = fork(wakeWorkerPath, [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  };
  fixture.after(stop);
  const response = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("owned wake worker did not reach its lifecycle cut")), 8000);
    child.once("message", (value) => { clearTimeout(timer); resolve(value); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`owned wake worker exited before its response: ${code}/${signal}`));
    });
  });
  child.send({ directory: fixture.directory, ...options });
  return { child, response, stop, closed };
}

function wakeLeafEvidence(directory) {
  return ["b.sock", "w.sock"].map((name) => {
    const target = path.join(directory, name);
    let info;
    try { info = fs.lstatSync(target); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
    return {
      dev: info.dev, ino: info.ino, uid: info.uid, mode: info.mode, nlink: info.nlink, ctime: info.ctimeMs,
      bytes: info.isFile() ? fs.readFileSync(target, "utf8") : null,
      target: info.isSymbolicLink() ? fs.readlinkSync(target) : null,
    };
  });
}

test("wake server accepts only fixed byte and bounds stalled clients", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  let calls = 0;
  const server = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake: () => { calls += 1; } });
  fixture.after(() => server.close());
  assert.equal(fs.statSync(path.dirname(server.socketPath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(server.socketPath).mode & 0o777, 0o600);
  assert.equal(path.basename(path.dirname(server.socketPath)), "grok-wake-v2");
  const bindPath = path.join(path.dirname(server.socketPath), "b.sock");
  assert.equal(fs.statSync(server.socketPath).nlink, 2);
  assert.equal(fs.statSync(bindPath).ino, fs.statSync(server.socketPath).ino);
  await sendWake(server.socketPath, Buffer.from([1]));
  await sendWake(server.socketPath, Buffer.from([1, 1]));
  await sendWake(server.socketPath, Buffer.from([2]));
  await sendWake(server.socketPath, Buffer.alloc(0));
  assert.equal(calls, 1);
  const stalls = Array.from({ length: 12 }, () => new Promise((resolve) => {
    const socket = net.createConnection(server.socketPath);
    socket.on("error", () => {});
    socket.once("close", resolve);
  }));
  await Promise.all(stalls);
  assert.equal(calls, 1);
  await Promise.all(Array.from({ length: 150 }, () => sendWake(server.socketPath, Buffer.from([1]))));
  assert.ok(calls > 1 && calls <= 151);
});

test("wake reserves its native bind pathname until close and leaves old namespace and neighbors untouched", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  const oldDirectory = path.join(fixture.directory, "cursor-wake");
  fs.mkdirSync(oldDirectory, { mode: 0o700 });
  fs.writeFileSync(path.join(oldDirectory, "w.sock"), "legacy sentinel", { mode: 0o600 });
  const directory = path.join(fixture.directory, "grok-wake-v2");
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.writeFileSync(path.join(directory, "unknown-neighbor"), "neighbor sentinel", { mode: 0o600 });
  const server = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} });
  fixture.after(() => server.close());
  const alias = path.join(directory, "b.sock");
  assert.throws(() => fs.writeFileSync(alias, "replacement", { flag: "wx" }), { code: "EEXIST" });
  await server.close();
  assert.equal(fs.existsSync(alias), false);
  assert.equal(fs.existsSync(server.socketPath), false);
  assert.equal(fs.readFileSync(path.join(oldDirectory, "w.sock"), "utf8"), "legacy sentinel");
  assert.equal(fs.readFileSync(path.join(directory, "unknown-neighbor"), "utf8"), "neighbor sentinel");
});

test("immediate supervisor stop cancels wake initialization before its queued factory starts", async () => {
  let calls = 0;
  const lane = () => ({ start: ({ signal }) => waitForAbort(signal) });
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: lane, grokBuildLaneFactory: lane,
    wakeSourceFactory() { calls += 1; return { close() {} }; },
  });
  supervisor.start();
  const stopped = supervisor.stop();
  assert.equal(supervisor.stop(), stopped);
  await stopped;
  assert.equal(calls, 0);
});

test("supervisor stop aborts an in-flight wake initializer and waits for its cleanup", async () => {
  let capturedSignal, finishCleanup, stopSettled = false;
  const lane = () => ({ start: ({ signal }) => waitForAbort(signal) });
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: lane, grokBuildLaneFactory: lane,
    wakeSourceFactory({ signal }) {
      capturedSignal = signal;
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => { finishCleanup = () => resolve(null); }, { once: true });
      });
    },
  });
  supervisor.start();
  await flushTasks();
  assert.equal(capturedSignal.aborted, false);
  const stopped = supervisor.stop().then(() => { stopSettled = true; });
  assert.equal(capturedSignal.aborted, true);
  await flushTasks();
  assert.equal(stopSettled, false);
  finishCleanup();
  await stopped;
  assert.equal(stopSettled, true);
});

test("wake server refuses foreign shape, permissions, owners, symlinks and live endpoint", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  const options = { ...fixture, onWake() {} };
  const socketDirectory = path.join(fixture.directory, "grok-wake-v2");
  fs.mkdirSync(socketDirectory, { mode: 0o755 });
  fs.chmodSync(socketDirectory, 0o755);
  await assert.rejects(createGrokBuildWorkspaceWakeServer(options), /unsafe/u);
  fs.chmodSync(socketDirectory, 0o700);
  await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...options, uid: process.getuid() + 1 }), /unsafe/u);
  const socketPath = path.join(socketDirectory, "w.sock");
  fs.writeFileSync(socketPath, "not a socket", { mode: 0o600 });
  await assert.rejects(createGrokBuildWorkspaceWakeServer(options), /unsafe/u);
  fs.unlinkSync(socketPath);
  fs.symlinkSync(path.join(fixture.directory, "missing"), socketPath);
  await assert.rejects(createGrokBuildWorkspaceWakeServer(options), /unsafe/u);
  fs.unlinkSync(socketPath);
  const server = await createGrokBuildWorkspaceWakeServer(options);
  fixture.after(() => server.close());
  let competitorCode;
  await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...options, spawnImpl(command, args, childOptions) {
    const child = spawn(command, args, childOptions);
    child.once("close", (code) => { competitorCode = code; });
    return child;
  } }), /lock|owned|busy/u);
  assert.equal(competitorCode, 75, "the actual lockf helper reports the live owner");
  await server.close();
  fs.rmdirSync(socketDirectory);
  fs.symlinkSync(fixture.directory, socketDirectory);
  await assert.rejects(createGrokBuildWorkspaceWakeServer(options), /unsafe/u);
});

test("wake server stop preserves replacement endpoint by exact inode", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  const server = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} });
  fixture.after(() => server.close());
  const retained = `${server.socketPath}.retained`;
  fs.renameSync(server.socketPath, retained);
  fs.writeFileSync(server.socketPath, "foreign replacement", { mode: 0o600 });
  await server.close();
  assert.equal(fs.readFileSync(server.socketPath, "utf8"), "foreign replacement");
});

test("wake native crash cuts retain the directory lock and recover every private umask stage", { skip: process.platform !== "darwin" }, async (t) => {
  for (const [cut, mask, expectedMode] of [
    ["bound", 0o077, 0o700], ["bound", 0o022, 0o755], ["bound", 0, 0o777],
    ["bound", 0o777, 0], ["bound", 0o377, 0o400], ["chmod", 0o077, 0o600],
    ["published", 0o077, 0o600], ["public-removed", 0o077, 0o600], ["native-closed", 0o077, null],
  ]) {
    await t.test(`${cut} mask ${mask.toString(8)}`, async (subtest) => {
      const fixture = wakeFixture(subtest);
      const directory = path.join(fixture.directory, "grok-wake-v2");
      fs.mkdirSync(directory, { mode: 0o700 });
      const worker = ownedWakeWorker(fixture, { cut, mask });
      assert.deepEqual(await worker.response, { stage: cut, mode: expectedMode });
      const before = wakeLeafEvidence(directory);
      await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} }), /lock|owned|busy/u);
      assert.deepEqual(wakeLeafEvidence(directory), before);
      await worker.stop();
      let wakes = 0;
      const recovered = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() { wakes += 1; } });
      fixture.after(() => recovered.close());
      assert.equal(fs.statSync(recovered.socketPath).nlink, 2);
      await sendWake(recovered.socketPath, Buffer.from([1]));
      assert.equal(wakes, 1);
      const closed = recovered.close();
      assert.equal(recovered.close(), closed);
      await closed;
      assert.deepEqual(wakeLeafEvidence(directory), [null, null]);
    });
  }
});

test("wake recovery refuses malformed residuals without changing their evidence", { skip: process.platform !== "darwin" }, async (t) => {
  for (const kind of ["file", "symlink", "public-mode", "extra-link", "mismatched-pair", "public-only", "special-mode"]) {
    await t.test(kind, async (subtest) => {
      const fixture = wakeFixture(subtest);
      const directory = path.join(fixture.directory, "grok-wake-v2");
      fs.mkdirSync(directory, { mode: 0o700 });
      const bind = path.join(directory, "b.sock"), published = path.join(directory, "w.sock");
      if (kind === "file") fs.writeFileSync(bind, "preserve sentinel", { flag: "wx", mode: 0o600 });
      else if (kind === "symlink") fs.symlinkSync("missing", bind);
      else {
        const worker = ownedWakeWorker(fixture, { cut: "published" });
        assert.equal((await worker.response).stage, "published");
        await worker.stop();
        if (kind === "public-mode") fs.chmodSync(published, 0o700);
        if (kind === "public-only") fs.unlinkSync(bind);
        if (kind === "special-mode") fs.chmodSync(bind, 0o4600);
        if (kind === "extra-link") fs.linkSync(bind, path.join(fixture.directory, "extra-link"));
        if (kind === "mismatched-pair") {
          fs.unlinkSync(published);
          const other = wakeFixture(subtest);
          fs.mkdirSync(path.join(other.directory, "grok-wake-v2"), { mode: 0o700 });
          const otherWorker = ownedWakeWorker(other, { cut: "published" });
          assert.equal((await otherWorker.response).stage, "published");
          await otherWorker.stop();
          fs.linkSync(path.join(other.directory, "grok-wake-v2", "b.sock"), published);
        }
      }
      const before = wakeLeafEvidence(directory);
      await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} }), /unsafe|invalid|ownership/u);
      assert.deepEqual(wakeLeafEvidence(directory), before);
    });
  }
});

test("wake concurrent initializers publish exactly one inode pair", { skip: process.platform !== "darwin" }, async (t) => {
  for (const state of ["empty", "residual-pair"]) {
    await t.test(state, async (subtest) => {
      const fixture = wakeFixture(subtest);
      if (state === "residual-pair") {
        fs.mkdirSync(path.join(fixture.directory, "grok-wake-v2"), { mode: 0o700 });
        const worker = ownedWakeWorker(fixture, { cut: "published" });
        assert.equal((await worker.response).stage, "published");
        await worker.stop();
      }
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} })));
      const winners = results.filter((result) => result.status === "fulfilled").map((result) => result.value);
      for (const server of winners) fixture.after(() => server.close());
      assert.equal(winners.length, 1);
      assert.equal(results.filter((result) => result.status === "rejected").length, 5);
      assert.equal(fs.statSync(winners[0].socketPath).nlink, 2);
    });
  }
});

test("wake startup failures after native bind close the handle before another owner starts", { skip: process.platform !== "darwin" }, async (t) => {
  for (const failure of ["chmod", "link", "late-error", "abort-bound", "abort-published"]) {
    await t.test(failure, async (subtest) => {
      const fixture = wakeFixture(subtest);
      fs.mkdirSync(path.join(fixture.directory, "grok-wake-v2"), { mode: 0o700 });
      const worker = ownedWakeWorker(fixture, { failure });
      assert.match((await worker.response).error, failure.startsWith("abort-") ? /cancel/u : /fixture/u);
      assert.equal(worker.child.exitCode, null);
      assert.deepEqual(wakeLeafEvidence(path.join(fixture.directory, "grok-wake-v2")), [null, null]);
      const recovered = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} });
      fixture.after(() => recovered.close());
      assert.equal(fs.statSync(recovered.socketPath).nlink, 2);
      assert.equal(worker.child.exitCode, null, "failure cleanup is proven before process exit can mask leaks");
    });
  }
});

test("wake real spawn ENOENT closes its descriptor after the child close notification", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  let descriptor, closed = false, reportedCode;
  await assert.rejects(createGrokBuildWorkspaceWakeServer({
    ...fixture, onWake() {}, spawnImpl(command, args, options) {
      descriptor = options.stdio[3];
      const child = spawn(path.join(fixture.directory, "nonexistent-lock-helper"), args, options);
      child.once("error", (error) => { reportedCode = error.code; });
      child.once("close", () => {
        assert.ok(fs.fstatSync(descriptor).isDirectory());
        closed = true;
      });
      return child;
    },
  }), { code: "ENOENT" });
  assert.equal(reportedCode, "ENOENT");
  assert.equal(closed, true);
  assert.throws(() => fs.fstatSync(descriptor), { code: "EBADF" });
  assert.deepEqual(wakeLeafEvidence(path.join(fixture.directory, "grok-wake-v2")), [null, null]);
  const next = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} });
  fixture.after(() => next.close());
  assert.equal(fs.statSync(next.socketPath).nlink, 2);
});

test("wake lock helper deadlines and abort reap real children and never accept late success", { skip: process.platform !== "darwin" }, async (t) => {
  for (const scenario of ["lock-timeout", "startup-timeout", "abort", "late-success", "error"]) {
    await t.test(scenario, async (subtest) => {
      const fixture = wakeFixture(subtest);
      const controller = new AbortController();
      let child, childClosed = false, exitCode, descriptor;
      const operation = createGrokBuildWorkspaceWakeServer({
        ...fixture, signal: controller.signal, onWake() {},
        lockTimeoutMs: scenario === "lock-timeout" ? 400 : 1000,
        startupTimeoutMs: scenario === "startup-timeout" ? 300 : 2000,
        spawnImpl(command, args, options) {
          assert.equal(command, monitorModule.resolveMacosWakeLockCommand({ env: fixture.env }));
          assert.deepEqual(args, ["-s", "-t", "0", "3"]);
          assert.equal(options.shell, false);
          assert.deepEqual(options.stdio.slice(0, 3), ["ignore", "ignore", "ignore"]);
          assert.equal(options.stdio.length, 4);
          assert.ok(fs.fstatSync(options.stdio[3]).isDirectory());
          descriptor = options.stdio[3];
          child = spawn(process.execPath, [wakeWorkerPath.pathname, "helper", scenario], {
            ...options, stdio: [...options.stdio, "ipc"],
          });
          const closed = new Promise((resolve) => child.once("close", (code) => {
            assert.ok(fs.fstatSync(descriptor).isDirectory(), "parent FD stays open through helper reap");
            childClosed = true; exitCode = code; resolve();
          }));
          fixture.after(async () => {
            if (!childClosed) child.kill("SIGKILL");
            await closed;
          });
          child.once("message", ({ ready }) => {
            assert.equal(ready, true);
            if (scenario === "abort" || scenario === "late-success") controller.abort();
            if (scenario === "error") child.emit("error", new Error("fixture asynchronous helper error"));
          });
          return child;
        },
      });
      await assert.rejects(operation, /cancel|time|fixture/u);
      assert.equal(childClosed, true, "rejection must follow the helper close/reap event");
      assert.throws(() => fs.fstatSync(descriptor), { code: "EBADF" });
      if (scenario === "late-success") assert.equal(exitCode, 0, "actual late child success must not publish");
      assert.deepEqual(wakeLeafEvidence(path.join(fixture.directory, "grok-wake-v2")), [null, null]);
      const next = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} });
      fixture.after(() => next.close());
      assert.equal(fs.statSync(next.socketPath).nlink, 2);
    });
  }
});

test("wake pre-abort and invalid deadlines never spawn, and unknown runtime profiles fail closed", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  let spawned = 0;
  const options = { ...fixture, onWake() {}, spawnImpl() { spawned += 1; throw new Error("unexpected helper"); } };
  await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...options, signal: AbortSignal.abort() }), /cancel/u);
  for (const timeout of [0, -1, 1001, 1.5, NaN, Infinity]) {
    await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...options, lockTimeoutMs: timeout }), /deadline/u);
  }
  await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...options, startupTimeoutMs: 2001 }), /deadline/u);
  assert.equal(spawned, 0);
  const resolve = monitorModule.resolveMacosWakeLockCommand;
  assert.throws(() => resolve({ platform: "linux" }), /macOS/u);
  assert.throws(() => resolve({ env: { CODING_LIGHT_LOCKF_BIN: "/tmp/lockf" } }), /mismatch/u);
  assert.equal(resolve({ env: {} }), "/usr/bin/lockf");
});

test("wake directory FD is not inherited by unrelated stdio or IPC children", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  const server = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} });
  fixture.after(() => server.close());
  const children = [false, true].map((ipc) => {
    const child = spawn(process.execPath, [wakeWorkerPath.pathname, "helper", "inheritance"], {
      stdio: ipc ? ["ignore", "ignore", "inherit", "ipc"] : ["ignore", "pipe", "inherit"],
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    fixture.after(async () => { child.kill("SIGKILL"); await closed; });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("unrelated fixture child was not ready")), 2000);
      if (ipc) child.once("message", () => { clearTimeout(timer); resolve(); });
      else child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    });
    return { child, ready };
  });
  await Promise.all(children.map(({ ready }) => ready));
  await assert.rejects(createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} }), /lock|owned|busy/u);
  await server.close();
  for (const { child } of children) assert.equal(child.exitCode, null);
  const next = await createGrokBuildWorkspaceWakeServer({ ...fixture, onWake() {} });
  fixture.after(() => next.close());
  for (const { child } of children) assert.equal(child.exitCode, null, "unrelated children remain alive after lock handoff");
});

test("wake refuses overlong UTF-8 and nonphysical paths before publishing", { skip: process.platform !== "darwin" }, async (t) => {
  const fixture = wakeFixture(t);
  let spawned = 0;
  await assert.rejects(createGrokBuildWorkspaceWakeServer({
    env: { CODING_LIGHT_SUPPORT_DIR: path.join(fixture.directory, "界".repeat(40)) },
    onWake() {}, spawnImpl() { spawned += 1; },
  }), /long/u);
  assert.equal(spawned, 0);
  const alias = path.join(fixture.directory, "alias");
  fs.symlinkSync(fixture.directory, alias);
  await assert.rejects(createGrokBuildWorkspaceWakeServer({ env: { CODING_LIGHT_SUPPORT_DIR: alias }, onWake() {} }), /unsafe/u);
  const physicalSupport = path.join(fixture.directory, "p");
  fs.mkdirSync(physicalSupport, { mode: 0o700 });
  const ancestorAlias = path.join(fixture.directory, "s");
  fs.symlinkSync(fixture.directory, ancestorAlias);
  await assert.rejects(createGrokBuildWorkspaceWakeServer({
    env: { CODING_LIGHT_SUPPORT_DIR: path.join(ancestorAlias, "p") }, onWake() {},
  }), /unsafe/u);
  assert.equal(fs.existsSync(path.join(physicalSupport, "grok-wake-v2")), false,
    "a rejected symlink ancestor must not create anything in its physical target");
});

test("optional wake source failure leaves every monitor lane running", async () => {
  let capturedWake;
  let wakes = 0;
  let closed = 0;
  const lane = () => ({ start: ({ signal }) => waitForAbort(signal) });
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: lane,
    grokBuildLaneFactory: () => ({ ...lane(), wake: () => { wakes += 1; } }),
    wakeSourceFactory({ onWake }) { capturedWake = onWake; return { close() { closed += 1; } }; },
  });
  supervisor.start();
  await flushTasks();
  capturedWake();
  assert.equal(wakes, 1);
  await supervisor.stop();
  capturedWake();
  assert.equal(wakes, 1);
  assert.equal(closed, 1);
  const notices = [];
  let reconciliations = 0;
  const cursor = new MacosGrokBuildWatcherRunner({
    env: { HOME: "/synthetic", CODING_LIGHT_ACCESS_TOKEN: "F".repeat(43) },
    collectProcesses: async () => ({ collectedAtMs: Date.now(), rows: [] }),
    sleepImpl: (_interval, signal) => delay(40, undefined, { signal }),
    readConversationConfig: () => ({}),
    fetchImpl: async () => ({
      ok: true, status: 200, json: async () => { reconciliations++; return { ok: true, data: [] }; },
    }),
  });
  const unavailable = createMacosMonitorSupervisor({
    codexLaneFactory: lane, grokBuildLaneFactory: () => cursor,
    reportAvailability: (value) => notices.push(value),
    wakeSourceFactory: () => { throw new Error("unavailable"); },
  });
  unavailable.start();
  try {
    await awaitMonitorState(() => notices.includes("wake-unavailable"));
    const before = reconciliations;
    await awaitMonitorState(() => reconciliations > before);
    assert.deepEqual(unavailable.status(), { codex: "running", "grok-build": "running" });
  } finally { await unavailable.stop(); }
});

test("brief publisher and wake contention recovers inside the same three-lane monitor", async () => {
  const lane = () => ({ start: ({ signal }) => waitForAbort(signal) });
  let publisherTries = 0, wakeTries = 0, releases = 0;
  const notices = [];
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: lane, grokBuildLaneFactory: lane, claudeLaneFactory: lane,
    acquireClaudePublisher() {
      if (++publisherTries === 1) throw new Error("busy");
      return { assertCurrent() {}, close() { releases++; } };
    },
    wakeSourceFactory() {
      if (++wakeTries === 1) throw new Error("busy");
      return { close() { releases++; } };
    },
    reportAvailability: (state) => notices.push(state),
  });
  supervisor.start();
  try {
    await awaitMonitorState(() => supervisor.status().claude === "running" && wakeTries === 2);
    assert.deepEqual(supervisor.status(), { codex: "running", "grok-build": "running", claude: "running" });
    assert.deepEqual(notices, []);
  } finally { await supervisor.stop(); }
  assert.equal(releases, 2);
});

test("wake never rebuilds a backed-off lane and targets only the restarted Cursor runner", async () => {
  let wake;
  let retry;
  let fail;
  let cursorStarts = 0;
  const delivered = [];
  const lane = () => ({ start: ({ signal }) => waitForAbort(signal) });
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: lane,
    grokBuildLaneFactory() {
      const generation = ++cursorStarts;
      return {
        start: ({ signal }) => generation === 1
          ? new Promise((resolve) => { fail = resolve; }) : waitForAbort(signal),
        wake: () => delivered.push(generation),
      };
    },
    restartSchedule(callback, delay) { assert.equal(delay, 15_000); retry = callback; return 1; },
    restartCancel() {},
    wakeSourceFactory({ onWake }) { wake = onWake; return { close() {} }; },
  });
  supervisor.start();
  await flushTasks();
  wake();
  fail();
  await flushTasks();
  for (let index = 0; index < 150; index += 1) wake();
  assert.equal(cursorStarts, 1);
  assert.equal(supervisor.status()["grok-build"], "backoff");
  retry();
  await flushTasks();
  wake();
  assert.deepEqual(delivered, [1, 2]);
  await supervisor.stop();
});

const PROCESS_TABLE = [
  "  110 1 Thu Jul 30 09:00:00 2026 S ?? /Applications/Codex.app/Contents/MacOS/Codex",
  "  220 110 Thu Jul 30 09:01:00 2026 S ttys001 /usr/local/bin/cursor-agent",
].join("\n");

test("Claude publisher lane has independent backoff, cancellation and publisher drain", async () => {
  const claudeDelays = [];
  let releaseClaude;
  let closed = false;
  let warmed;
  const ready = new Promise((resolve) => { warmed = resolve; });
  const ownership = { assertCurrent() { assert.equal(closed, false); }, close() { closed = true; } };
  const siblings = () => ({ start: ({ signal }) => waitForAbort(signal) });
  let claudePolls = 0;
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: siblings, grokBuildLaneFactory: siblings,
    acquireClaudePublisher: async () => ownership,
    claudeLaneFactory: () => createWatcherPollLane({
      assertOwnership: ownership.assertCurrent,
      async poll() {
        claudePolls += 1;
        if (claudePolls <= 5) throw new Error("synthetic snapshot failure");
        return { toolPresent: claudePolls === 6, deliveryFailed: false };
      },
      async pause(delay, signal) {
        claudeDelays.push(delay);
        if (claudeDelays.length === 7) {
          warmed();
          await waitForAbort(signal);
          await new Promise((resolve) => { releaseClaude = resolve; });
        }
      },
    }),
  });
  supervisor.start();
  await ready;
  assert.deepEqual(claudeDelays, [2_000, 15_000, 30_000, 60_000, 120_000, 15_000, 60_000]);
  const stopping = supervisor.stop();
  await flushTasks();
  assert.equal(closed, false, "the publisher lock must survive draining a lane");
  releaseClaude();
  await stopping;
  assert.equal(closed, true);
});

async function awaitMonitorState(check) {
  const deadline = performance.now() + 5_000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error("isolated supervisor did not reach its lifecycle cut");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test("the supervised publisher takes over only after the sealed watcher wire replay exits", {
  skip: process.platform !== "darwin",
  timeout: 25_000,
}, async (t) => {
  const fixture = wakeFixture(t);
  const project = path.join(fixture.directory, "projects", "sample");
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(project, "README.md"), "synthetic project\n");
  const config = path.join(fixture.directory, "runtime.json");
  fs.writeFileSync(config, JSON.stringify({
    schemaVersion: 1, claude: { conversationMetadataAccessEnabled: false },
  }), { mode: 0o600 });
  const token = "isolated-claude-loopback-fixture-" + "t".repeat(24);
  const tokenPath = path.join(fixture.directory, "daemon-access-token");
  fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
  const row = "220 1 Sun Nov 1 05:30:00 2026 S+ ttys001 /synthetic/bin/claude";
  // Keep the expected wire payload independent of the publisher and resolver.
  const fingerprint = (source) => createHash("sha256").update(source, "utf8").digest("hex").slice(0, 32);
  const legacyWire = {
    project_id: `project-${fingerprint(`coding-lights/project-id/v1\0posix\0${project.normalize("NFC")}`)}`,
    project_name: "sample",
    agent: "claude-code",
    task_id: `claude-cli-process-220-${fingerprint(`claude-process-start-v1:${Date.UTC(2026, 10, 1, 5, 30)}`)}`,
    status: "idle",
    message: "Claude Code 已打开：sample",
    cwd: project,
    terminal_tty: "ttys001",
    source: "claude_code_watcher",
    platform: "macos",
    timestamp: new Date().toISOString(),
  };

  let epoch = "legacy";
  const events = [];
  const projectReads = [];
  const invalid = [];
  const receiver = http.createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      invalid.push("authentication");
      response.writeHead(401).end();
      return;
    }
    if (request.method === "GET" && request.url === "/projects") {
      projectReads.push([epoch, request.headers["x-coding-lights-watcher-lease"]]);
      response.writeHead(200).end('{"ok":true,"data":[]}');
    } else if (request.method === "POST" && request.url === "/event") {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        events.push([epoch, JSON.parse(Buffer.concat(chunks).toString("utf8"))]);
        response.writeHead(200).end('{"ok":true}');
      } catch {
        invalid.push("event");
        response.writeHead(400).end();
      }
    } else {
      invalid.push("route");
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  fixture.after(() => new Promise((resolve) => { receiver.close(resolve); receiver.closeAllConnections(); }));

  const env = {
    HOME: fixture.directory,
    PATH: "/usr/bin:/bin",
    TMPDIR: fixture.directory,
    CODING_LIGHT_SUPPORT_DIR: fixture.directory,
    CODING_LIGHT_PROJECT_SEARCH_ROOTS: path.dirname(project),
    CODING_LIGHT_RUNTIME_CONFIG_FILE: config,
    CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath,
    CODING_LIGHT_DAEMON_URL: `http://127.0.0.1:${receiver.address().port}/event`,
    CODING_LIGHT_PS_BIN: "/bin/ps",
    CODING_LIGHT_LSOF_BIN: "/usr/sbin/lsof",
    TZ: "America/New_York",
  };
  const calls = [];
  const nodeSupervisor = () => {
    const modules = fakeRuntimeModules(observations());
    return createDefaultMacosMonitorSupervisor({
      env,
      claudePublisherSupport: fixture.directory,
      verifyRuntimeArtifacts() {},
      async loadCodexModule() { return modules.codexModule; },
      async loadGrokBuildModule() { return modules.grokBuildModule; },
      execFileImpl(command, args, options, callback) {
        calls.push(command);
        if (command === "/bin/ps") {
          assert.deepEqual(args, ["-axo", "pid=,ppid=,lstart=,state=,tty=,comm="]);
          assert.equal(options.env.TZ, "UTC0");
          callback(null, row, "");
        } else {
          assert.equal(command, "/usr/sbin/lsof");
          assert.ok(options.signal instanceof AbortSignal);
          callback(null, Buffer.from(`p220\0\nfcwd\0n${project}\0\n`), Buffer.alloc(0));
        }
      },
    });
  };

  // The isolated handoff owner reserves the same directory inode before
  // launching the old comparator, and retains it until the child is reaped.
  const legacy = await acquireMacosClaudePublisherLease({ supportDirectory: fixture.directory, env });
  fixture.after(() => legacy.close());
  const blocked = await nodeSupervisor();
  fixture.after(() => blocked.stop());
  blocked.start();
  await awaitMonitorState(() => blocked.status().claude === "blocked");
  assert.equal(blocked.status()["grok-build"], "running");
  assert.deepEqual(events, []);

  const replay = `
    import { readFileSync } from "node:fs";
    const token = readFileSync(process.env.CODING_LIGHT_ACCESS_TOKEN_FILE, "utf8").trim();
    const url = new URL(process.env.CODING_LIGHT_DAEMON_URL);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") process.exit(2);
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(1000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: readFileSync(0),
    });
    if (!response.ok) process.exitCode = 1;
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", replay], {
    env,
    cwd: fixture.directory,
    stdio: ["pipe", "ignore", "inherit"],
  });
  const legacyExit = new Promise((resolve, reject) => {
    child.once("close", (code, signal) => resolve([code, signal]));
    child.once("error", reject);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(legacyWire));
  fixture.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await legacyExit.catch(() => {});
  });
  assert.deepEqual(await legacyExit, [0, null]);
  assert.deepEqual(events.map(([owner]) => owner), ["legacy"]);
  await blocked.stop();
  legacy.close();

  epoch = "native-node";
  calls.length = 0;
  const node = await nodeSupervisor();
  fixture.after(() => node.stop());
  node.start();
  await awaitMonitorState(() => events.length === 2);
  assert.deepEqual(events.map(([owner]) => owner), ["legacy", "native-node"]);
  const withoutTimestamp = ([, event]) => {
    const { timestamp, ...wire } = event;
    assert.ok(Number.isFinite(Date.parse(timestamp)));
    return wire;
  };
  const direct = events[1];
  assert.deepEqual(withoutTimestamp(events[0]), withoutTimestamp(direct));
  assert.match(direct[1].task_id, /^claude-cli-process-220-[0-9a-f]{32}$/u);
  assert.equal(direct[1].terminal_tty, "ttys001");
  assert.equal(calls.filter((command) => command === "/bin/ps").length, 1);
  assert.equal(calls.filter((command) => command === "/usr/sbin/lsof").length, 1);
  assert.deepEqual(invalid, []);
  await assert.rejects(acquireMacosClaudePublisherLease({
    supportDirectory: fixture.directory, env,
  }), /lock|owned/u);
  await node.stop();
});

test("the publisher lease rejects unsafe mode and detects replacement of its directory", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const fixture = wakeFixture(t);
  const directory = path.join(fixture.directory, "support");
  fs.mkdirSync(directory, { mode: 0o755 });
  fs.chmodSync(directory, 0o755);
  const acquire = (supportDirectory) => acquireMacosClaudePublisherLease({ supportDirectory, env: fixture.env });
  await assert.rejects(acquire(directory), /ownership/u);
  fs.chmodSync(directory, 0o700);
  const lease = await acquire(directory);
  fixture.after(() => lease.close());
  fs.renameSync(directory, path.join(fixture.directory, "previous"));
  fs.mkdirSync(directory, { mode: 0o700 });
  assert.throws(() => lease.assertCurrent(), /directory changed/u);
});

function waitForAbort(signal, onAbort = () => {}) {
  if (signal.aborted) {
    onAbort();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      onAbort();
      resolve();
    }, { once: true });
  });
}

async function flushTasks() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function fakeRuntimeModules(observed) {
  return {
    codexModule: {
      createCodexAdaptivePoller({ poll, onError }) {
        return {
          async start() {
            try {
              await poll();
            } catch (error) {
              observed.codexErrors.push(error);
              onError(error);
            }
          },
          stop() {
            observed.codexStops += 1;
          },
        };
      },
      async runCodexPoll({ snapshot }) {
        observed.codexStateEvaluations += 1;
        observed.codexTables.push(snapshot);
        if (!snapshot.rows.length) observed.inactiveTransitions += 1;
        return { activity: "present_idle", healthy: true };
      },
    },
    grokBuildModule: {
      MacosGrokBuildWatcherRunner: class {
        constructor(options) {
          this.options = options;
          observed.cursorOptions.push(options);
        }

        async start({ signal }) {
          try {
            const { rows, collectedAtMs } = await this.options.collectProcesses({
              env: this.options.env,
            });
            assert.equal(collectedAtMs, observed.cursorTables.at(-1).collectedAtMs);
            observed.cursorStateEvaluations += 1;
            if (rows.length === 0) observed.inactiveTransitions += 1;
          } catch (error) {
            observed.cursorErrors.push(error);
          }
          await waitForAbort(signal, () => {
            observed.cursorAborts += 1;
          });
        }

        stop() {
          observed.cursorStops += 1;
        }
      },
      collectMacosProcessRows({ snapshot }) {
        observed.cursorTables.push(snapshot);
        return snapshot.rows.some(row => row.commandName.endsWith("/cursor-agent"))
          ? [{ pid: 220, commandName: "/usr/local/bin/cursor-agent", cwd: "/tmp/project" }]
          : [];
      },
    },
  };
}

function observations() {
  return {
    codexErrors: [],
    codexStateEvaluations: 0,
    codexStops: 0,
    codexTables: [],
    cursorAborts: 0,
    cursorErrors: [],
    cursorStateEvaluations: 0,
    cursorStops: 0,
    cursorTables: [],
    cursorOptions: [],
    inactiveTransitions: 0,
  };
}

test("composed Cursor wake scheduler remains monotonic across wall-clock jumps", async () => {
  const observed = observations();
  let wallClock = 1_000;
  const supervisor = composeMacosMonitorSupervisor({
    ...fakeRuntimeModules(observed),
    broker: { getSnapshot: async () => ({ collectedAtMs: 0, rows: [] }) },
    nowMs: () => wallClock,
    env: {},
  });
  supervisor.start();
  await flushTasks();
  await supervisor.stop();
  const options = observed.cursorOptions[0];
  assert.equal(Object.hasOwn(options, "nowMs"), false,
    "composition's wall clock belongs to process metadata, not runner scheduling");
  for (const jump of [86_400_000, -86_400_000]) {
    const sleeps = [];
    const runner = new MacosGrokBuildWatcherRunner({
      ...options,
      sleepImpl(delay, signal) {
        sleeps.push(delay);
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    runner.lastPollAt = runner.nowMs();
    const operation = runner.waitForNextPoll(60_000, undefined, 0);
    wallClock += jump;
    runner.wake();
    await flushTasks();
    assert.equal(sleeps.length, 2);
    assert.ok(sleeps[1] > 0 && sleeps[1] <= 1_000,
      "wall-clock adjustment cannot skip the minimum interval or add a minute delay");
    runner.stop();
    await operation;
  }
});

test("all four macOS lanes consume the same immutable snapshot from one process scan", async () => {
  const observed = observations();
  const modules = fakeRuntimeModules(observed);
  let psCalls = 0;
  const shared = createMacosProcessSnapshotBroker({
    env: { CODING_LIGHT_PS_BIN: "/bin/ps" },
    nowMs: () => 1_000,
    execFileImpl: (_command, _args, _options, callback) => {
      psCalls += 1;
      callback(null, PROCESS_TABLE, "");
    },
  });
  const consumed = [];
  const broker = { async getSnapshot(options) {
    const snapshot = await shared.getSnapshot(options);
    consumed.push(snapshot);
    return snapshot;
  } };
  const claude = createMacosClaudePoll({ broker, nowMs: () => 1000,
    transport: { readTasks: async () => new Map() } });
  const supervisor = composeMacosMonitorSupervisor({
    broker,
    ...modules,
    allowNonDarwin: true,
    env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "/nonexistent-antigravity-fixture/token" },
  });

  supervisor.start();
  const result = await claude();
  assert.equal(result.deliveryFailed, false);
  await flushTasks();
  assert.equal(consumed.length, 4);
  assert.ok(consumed.every(snapshot => snapshot === observed.codexTables[0]));

  assert.equal(psCalls, 1);
  assert.equal(observed.codexTables.length, 1);
  assert.equal(observed.cursorTables.length, 1);
  assert.strictEqual(observed.codexTables[0], observed.cursorTables[0]);
  assert.ok(observed.cursorTables[0].rows.some(row => row.commandName.endsWith("/cursor-agent")));
  assert.equal(observed.codexStateEvaluations, 1);
  assert.equal(observed.cursorStateEvaluations, 1);
  assert.equal(observed.inactiveTransitions, 0);
  assert.deepEqual(supervisor.status(), {
    codex: "running",
    "grok-build": "running",
    antigravity: "running",
  });

  await supervisor.cancelLane("antigravity");
  assert.deepEqual(supervisor.status(), { codex: "running", "grok-build": "running", antigravity: "stopped" });
  assert.equal(psCalls, 1);
  await supervisor.stop();
  await supervisor.wait();
  assert.equal(observed.codexStops, 1);
  assert.equal(observed.cursorStops, 1);
  assert.equal(observed.cursorAborts, 1);
});

test("default macOS monitor startup loads Codex and Grok Build watchers from the configured runtime root", async () => {
  const observed = observations();
  const modules = fakeRuntimeModules(observed);
  const order = [];
  const runtimeRoot = path.join(os.tmpdir(), "configured-runtime");
  const expectedEntry = path.join(runtimeRoot, "adapters/codex-desktop/dist/watcher.js");
  const supervisor = await createDefaultMacosMonitorSupervisor({
    runtimeRoot,
    broker: {
      async getSnapshot() {
        return { collectedAtMs: 0, rows: [] };
      },
    },
    async loadCodexModule(entry) {
      assert.equal(fileURLToPath(entry), expectedEntry);
      order.push("codex");
      return modules.codexModule;
    },
    async loadGrokBuildModule() {
      order.push("grok-build");
      return modules.grokBuildModule;
    },
  });

  assert.deepEqual(new Set(order), new Set(["codex", "grok-build"]));
  await supervisor.stop();
});

test("shared ps failure reaches both state machines as failure, never as inactive", async () => {
  const observed = observations();
  const modules = fakeRuntimeModules(observed);
  let psCalls = 0;
  const broker = createMacosProcessSnapshotBroker({
    env: { CODING_LIGHT_PS_BIN: "/bin/ps" },
    nowMs: () => 1_000,
    execFileImpl: (_command, _args, _options, callback) => {
      psCalls += 1;
      setImmediate(() => callback(new Error("ps denied"), "", ""));
    },
  });
  const supervisor = composeMacosMonitorSupervisor({
    broker,
    ...modules,
    allowNonDarwin: true,
    env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "/nonexistent-antigravity-fixture/token" },
  });

  supervisor.start();
  await flushTasks();

  assert.equal(psCalls, 1);
  assert.equal(observed.codexErrors.length, 1);
  assert.equal(observed.cursorErrors.length, 1);
  assert.equal(observed.codexStateEvaluations, 0);
  assert.equal(observed.cursorStateEvaluations, 0);
  assert.equal(observed.cursorTables.length, 0);
  assert.equal(observed.inactiveTransitions, 0);

  await supervisor.stop();
});

test("a failed monitor lane restarts at 15/30/60/120 seconds without stopping siblings", async () => {
  const events = [];
  const loggerErrors = [];
  const scheduled = [];
  let cursorAttempts = 0;
  const lastingLane = (name) => ({
    start: ({ signal }) => {
      events.push(`${name}:start`);
      return waitForAbort(signal, () => {
        events.push(`${name}:abort`);
      });
    },
    stop() {
      events.push(`${name}:stop`);
    },
  });
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: () => lastingLane("codex"),
    grokBuildLaneFactory: () => {
      cursorAttempts += 1;
      const attempt = cursorAttempts;
      return {
        start() {
          events.push(`cursor:start:${attempt}`);
          if (attempt === 1) return;
          throw new Error(`cursor fatal ${attempt}`);
        },
        stop() {
          events.push(`cursor:stop:${attempt}`);
        },
      };
    },
    restartSchedule(callback, delayMs) {
      const timer = { callback, delayMs, cancelled: false };
      scheduled.push(timer);
      return timer;
    },
    restartCancel(timer) {
      timer.cancelled = true;
    },
    logger: {
      error(...args) {
        loggerErrors.push(args);
      },
    },
  });

  supervisor.start();
  await flushTasks();

  assert.deepEqual(supervisor.status(), {
    codex: "running",
    "grok-build": "backoff",
  });
  assert.deepEqual(events.slice(0, 2), [
    "codex:start",
    "cursor:start:1",
  ]);
  assert.equal(loggerErrors.length, 1);
  assert.match(loggerErrors[0][0], /lane grok-build failed/u);
  assert.equal(scheduled[0].delayMs, 15_000);

  for (const expectedDelay of [30_000, 60_000, 120_000, 120_000]) {
    scheduled.at(-1).callback();
    await flushTasks();
    assert.equal(supervisor.status()["grok-build"], "backoff");
    assert.equal(scheduled.at(-1).delayMs, expectedDelay);
    assert.equal(supervisor.status().codex, "running");
  }
  assert.equal(cursorAttempts, 5);

  const firstStop = supervisor.stop();
  const secondStop = supervisor.stop();
  assert.equal(firstStop, secondStop);
  await firstStop;
  await supervisor.wait();

  assert.equal(events.includes("codex:abort"), true);
  assert.equal(events.includes("codex:stop"), true);
  assert.equal(events.includes("cursor:stop:5"), true);
  assert.equal(scheduled.at(-1).cancelled, true);
  assert.deepEqual(supervisor.status(), {
    codex: "stopped",
    "grok-build": "stopped",
  });
});

test("a lane that stayed healthy resets its in-memory restart backoff", async () => {
  const scheduled = [];
  let clockMs = 0;
  let cursorAttempts = 0;
  let rejectStableCursor;
  const lastingLane = () => ({
    start: ({ signal }) => waitForAbort(signal),
  });
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory: lastingLane,
    grokBuildLaneFactory: () => {
      cursorAttempts += 1;
      if (cursorAttempts === 1) {
        return {
          start() {
            throw new Error("initial cursor failure");
          },
        };
      }
      return {
        start() {
          return new Promise((_resolve, reject) => {
            rejectStableCursor = reject;
          });
        },
      };
    },
    nowMs: () => clockMs,
    restartSchedule(callback, delayMs) {
      const timer = { callback, delayMs };
      scheduled.push(timer);
      return timer;
    },
  });

  supervisor.start();
  await flushTasks();
  assert.equal(scheduled.at(-1).delayMs, 15_000);

  scheduled.at(-1).callback();
  await flushTasks();
  assert.equal(cursorAttempts, 2);
  assert.equal(supervisor.status()["grok-build"], "running");

  clockMs = MACOS_MONITOR_STABLE_WINDOW_MS;
  rejectStableCursor(new Error("cursor failed after stable operation"));
  await flushTasks();

  assert.equal(supervisor.status()["grok-build"], "backoff");
  assert.equal(scheduled.at(-1).delayMs, 15_000);
  assert.equal(supervisor.status().codex, "running");
  await supervisor.stop();
});

test("Antigravity watcher uses the broker's exact app identity and retires only an older leased generation", async () => {
  const controller = new AbortController();
  const firstStart = "Thu Jul 30 12:34:56 2026";
  const secondStart = "Thu Jul 30 12:35:56 2026";
  const executable = "/Applications/Antigravity.app/Contents/MacOS/Antigravity";
  const start = Date.parse("2026-07-30T12:36:00.000Z");
  const requests = [];
  let poll = 0;
  const first = { pid: 50, startIdentity: firstStart, commandName: executable, state: "S" };
  const noise = [
    { ...first, pid: 51, commandName: `${executable} Helper` },
    { ...first, pid: 52, commandName: "/synthetic/agy" },
    { ...first, pid: 53, commandName: "Antigravity" },
    { ...first, pid: 54, commandName: executable, state: "Z" },
  ];
  const source = "antigravity_watcher";
  const taskId = `antigravity-app-process-50-${firstStart}`;
  const generation = "a".repeat(32);
  const row = { task_id: taskId, source, agent: "antigravity", platform: "macos", generation };
  let probes = 0;
  const lane = createAntigravityWatcherLane({
    quotaEnhancer: null,
    probeCliQuota: () => { probes += 1; },
    readRuntimeConfig: () => ({ antigravityCliStatusLineQuotaAccessEnabled: true }),
    broker: { async getSnapshot({ signal }) {
      assert(!signal.aborted);
      return { collectedAtMs: start + poll, rows: [
        { ...first, startIdentity: poll === 0 ? firstStart : secondStart }, ...noise,
      ] };
    } },
    env: { CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18888/event" },
    tokenCache: { get: () => "a".repeat(43) },
    fetchImpl: async (url, { signal, headers, method, body }) => {
      assert(!signal.aborted);
      if (method === "POST") {
        assert.equal(url, "http://127.0.0.1:18888/event");
        requests.push(JSON.parse(body));
        return { ok: true };
      }
      assert.equal(url, "http://127.0.0.1:18888/projects");
      assert.equal(headers["X-Coding-Lights-Watcher-Lease"], "antigravity-macos");
      return { ok: true, json: async () => ({ ok: true, data: poll === 0 ? [] : [{
        project_id: "antigravity-app", tasks: [
          { ...row, updated_at: new Date(start).toISOString() },
          { ...row, task_id: row.task_id.replace("-50-", "-60-"), updated_at: new Date(start + 5).toISOString() },
          { ...row, source: "antigravity_hook_stop" },
        ],
      }] }) };
    },
    pause: async (delayMs) => {
      assert.equal(delayMs, 15_000);
      poll += 1;
      if (poll === 2) controller.abort();
    },
  });
  await lane.start({ signal: controller.signal });
  assert.equal(probes, 0, "unplugging an authorized quota probe preserves presence delivery");
  assert.deepEqual(requests.map(event => [event.task_id, event.status, event.expected_generation]), [
    [taskId, "idle", undefined],
    [`antigravity-app-process-50-${secondStart}`, "idle", undefined],
    [taskId, "inactive", generation],
  ]);
  assert.equal(requests[0].message, "Antigravity 已打开");
  assert.equal(requests[0].client_surface, "desktop");
  assert(requests.every(event => event.source === source && event.project_id === "antigravity-app"));
});

test("Antigravity quota probe requires an authorized desktop and cools down across failures and missing samples", async () => {
  const controller = new AbortController();
  const row = {pid: 50, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S"};
  const app = {...row, commandName: "/Applications/Antigravity.app/Contents/MacOS/Antigravity"};
  const cli = {...row, commandName: "/synthetic/agy"};
  const fresh = [{platform: "antigravity", windows: [{key: "gemini-weekly", remaining_percent: 70}]}];
  const missing = [{platform: "antigravity", windows: []}, {platform: "claude-code", windows: [{}]}];
  const minute = 60_000;
  const steps = [
    [0, [cli], true, missing], [1, [app], false, missing], [2, [app], true, fresh],
    [3, [app], true, missing], [4, [app], true, missing], [minute, [], true, missing],
    [15 * minute + 2, [app], true, missing], [15 * minute + 3, [app], true, fresh],
    [30 * minute + 3, [app], true, fresh], [45 * minute + 3, [app], true, missing],
  ];
  const env = {CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18888/event"};
  const homeDir = "/synthetic/home";
  const probes = [];
  const aborted = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let index = 0;
  const lane = createAntigravityWatcherLane({
    env, homeDir, quotaClock: () => steps[index][0],
    broker: {getSnapshot: async () => ({rows: steps[index][1], collectedAtMs: Date.now()})},
    readRuntimeConfig: async () => ({antigravityCliStatusLineQuotaAccessEnabled: steps[index][2]}),
    tokenCache: {get: () => "a".repeat(43)},
    fetchImpl: async () => ({ok: true, json: async () => ({ok: true, data: [], quotas: steps[index][3]})}),
    probeCliQuota: input => {
      probes.push({index, input});
      if (probes.length === 1) throw new Error("synthetic failed probe");
      if (probes.length === 2) return Promise.reject(new Error("synthetic late failure"));
      input.signal.addEventListener("abort", () => aborted.resolve(), {once: true});
      return closed.promise;
    },
    pause: async () => { if (++index === steps.length) controller.abort(); },
  });
  let stopped = false;
  const run = lane.start({signal: controller.signal}).then(() => { stopped = true; });
  await aborted.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  closed.resolve();
  await run;
  assert.deepEqual(probes.map(probe => probe.index), [3, 7, 8]);
  assert(probes.every(({input}) => input.homeDir === homeDir && input.signal.aborted));
});

test("quota abort requests SIGKILL on both the PTY session group and script group and waits for close", async () => {
  const controller = new AbortController();
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new EventEmitter();
  child.stdout.resume = () => {};
  const signals = [];
  const started = Promise.withResolvers();
  let closed = false;
  const run = probeInstalledCliQuota({homeDir: "/synthetic", signal: controller.signal}, {
    resolveExecutable: async () => "/synthetic/probe",
    killProcessGroup(pid, sig) { signals.push([pid, sig]); },
    dwellMs: 60_000,
    spawnProcess(command, args, options) {
      assert.equal(command, "/usr/bin/script");
      assert.deepEqual(args, ["-q", "/dev/null", "/bin/sh", "-c", 'printf "__PGID__:%s\\n" "$$"; exec "$1"', "sh", "/synthetic/probe"]);
      assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
      assert.equal(options.detached, true);
      assert.equal(options.env.TERM, "xterm-256color");
      started.resolve();
      return child;
    },
  }).then(() => { closed = true; });
  await started.promise;
  child.stdout.emit("data", "__PGID__:4343\r\n");
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  assert.deepEqual(signals, [[4343, "SIGKILL"], [4242, "SIGKILL"]]);
  child.emit("close", null, "SIGKILL");
  await run;
  assert.equal(closed, true);
});

test("real /usr/bin/script probe terminates a SIGHUP-ignoring inner process group on dwell and abort", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pty-probe-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const pidFile = path.join(directory, "inner.pid");
  const scriptBin = path.join(directory, "hold-hup.sh");
  fs.writeFileSync(scriptBin, `#!/bin/sh\necho "$$" > "${pidFile}"\ntrap "" HUP\nexec /bin/sleep 30\n`, {mode: 0o700});
  const waitPid = async isFinished => {
    for (let i = 0; i < 240; i++) {
      if (fs.existsSync(pidFile)) {
        const value = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isSafeInteger(value) && value > 0) return value;
      }
      if (isFinished()) throw new Error("probe exited before inner script wrote pid");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("inner probe did not start");
  };
  const assertDead = async pid => {
    const gone = target => {
      try { process.kill(target, 0); return false; }
      catch (error) {
        if (error.code === "ESRCH") return true;
        // The group may be temporarily inaccessible while exiting. Only absence is a pass.
        if (error.code === "EPERM") return false;
        throw error;
      }
    };
    for (let i = 0; i < 40; i++) {
      if (gone(-pid) && gone(pid)) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(`inner process group ${pid} remained alive`);
  };

  // Case 1: abort SIGKILLs inner SIGHUP+TERM-ignoring process group (warms /usr/bin/script first).
  const stubTerm = path.join(directory, "hold-hup-term.sh");
  fs.writeFileSync(stubTerm, `#!/bin/sh\necho "$$" > "${pidFile}"\ntrap "" HUP TERM\nwhile true; do /bin/sleep 1; done\n`, {mode: 0o700});
  let abortDone = false;
  const abortController = new AbortController();
  const abortRun = probeInstalledCliQuota({homeDir: directory, signal: abortController.signal}, {
    resolveExecutable: async () => stubTerm,
    dwellMs: 30_000,
    killGraceMs: 200,
  }).finally(() => { abortDone = true; });
  const abortPid = await waitPid(() => abortDone);
  abortController.abort();
  await abortRun;
  await assertDead(abortPid);

  // Case 2: dwell timeout cleanly terminates inner SIGHUP-ignoring process group via -ptyPgid SIGTERM.
  fs.rmSync(pidFile, {force: true});
  let dwellDone = false;
  const dwellController = new AbortController();
  const dwellRun = probeInstalledCliQuota({homeDir: directory, signal: dwellController.signal}, {
    resolveExecutable: async () => scriptBin,
    dwellMs: 3_500,
    killGraceMs: 500,
  }).finally(() => { dwellDone = true; });
  const dwellPid = await waitPid(() => dwellDone);
  await dwellRun;
  await assertDead(dwellPid);
});

test("Antigravity executable resolution skips insecure and non-executable targets in installation order", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-fixture-"));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const candidates = ["missing", "directory", "dangling", "writable-link", "non-executable", "valid-link", "second-valid"]
    .map(name => path.join(directory, name));
  const [missing, folder, dangling, unsafeLink, nonExecutable, link, secondValid] = candidates;
  const valid = path.join(directory, "linked-executable");
  const unsafe = path.join(directory, "writable");
  fs.mkdirSync(folder);
  fs.symlinkSync(missing, dangling);
  fs.writeFileSync(unsafe, "");
  fs.chmodSync(unsafe, 0o777);
  fs.symlinkSync(unsafe, unsafeLink);
  fs.writeFileSync(nonExecutable, "", {mode: 0o600});
  fs.writeFileSync(valid, "", {mode: 0o700});
  fs.symlinkSync(valid, link);
  fs.writeFileSync(secondValid, "", {mode: 0o700});
  assert.equal(await resolveAntigravityCliExecutable(candidates.slice(0, 5)), undefined);
  assert.equal(await resolveAntigravityCliExecutable(candidates), fs.realpathSync(valid));
});

test("watcher poll lane wake() interrupts an absent 60s sleep without aborting the lane", async () => {
  const { createWatcherPollLane } = await import("../src/macos/watcher-poll-lane.mjs");
  const controller = new AbortController();
  let polls = 0;
  let now = 10_000;
  let sleepAbortSignal = null;
  let resolveSleeping;
  const sleeping = new Promise((resolve) => { resolveSleeping = resolve; });
  let resolveSecond;
  const secondPoll = new Promise((resolve) => { resolveSecond = resolve; });
  const lane = createWatcherPollLane({
    assertOwnership() {},
    nowMs: () => now,
    poll: async () => {
      polls += 1;
      if (polls === 2) {
        resolveSecond();
        controller.abort();
      }
      return { deliveryFailed: false, toolPresent: false, fastPoll: false };
    },
    pause: (delayMs, signal) => new Promise((resolve, reject) => {
      sleepAbortSignal = signal;
      if (polls === 1 && delayMs === 60_000) resolveSleeping();
      const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  });
  const run = lane.start({ signal: controller.signal });
  await sleeping;
  assert.equal(polls, 1);
  now += 1_500;
  lane.wake();
  assert.equal(sleepAbortSignal.aborted, true);
  await secondPoll;
  await run;
  assert.equal(polls, 2);
});

test("supervisor reports lane degradation on failures and clears only after a real healthy observation", async () => {
  const reports = [];
  let retry;
  let releaseSecond;
  let attempts = 0;
  let secondReportHealth;
  const sibling = () => ({ start: ({ signal, reportHealth }) => { reportHealth(true); return waitForAbort(signal); } });
  const supervisor = createMacosMonitorSupervisor({
    codexLaneFactory() {
      attempts += 1;
      if (attempts === 1) throw new Error("factory boom");
      return {
        start({ signal, reportHealth }) {
          secondReportHealth = reportHealth;
          return new Promise((resolve) => {
            releaseSecond = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      };
    },
    grokBuildLaneFactory: sibling,
    claudeLaneFactory: sibling,
    acquireClaudePublisher: async () => { throw new Error("publisher busy"); },
    reportLaneHealth: ({ lane, healthy }) => reports.push([lane, healthy]),
    restartSchedule(callback) { retry = callback; return 1; },
    restartCancel() {},
  });
  supervisor.start();
  await awaitMonitorState(() => supervisor.status().claude === "blocked" && supervisor.status().codex === "backoff");
  assert.ok(reports.some(([lane, healthy]) => lane === "codex" && healthy === false));
  assert.ok(reports.some(([lane, healthy]) => lane === "claude" && healthy === false));
  assert.ok(!reports.some(([lane, healthy]) => lane === "codex" && healthy === true));

  // Restarting codex alone must not clear degradation before a healthy poll occurs.
  retry();
  await flushTasks();
  assert.equal(supervisor.status().codex, "running");
  assert.ok(!reports.some(([lane, healthy]) => lane === "codex" && healthy === true));

  // Only an explicit healthy observation clears codex degradation.
  secondReportHealth(true);
  assert.deepEqual(reports.filter(([lane]) => lane === "codex"), [["codex", false], ["codex", true]]);
  releaseSecond?.();
  await supervisor.stop();
});

test("daemon lane health reporter syncs to loopback /monitor-health and retries transient outages", async () => {
  const calls = [];
  let failFirst = true;
  const controller = new AbortController();
  const report = monitorModule.createDaemonLaneHealthReporter({
    env: {
      CODING_LIGHT_ACCESS_TOKEN: "T".repeat(43),
      CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18765/event",
    },
    signal: controller.signal,
    retryDelaysMs: [15],
    async fetchImpl(url, options) {
      calls.push({ url, auth: options.headers.Authorization, body: JSON.parse(options.body) });
      if (failFirst) {
        failFirst = false;
        throw new Error("daemon restarting");
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  report({ lane: "codex", healthy: false });
  await awaitMonitorState(() => calls.length >= 2);
  assert.equal(calls[0].url, "http://127.0.0.1:18765/monitor-health");
  assert.equal(calls[0].auth, `Bearer ${"T".repeat(43)}`);
  assert.deepEqual(calls[0].body, { lane: "codex", healthy: false });
  assert.deepEqual(calls[1].body, { lane: "codex", healthy: false });
  report({ lane: "codex", healthy: true });
  await awaitMonitorState(() => calls.length >= 3);
  assert.deepEqual(calls[2].body, { lane: "codex", healthy: true });
  // Heartbeat refreshes for monitor must re-deliver even when monitor was already healthy.
  report({ lane: "monitor", healthy: true, heartbeat: true });
  await awaitMonitorState(() => calls.length >= 4);
  assert.deepEqual(calls[3].body, { lane: "monitor", healthy: true });
  report({ lane: "monitor", healthy: true, heartbeat: true });
  await awaitMonitorState(() => calls.length >= 5);
  assert.deepEqual(calls[4].body, { lane: "monitor", healthy: true });
  controller.abort();
});

test("real Antigravity watcher lane propagates consecutive poll failures and recovery through reportHealth", async () => {
  const reports = [];
  const delays = [];
  let allowProjects = false;
  const controller = new AbortController();
  const lane = createAntigravityWatcherLane({
    broker: {
      async getSnapshot() {
        return { collectedAtMs: Date.now(), rows: [] };
      },
    },
    env: {
      CODING_LIGHT_ACCESS_TOKEN: "A".repeat(43),
      CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18765/event",
    },
    async fetchImpl() {
      if (!allowProjects) throw new Error("daemon temporarily unavailable");
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) };
    },
    async pause(delayMs, signal) {
      delays.push(delayMs);
      if (delays.length === 1) {
        assert.deepEqual(reports, [], "first transient failure must retry quickly without degrading health");
        return;
      }
      if (reports.length === 1) {
        allowProjects = true;
        return;
      }
      controller.abort();
      await waitForAbort(signal);
    },
  });
  await lane.start({
    signal: controller.signal,
    reportHealth: (healthy) => reports.push(healthy),
  });
  assert.deepEqual(delays, [2_000, 15_000, 60_000]);
  assert.deepEqual(reports, [false, true]);
});

test("watcher poll lane recovers from a single transient failure without reporting unhealthy", async () => {
  const reports = [];
  const delays = [];
  let polls = 0;
  const controller = new AbortController();
  const lane = createWatcherPollLane({
    assertOwnership() {},
    async poll() {
      polls += 1;
      if (polls === 1) throw new Error("transient glitch");
      return { toolPresent: false, deliveryFailed: false };
    },
    async pause(delayMs) {
      delays.push(delayMs);
      if (delays.length === 2) controller.abort();
    },
  });
  await lane.start({
    signal: controller.signal,
    reportHealth: (healthy) => reports.push(healthy),
  });
  assert.deepEqual(delays, [2_000, 60_000]);
  assert.deepEqual(reports, [true]);
});

test("watcher poll lane times out hung poll promises that ignore AbortSignal and reports unhealthy on consecutive failures", async () => {
  const reports = [];
  const delays = [];
  const controller = new AbortController();
  const lane = createWatcherPollLane({
    assertOwnership() {},
    pollTimeoutMs: 30,
    poll: () => new Promise(() => {}),
    pause: async (delayMs) => {
      delays.push(delayMs);
      if (delays.length === 1) {
        assert.deepEqual(reports, []);
        return;
      }
      controller.abort();
    },
  });
  await lane.start({
    signal: controller.signal,
    reportHealth: (healthy) => reports.push(healthy),
  });
  assert.deepEqual(delays, [2_000, 15_000]);
  assert.deepEqual(reports, [false]);
});

test("watcher poll lane fails immediately on mid-poll ownership loss on both error and success paths", async () => {
  for (const mode of ["error", "success"]) {
    let owned = true;
    const delays = [];
    const reports = [];
    const controller = new AbortController();
    const lane = createWatcherPollLane({
      assertOwnership() {
        if (!owned) throw new Error("publisher lock lost");
      },
      async poll() {
        owned = false;
        if (mode === "error") throw new Error("publisher lock lost");
        return { toolPresent: false, deliveryFailed: false };
      },
      async pause(delayMs) {
        delays.push(delayMs);
      },
    });
    await assert.rejects(
      lane.start({ signal: controller.signal, reportHealth: (healthy) => reports.push(healthy) }),
      /publisher lock lost/u,
    );
    assert.deepEqual(delays, [], mode);
    assert.deepEqual(reports, [], mode);
  }
});

test("supervisor never clears monitor degradation until a real lane completes a healthy poll", async () => {
  const reports = [];
  let now = 100_000;
  let reportCodex;
  const controller = new AbortController();
  const supervisor = createMacosMonitorSupervisor({
    abortController: controller,
    nowMs: () => now,
    codexLaneFactory: () => ({
      start({ signal, reportHealth }) {
        reportCodex = reportHealth;
        return waitForAbort(signal);
      },
    }),
    grokBuildLaneFactory: () => ({
      start({ signal }) {
        // Stalled lane that never completes a healthy poll.
        return waitForAbort(signal);
      },
    }),
    reportLaneHealth: (event) => reports.push(event),
  });
  supervisor.start();
  await flushTasks();
  // Even if wall clock advances well past 2 seconds, no monitor healthy report is emitted yet.
  now += 10_000;
  assert.deepEqual(reports.filter((item) => item.lane === "monitor"), []);
  // First real healthy poll emits monitor healthy heartbeat; a second poll >= 60s later refreshes it.
  reportCodex(true);
  assert.equal(reports.filter((item) => item.lane === "monitor" && item.healthy === true).length, 1);
  now += 65_000;
  reportCodex(true);
  assert.equal(reports.filter((item) => item.lane === "monitor" && item.healthy === true).length, 2);
  await supervisor.stop();
});
