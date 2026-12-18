import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";
import {
  GROK_BUILD_WORKSPACE_HEARTBEAT_INTERVAL_MS,
  GROK_BUILD_WORKSPACE_LIMIT,
  GROK_BUILD_WORKSPACE_REPORT_CONCURRENCY,
  GrokBuildWorkspaceReporter,
  buildGrokBuildWorkspaceSnapshot,
  grokBuildWorkspaceTaskId,
  reportGrokBuildWorkspaceEvents,
} from "../../../adapters/grok-build/workspace-extension/workspace-reporter.mjs";
import { canonicalProjectPath } from "../src/shared/project-identity.mjs";

const VALID_TOKEN = "W".repeat(43);
const VALID_CONTENT_IDENTITY = "c".repeat(64);
const VALID_WATCHER_LEASE = `grok-build-workspace-${VALID_CONTENT_IDENTITY}`;
const require = createRequire(import.meta.url);
const { createLatestOnlyScheduler } = require(
  "../../../adapters/grok-build/workspace-extension/extension.cjs",
);

function retryClock() {
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeoutImpl(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeoutImpl(id) { timers.delete(id); },
    delays() { return [...timers.values()].map((timer) => timer.delay); },
    async fire() {
      assert.equal(timers.size, 1);
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      await timer.callback();
    },
  };
}

function workspaceFixture(t, count = 2, windowId = "retry-window") {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-workspace-retry-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const roots = Array.from({ length: count }, (_, index) => path.join(root, `root-${index}`));
  roots.forEach((directory) => fs.mkdirSync(directory));
  const posted = [];
  const state = { eventOk: true, leaseOk: true, leaseRequests: 0 };
  const reporter = new GrokBuildWorkspaceReporter({
    contentIdentity: VALID_CONTENT_IDENTITY,
    windowId,
    platform: "darwin",
    env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: async (_url, request) => {
      if (request.method === "GET") {
        state.leaseRequests += 1;
        return {
          ok: state.leaseOk, status: state.leaseOk ? 200 : 503,
          json: async () => ({ ok: state.leaseOk, watcher_leases: state.leaseOk ? [VALID_WATCHER_LEASE] : [] }),
        };
      }
      const event = JSON.parse(request.body);
      posted.push(event);
      const ok = typeof state.eventOk === "function" ? state.eventOk(event) : state.eventOk;
      return { ok, status: ok ? 200 : 503, json: async () => ({ ok }) };
    },
  });
  return { root, roots, posted, state, reporter };
}

test("workspace scheduler retries resolved event and lease failures at 1/2/5 seconds only", async (t) => {
  for (const failure of ["eventOk", "leaseOk"]) {
    const fixture = workspaceFixture(t);
    fixture.state[failure] = false;
    const clock = retryClock();
    let attempts = 0;
    const scheduler = createLatestOnlyScheduler((roots, options) => {
      attempts += 1;
      return fixture.reporter.sync(roots, options);
    }, clock);
    t.after(() => scheduler.close());
    await scheduler.request(fixture.roots);
    for (const delay of [1000, 2000, 5000]) {
      assert.deepEqual(clock.delays(), [delay], failure);
      await clock.fire();
    }
    assert.equal(attempts, 4);
    assert.deepEqual(clock.delays(), []);
    await scheduler.request(fixture.roots, { retry: false });
    assert.equal(attempts, 5);
    assert.deepEqual(clock.delays(), [], "steady heartbeat does not start rapid retries");
  }
});

test("partially accepted current roots remain retireable on a newer empty snapshot", async (t) => {
  const fixture = workspaceFixture(t);
  fixture.state.eventOk = (event) => event.cwd.endsWith("root-0");
  const failed = await fixture.reporter.sync(fixture.roots);
  assert.equal(failed.results.some((result) => result.ok), true);
  assert.equal(failed.results.some((result) => !result.ok), true);
  fixture.state.eventOk = true;
  const closed = await fixture.reporter.sync([]);
  assert.equal(closed.inactiveEvents.length, 2, "also retire delivery with uncertain/failed acknowledgement");
  assert.equal(closed.events.every((event) => event.status === "inactive"), true);
  assert.equal(closed.delivered, true);
  assert.deepEqual(fixture.reporter.previousEvents, []);
});

test("a superseded snapshot cannot renew the complete-current workspace lease", async (t) => {
  const fixture = workspaceFixture(t, 1);
  const result = await fixture.reporter.sync(fixture.roots, { isCurrent: () => false });
  assert.equal(result.leaseReported, false);
});

test("heartbeat preserves the active event retry budget; a new snapshot replaces backoff", async (t) => {
  const fixture = workspaceFixture(t);
  fixture.state.eventOk = false;
  const clock = retryClock();
  const scheduler = createLatestOnlyScheduler((roots, options) => fixture.reporter.sync(roots, options), clock);
  t.after(() => scheduler.close());
  await scheduler.request([fixture.roots[0]]);
  await scheduler.request([fixture.roots[0]], { retry: false });
  assert.deepEqual(clock.delays(), [1000]);
  await clock.fire();
  assert.deepEqual(clock.delays(), [2000]);
  await scheduler.request([fixture.roots[0]], { retry: false });
  assert.deepEqual(clock.delays(), [2000]);
  await scheduler.request([fixture.roots[1]]);
  assert.deepEqual(clock.delays(), [1000], "new folder change receives its own budget");
  fixture.state.eventOk = true;
  await clock.fire();
  assert.deepEqual(clock.delays(), []);
  assert.deepEqual(fixture.reporter.previousEvents.map((event) => event.cwd), [fixture.roots[1]]);
  await scheduler.request([]);
  assert.deepEqual(clock.delays(), [], "empty successful snapshot needs no lease or retry");
});

test("a coincident heartbeat cannot downgrade inflight folder-change delivery", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const clock = retryClock();
  let calls = 0;
  let current;
  const scheduler = createLatestOnlyScheduler(async (_roots, options) => {
    calls += 1;
    current = options.isCurrent;
    await blocked;
    return { delivered: false };
  }, clock);
  const operation = scheduler.request(["project"]);
  scheduler.request(["project"], { retry: false });
  assert.equal(current(), true);
  release();
  await operation;
  assert.equal(calls, 1);
  assert.deepEqual(clock.delays(), [1000]);
  await scheduler.close();
});

test("latest snapshot waits for all four old deliveries and skips the superseded lease", async (t) => {
  const fixture = workspaceFixture(t, 6);
  const originalFetch = fixture.reporter.fetchImpl;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let started;
  const allStarted = new Promise((resolve) => { started = resolve; });
  let active = 0;
  let maxActive = 0;
  let oldRequests = 0;
  fixture.reporter.fetchImpl = async (url, request) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (request.method === "POST" && JSON.parse(request.body).status === "idle"
        && fixture.roots.slice(0, 4).includes(JSON.parse(request.body).cwd)) {
        oldRequests += 1;
        if (oldRequests === 4) started();
        await blocked;
        if (oldRequests === 4 && JSON.parse(request.body).cwd === fixture.roots[0]) {
          throw new Error("uncertain transport result");
        }
      }
      return await originalFetch(url, request);
    } finally { active -= 1; }
  };
  const clock = retryClock();
  const scheduler = createLatestOnlyScheduler((roots, options) => fixture.reporter.sync(roots, options), clock);
  t.after(() => scheduler.close());
  const operation = scheduler.request(fixture.roots.slice(0, 4));
  await allStarted;
  scheduler.request([fixture.roots[4]]);
  scheduler.request([fixture.roots[5]]);
  assert.equal(fixture.posted.length, 0);
  release();
  await operation;
  assert.equal(maxActive, 4);
  assert.equal(active, 0);
  assert.equal(fixture.state.leaseRequests, 1);
  assert.equal(fixture.posted.some((event) => event.cwd === fixture.roots[4]), false);
  assert.equal(fixture.posted.filter((event) => event.status === "inactive").length, 4);
  assert.deepEqual(fixture.reporter.previousEvents.map((event) => event.cwd), [fixture.roots[5]]);
  assert.deepEqual(clock.delays(), []);
});

test("close waits for inflight delivery, discards pending work and permits exact shutdown", async (t) => {
  const fixture = workspaceFixture(t);
  const originalFetch = fixture.reporter.fetchImpl;
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let started;
  const requestStarted = new Promise((resolve) => { started = resolve; });
  fixture.reporter.fetchImpl = async (url, request) => {
    if (request.method === "POST" && JSON.parse(request.body).status === "idle") {
      started();
      await blocked;
    }
    return originalFetch(url, request);
  };
  const clock = retryClock();
  const scheduler = createLatestOnlyScheduler((roots, options) => fixture.reporter.sync(roots, options), clock);
  const operation = scheduler.request([fixture.roots[0]]);
  await requestStarted;
  scheduler.request([fixture.roots[1]]);
  let closed = false;
  const closing = scheduler.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  release();
  await operation;
  await closing;
  const shutdown = await fixture.reporter.shutdown();
  assert.equal(shutdown.delivered, true);
  assert.deepEqual(fixture.posted.map((event) => [event.cwd, event.status]), [
    [fixture.roots[0], "idle"], [fixture.roots[0], "inactive"],
  ]);
  assert.equal(fixture.state.leaseRequests, 0);
  assert.deepEqual(clock.delays(), []);
  await scheduler.request(fixture.roots);
  assert.equal(fixture.posted.length, 2);
});

test("close cancels backoff and failure recovery does not revive its timer", async (t) => {
  const fixture = workspaceFixture(t);
  fixture.state.eventOk = false;
  const clock = retryClock();
  const scheduler = createLatestOnlyScheduler((roots, options) => fixture.reporter.sync(roots, options), clock);
  await scheduler.request(fixture.roots);
  assert.deepEqual(clock.delays(), [1000]);
  await scheduler.close();
  assert.deepEqual(clock.delays(), []);
  fixture.state.eventOk = true;
  assert.equal((await fixture.reporter.shutdown()).delivered, true);
});

test("production deactivate clears heartbeat before awaiting close and exact shutdown", async (t) => {
  const fixture = workspaceFixture(t);
  fixture.state.eventOk = false;
  const clock = retryClock();
  const scheduler = createLatestOnlyScheduler((roots, options) => fixture.reporter.sync(roots, options), clock);
  await scheduler.request(fixture.roots);
  const source = fs.readFileSync(
    new URL("../../../adapters/grok-build/workspace-extension/extension.cjs", import.meta.url), "utf8",
  );
  const handler = source.match(/^async function deactivate\(\) \{[\s\S]*?^\}/mu)?.[0];
  assert.ok(handler, "execute the actual production handler, not a duplicate implementation");
  const cleared = [];
  const heartbeat = {};
  const context = vm.createContext({
    activeReporter: fixture.reporter, activeScheduler: scheduler, activeHeartbeat: heartbeat,
    clearInterval: (value) => { cleared.push(value); },
  });
  fixture.state.eventOk = true;
  await vm.runInContext("(" + handler + ")()", context);
  assert.deepEqual(cleared, [heartbeat]);
  assert.equal(context.activeReporter, undefined);
  assert.equal(context.activeScheduler, undefined);
  assert.equal(context.activeHeartbeat, undefined);
  assert.deepEqual(clock.delays(), []);
  assert.deepEqual(fixture.reporter.previousEvents, []);
  assert.equal(fixture.posted.filter((event) => event.status === "inactive").length, 2);
});

test("alternating full root sets retain at most 32 possible owners until retirement recovers", async (t) => {
  const fixture = workspaceFixture(t, 96);
  fixture.state.eventOk = false;
  await fixture.reporter.sync(fixture.roots.slice(0, 32));
  const originalIds = fixture.reporter.previousEvents.map((event) => event.task_id);
  for (let index = 0; index < 12; index += 1) {
    const offset = index % 2 ? 64 : 32;
    const result = await fixture.reporter.sync(fixture.roots.slice(offset, offset + 32));
    assert.equal(result.delivered, false);
    assert.equal(result.events.length, 32);
    assert.equal(result.events.every((event) => event.status === "inactive"), true);
    assert.deepEqual(fixture.reporter.previousEvents.map((event) => event.task_id), originalIds);
  }
  assert.equal(fixture.posted.filter((event) => event.status === "idle").length, 32);
  fixture.state.eventOk = true;
  const restored = await fixture.reporter.sync(fixture.roots.slice(64));
  assert.equal(restored.delivered, true);
  assert.equal(restored.events.length, 64);
  assert.equal(restored.events.slice(0, 32).every((event) => event.status === "inactive"), true);
  assert.equal(restored.events.slice(32).every((event) => event.status === "idle"), true);
  assert.equal(fixture.reporter.previousEvents.length, 32);
  assert.deepEqual(fixture.reporter.previousEvents.map((event) => event.cwd), fixture.roots.slice(64));
});

test("partial retirement keeps only unresolved owners and lease failure survives a root change", async (t) => {
  const fixture = workspaceFixture(t, 3);
  fixture.state.leaseOk = false;
  assert.equal((await fixture.reporter.sync(fixture.roots.slice(0, 2))).delivered, false);
  fixture.state.eventOk = (event) => event.cwd === fixture.roots[0];
  const failed = await fixture.reporter.sync([fixture.roots[2]]);
  assert.equal(failed.delivered, false);
  assert.equal(failed.events.every((event) => event.status === "inactive"), true);
  assert.deepEqual(fixture.reporter.previousEvents.map((event) => event.cwd), [fixture.roots[1]]);
  fixture.state.eventOk = true;
  fixture.state.leaseOk = true;
  const restored = await fixture.reporter.sync([fixture.roots[2]]);
  assert.equal(restored.delivered, true);
  assert.deepEqual(restored.events.map((event) => [event.cwd, event.status]), [
    [fixture.roots[1], "inactive"], [fixture.roots[2], "idle"],
  ]);
});

test("an over-limit snapshot cannot retire or contaminate existing ownership", async (t) => {
  const fixture = workspaceFixture(t, 33);
  await fixture.reporter.sync([fixture.roots[0]]);
  const before = [...fixture.reporter.previousEvents];
  const posts = fixture.posted.length;
  const leases = fixture.state.leaseRequests;
  await assert.rejects(fixture.reporter.sync(fixture.roots), /bounded limit/u);
  assert.deepEqual(fixture.reporter.previousEvents, before);
  assert.equal(fixture.posted.length, posts);
  assert.equal(fixture.state.leaseRequests, leases);
  assert.equal((await fixture.reporter.sync([fixture.roots[1]])).delivered, true);
});

test("activation retains one overflow sentinel rather than a misleading truncated snapshot", async () => {
  const source = fs.readFileSync(
    new URL("../../../adapters/grok-build/workspace-extension/extension.cjs", import.meta.url), "utf8",
  );
  const sync = source.match(/const sync = (\(retry = true\) => \{[\s\S]*?\n  \});/u)?.[1];
  assert.ok(sync);
  const requests = [];
  const context = vm.createContext({
    vscode: { workspace: { workspaceFolders: [
      { uri: { scheme: "untitled", fsPath: "ignored" } },
      ...Array.from({ length: 100 }, (_, index) => ({ uri: { scheme: "file", fsPath: "root-" + index } })),
    ] } },
    reporterModule: { GROK_BUILD_WORKSPACE_LIMIT },
    scheduler: { request: (roots, options) => { requests.push({ roots: [...roots], options }); } },
  });
  await vm.runInContext("(" + sync + ")()", context);
  assert.equal(requests[0].roots.length, 33);
  assert.equal(requests[0].roots[0], "root-0");
  assert.equal(requests[0].roots[32], "root-32");
  assert.equal(requests[0].options.retry, true);
});

test("two Cursor windows have independent lifetime even for the same root", async (t) => {
  const first = workspaceFixture(t, 1, "first-window");
  const second = workspaceFixture(t, 1, "second-window");
  await first.reporter.sync(first.roots);
  await second.reporter.sync(first.roots);
  const secondTask = second.reporter.previousEvents[0].task_id;
  assert.notEqual(first.reporter.previousEvents[0].task_id, secondTask);
  await first.reporter.shutdown();
  assert.deepEqual(first.reporter.previousEvents, []);
  assert.equal(second.reporter.previousEvents[0].task_id, secondTask);
  assert.equal(second.posted.some((event) => event.status === "inactive"), false);
  assert.equal(first.posted.some((event) => event.task_id === secondTask), false);
});

test("Cursor workspace identity is stable, bounded, and contains no conversation data", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-grok-build-workspace-"));
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const nowIso = "2026-08-24T09:00:00.000Z";
    const snapshot = buildGrokBuildWorkspaceSnapshot({
      projectPaths: [first, first, second],
      windowId: "cursor-window-1",
      nowIso,
      platform: "darwin",
    });

    assert.equal(snapshot.currentEvents.length, 2);
    assert.equal(snapshot.inactiveEvents.length, 0);
    assert.equal(snapshot.currentEvents[0].status, "idle");
    assert.equal(snapshot.currentEvents[0].source, "grok_build_workspace_watcher");
    assert.equal(snapshot.currentEvents[0].timestamp, nowIso);
    assert.match(snapshot.currentEvents[0].task_id, /^grok-build-workspace-[0-9a-f]{32}$/u);
    assert.equal(JSON.stringify(snapshot).includes("prompt"), false);
    assert.equal(JSON.stringify(snapshot).includes("conversation"), false);
    assert.equal(
      grokBuildWorkspaceTaskId("cursor-window-1", canonicalProjectPath(snapshot.currentEvents[0].cwd)),
      snapshot.currentEvents[0].task_id,
    );
    assert.equal(GROK_BUILD_WORKSPACE_HEARTBEAT_INTERVAL_MS, 60_000);

    assert.throws(() => buildGrokBuildWorkspaceSnapshot({
      projectPaths: Array.from({ length: GROK_BUILD_WORKSPACE_LIMIT + 1 }, () => first),
      windowId: "cursor-window-1",
      platform: "darwin",
    }), /bounded limit/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Cursor workspace reporter keeps only current in-memory state and retires exact folders", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-cursor-reporter-"));
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const posted = [];
    let leaseRequests = 0;
    const fetchImpl = async (url, request) => {
      if (request.method === "GET") {
        leaseRequests += 1;
        assert.equal(url, "http://127.0.0.1:8765/projects");
        assert.equal(
          request.headers["X-Coding-Lights-Watcher-Lease"],
          VALID_WATCHER_LEASE,
        );
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, watcher_leases: [VALID_WATCHER_LEASE] }),
        };
      }
      posted.push({ url, event: JSON.parse(request.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      };
    };
    const reporter = new GrokBuildWorkspaceReporter({
      contentIdentity: VALID_CONTENT_IDENTITY,
      windowId: "cursor-window-2",
      platform: "darwin",
      env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
      fetchImpl,
      nowIso: () => "2026-08-24T10:00:00.000Z",
    });

    const firstSync = await reporter.sync([first, second]);
    assert.equal(firstSync.results.every((result) => result.ok), true);
    assert.equal(firstSync.leaseReported, true);
    assert.equal(posted.length, 2);
    const secondSync = await reporter.sync([second]);
    assert.deepEqual(
      secondSync.events.map((event) => event.status),
      ["inactive", "idle"],
    );
    assert.equal(reporter.previousEvents.length, 1);
    const shutdown = await reporter.shutdown();
    assert.deepEqual(shutdown.events.map((event) => event.status), ["inactive"]);
    assert.equal(shutdown.leaseReported, false);
    assert.equal(reporter.previousEvents.length, 0);
    assert.equal(leaseRequests, 2);
    assert.equal(
      posted.every((row) => row.url === "http://127.0.0.1:8765/event"),
      true,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an empty Cursor window neither posts events nor manufactures a workspace lease", async () => {
  let requests = 0;
  const reporter = new GrokBuildWorkspaceReporter({
    contentIdentity: VALID_CONTENT_IDENTITY,
    windowId: "cursor-empty-window",
    platform: "darwin",
    env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: async () => {
      requests += 1;
      throw new Error("an empty window must not reach the daemon");
    },
  });

  const snapshot = await reporter.sync([]);
  assert.deepEqual(snapshot.events, []);
  assert.deepEqual(snapshot.results, []);
  assert.equal(snapshot.leaseReported, false);
  assert.equal(requests, 0);
  assert.deepEqual(reporter.previousEvents, []);
});

test("closing the last Cursor project retires its task without renewing the lease", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-cursor-close-"));
  try {
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    const posted = [];
    let leaseRequests = 0;
    const reporter = new GrokBuildWorkspaceReporter({
      contentIdentity: VALID_CONTENT_IDENTITY,
      windowId: "cursor-closing-window",
      platform: "darwin",
      env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
      fetchImpl: async (_url, request) => {
        if (request.method === "GET") {
          leaseRequests += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              watcher_leases: [VALID_WATCHER_LEASE],
            }),
          };
        }
        posted.push(JSON.parse(request.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true }),
        };
      },
    });

    const active = await reporter.sync([project]);
    assert.equal(active.leaseReported, true);
    assert.equal(leaseRequests, 1);

    const closed = await reporter.sync([]);
    assert.deepEqual(closed.events.map((event) => event.status), ["inactive"]);
    assert.equal(closed.leaseReported, false);
    assert.equal(leaseRequests, 1);
    assert.deepEqual(posted.map((event) => event.status), ["idle", "inactive"]);
    assert.deepEqual(reporter.previousEvents, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Cursor workspace reporter retires accepted events even when its lease response fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-cursor-lease-"));
  try {
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    const posted = [];
    const reporter = new GrokBuildWorkspaceReporter({
      contentIdentity: VALID_CONTENT_IDENTITY,
      windowId: "cursor-window-lease-failure",
      platform: "darwin",
      env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
      fetchImpl: async (_url, request) => {
        if (request.method === "GET") {
          return {
            ok: false,
            status: 503,
            json: async () => ({ ok: false }),
          };
        }
        posted.push(JSON.parse(request.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true }),
        };
      },
    });

    const firstSync = await reporter.sync([project]);
    assert.equal(firstSync.results.every((result) => result.ok), true);
    assert.equal(firstSync.leaseReported, false);
    assert.equal(reporter.previousEvents.length, 1);

    const shutdown = await reporter.shutdown();
    assert.deepEqual(shutdown.events.map((event) => event.status), ["inactive"]);
    assert.deepEqual(posted.map((event) => event.status), ["idle", "inactive"]);
    assert.equal(reporter.previousEvents.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Cursor extension observes only live workspace folder URIs and performs no file writes", () => {
  const extensionSource = fs.readFileSync(
    new URL("../../../adapters/grok-build/workspace-extension/extension.cjs", import.meta.url),
    "utf8",
  );
  assert.match(extensionSource, /workspace\.workspaceFolders/u);
  assert.match(extensionSource, /onDidChangeWorkspaceFolders/u);
  assert.match(extensionSource, /codingLightsContentSha256/u);
  assert.doesNotMatch(
    extensionSource,
    /workspaceStorage|globalStorage|history|readFile|writeFile|appendFile|createWriteStream/u,
  );
});

test("Cursor extension coalesces repeated heartbeats to the latest workspace snapshot", async () => {
  const calls = [];
  let releaseFirst;
  const firstBlocked = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const scheduler = createLatestOnlyScheduler((snapshot) => {
    calls.push(snapshot);
    if (calls.length === 1) return firstBlocked;
    return undefined;
  });

  const first = scheduler.request(["first"]);
  for (let index = 0; index < 100; index += 1) {
    scheduler.request([`latest-${index}`]);
  }
  releaseFirst();
  await first;
  await scheduler.close();

  assert.deepEqual(calls, [["first"], ["latest-99"]]);
});

test("Cursor extension does not strand a snapshot during pump completion", async () => {
  const calls = [];
  let releaseFirst;
  const firstBlocked = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const scheduler = createLatestOnlyScheduler((snapshot) => {
    calls.push(snapshot);
    if (calls.length === 1) return firstBlocked;
    return undefined;
  });

  const first = scheduler.request(["first"]);
  // Let pump register its await continuation before the competing request.
  await Promise.resolve();
  const second = firstBlocked.then(() => scheduler.request(["second"]));
  releaseFirst();

  await first;
  await second;
  await scheduler.close();

  assert.deepEqual(calls, [["first"], ["second"]]);
});

test("Cursor workspace event reporting uses bounded local concurrency", async () => {
  let active = 0;
  let maxActive = 0;
  const events = Array.from({ length: 12 }, (_, index) => ({
    project_id: `cursor-concurrency-${index}`,
    project_name: `Cursor Concurrency ${index}`,
    task_id: `grok-build-workspace-${String(index).padStart(32, "0")}`,
    agent: "grok-build",
    status: "idle",
    source: "grok_build_workspace_watcher",
    platform: "macos",
  }));
  const results = await reportGrokBuildWorkspaceEvents(events, {
    platform: "darwin",
    env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: async (_url, request) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, task: JSON.parse(request.body).task_id }),
      };
    },
  });

  assert.equal(maxActive, GROK_BUILD_WORKSPACE_REPORT_CONCURRENCY);
  assert.deepEqual(results.map((result) => result.event.task_id), events.map(
    (event) => event.task_id,
  ));
});

test("Cursor workspace reporting waits for every old request after one transport failure", async () => {
  let releaseDelayed;
  const delayed = new Promise((resolve) => {
    releaseDelayed = resolve;
  });
  let completed = false;
  const events = Array.from({ length: 4 }, (_, index) => ({
    project_id: `cursor-failure-order-${index}`,
    project_name: `Cursor Failure Order ${index}`,
    task_id: `grok-build-workspace-${String(index + 20).padStart(32, "0")}`,
    agent: "grok-build",
    status: "idle",
    source: "grok_build_workspace_watcher",
    platform: "macos",
  }));
  const reporting = reportGrokBuildWorkspaceEvents(events, {
    platform: "darwin",
    env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: async (_url, request) => {
      const taskId = JSON.parse(request.body).task_id;
      if (taskId === events[0].task_id) throw new Error("transport unavailable");
      await delayed;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  }).then((results) => {
    completed = true;
    return results;
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(completed, false);
  releaseDelayed();
  const results = await reporting;
  assert.equal(results[0].ok, false);
  assert.equal(results.slice(1).every((result) => result.ok), true);
});
