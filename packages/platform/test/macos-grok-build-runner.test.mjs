import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test from "node:test";
import {
  MacosGrokBuildWatcherRunner,
  createGrokBuildConversationPublisher,
  buildMacosGrokBuildEvents,
  buildMacosGrokBuildPollResult,
  buildMacosGrokBuildSnapshot,
  classifyMacosGrokBuildProcess,
  collectMacosProcessRows,
  createDaemonAccessTokenCache,
  grokBuildFailureBackoffMs,
  grokBuildPollIntervalMs,
  daemonAccessTokenPath,
  directLoopbackFetch,
  emptyCwdRefreshMs,
  extractMacosProjectPath,
  macosGrokBuildProcessTaskId,
  reportMacosGrokBuildEvents,
  resolveDaemonAccessToken,
} from "../src/macos/grok-build-runner.mjs";
import { projectIdFromPath } from "../src/shared/project-identity.mjs";
import { verifyDirectLoopbackTransport, verifyWatcherTransport } from "./loopback-transport-helper.mjs";
import { createMacosProcessSnapshotBroker } from "../src/macos/process-snapshot-broker.mjs";
import { GrokBuildWorkspaceReporter } from "../../../adapters/grok-build/workspace-extension/workspace-reporter.mjs";

function fixtureRunner({ collectProcesses, nowIso, ...options }) {
  return new MacosGrokBuildWatcherRunner({
    ...options,
    collectProcesses: collectProcesses && (async (...args) => ({
      collectedAtMs: nowIso ? Date.parse(nowIso()) : Date.now(),
      rows: await collectProcesses(...args),
    })),
  });
}

const VALID_TOKEN = "M".repeat(43);
const VENDOR_WORKER = "/Users/fixture/Library/Application Support/Cursor/User/globalStorage/anysphere.cursor-agent-worker/agent-cli/.local/bin/cursor-agent";

test("a detached vendor worker is raw liveness, not an idle project or tool presence", () => {
  const worker = { pid: 2880, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: VENDOR_WORKER, terminalTty: "??", cwd: "/tmp/worker-project" };
  for (const terminalTty of ["??", "", undefined, "ttys1/private", "ttys9999999"]) {
    const snapshot = buildMacosGrokBuildSnapshot({ processes: [{ ...worker, terminalTty }] });
    assert.equal(snapshot.classifiedProcesses.length, 1);
    assert.deepEqual(buildMacosGrokBuildEvents(snapshot), []);
  }
  const terminal = buildMacosGrokBuildEvents({ processes: [{ ...worker, terminalTty: "ttys001" }] });
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].client_surface, "terminal");
  const previousRunningEvents = [{ ...terminal[0], client_surface: "terminal" }];
  const result = buildMacosGrokBuildPollResult({ processes: [worker], previousRunningEvents });
  assert.equal(result.runningEvents.length, 0);
  assert.equal(result.inactiveEvents.length, 1);
  assert.equal(result.inactiveEvents[0].task_id, terminal[0].task_id);
});

test("brokered TTY distinguishes detached workers without probing their cwd", async () => {
  const calls = [];
  const rows = await collectMacosProcessRows({
    snapshot: { collectedAtMs: 0, rows: [
      { pid: 2880, terminalTty: "??", startIdentity: "Thu Jul 30 09:00:00 2026", commandName: VENDOR_WORKER },
      { pid: 2881, terminalTty: "ttys001", startIdentity: "Thu Jul 30 09:00:01 2026", commandName: VENDOR_WORKER },
    ] },
    execFileImpl: (_command, args, _options, callback) => {
      calls.push(args);
      callback(null, "p2881\nn/tmp/worker-project\n", "");
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].terminalTty, "??");
  assert.equal(Object.hasOwn(rows[0], "cwd"), false);
  assert.equal(rows[1].terminalTty, "ttys001");
  assert.equal(buildMacosGrokBuildEvents({ processes: rows }).length, 1);
});

test("detached worker retires old process projection but preserves independent running Hook", async () => {
  const posted = [];
  const process = { pid: 2880, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: VENDOR_WORKER, terminalTty: "??", cwd: "/tmp/worker-project" };
  const processTaskId = macosGrokBuildProcessTaskId(process.pid, process.startIdentity);
  const projectId = projectIdFromPath(process.cwd, { platform: "darwin", nativePlatform: "fixture" });
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => [process],
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") return {
        ok: true, status: 200, json: async () => ({ ok: true, data: [{
          project_id: projectId, project_name: "worker-project", repo_path: process.cwd,
          tasks: [
            { task_id: processTaskId, project_id: projectId, agent: "grok-build", platform: "macos", source: "grok_build_macos_watcher", generation: TASK_GENERATION, current_status: "idle", cwd: process.cwd },
            { task_id: "grok-build-hook-live", project_id: projectId, agent: "grok-build", platform: "macos", source: "grok_build_hook_activity", generation: TASK_GENERATION, current_status: "running", cwd: process.cwd },
          ],
        }] }),
      };
      posted.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const result = await runner.poll();
  assert.equal(result.snapshot.classifiedProcesses.length, 1);
  assert.equal(result.runningEvents.length, 0);
  assert.equal(result.toolPresent, false);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].task_id, processTaskId);
  assert.equal(posted[0].status, "inactive");
  assert.equal(posted[0].expected_generation, TASK_GENERATION);
});

test("detached worker alone retires failed, confirmed, idle, waiting_confirm hooks and acknowledgements after Grok Build exits", async () => {
  const posted = [];
  const process = { pid: 2880, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: VENDOR_WORKER, terminalTty: "??", cwd: "/tmp/worker-project" };
  const projectId = projectIdFromPath(process.cwd, { platform: "darwin", nativePlatform: "fixture" });
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => [process],
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") return {
        ok: true, status: 200, json: async () => ({
          ok: true,
          data: [{
            project_id: projectId, project_name: "worker-project", repo_path: process.cwd,
            tasks: [
              { task_id: "grok-build-hook-running", project_id: projectId, agent: "grok-build", platform: "macos", source: "grok_build_hook_activity", generation: TASK_GENERATION, current_status: "running", cwd: process.cwd },
              { task_id: "grok-build-hook-failed", project_id: projectId, agent: "grok-build", platform: "macos", source: "grok_build_hook_stop", generation: TASK_GENERATION, current_status: "failed", cwd: process.cwd },
              { task_id: "grok-build-hook-confirmed", project_id: projectId, agent: "grok-build", platform: "macos", source: "ui_user_ack", generation: TASK_GENERATION, current_status: "confirmed", cwd: process.cwd },
              { task_id: "grok-build-hook-waiting", project_id: projectId, agent: "grok-build", platform: "macos", source: "grok_build_hook_stop", generation: TASK_GENERATION, current_status: "waiting_confirm", cwd: process.cwd },
            ],
          }],
          acknowledged_completions: [
            { project_id: projectId, task_id: "grok-build-hook-confirmed", agent: "grok-build", source: "ui_user_ack", platform: "macos", generation: TASK_GENERATION, updated_at: "2025-01-01T00:00:00Z" },
          ],
        }),
      };
      posted.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const result = await runner.poll();
  assert.equal(result.toolPresent, false);
  const retiredIds = posted.filter((ev) => ev.status === "inactive").map((ev) => ev.task_id).sort();
  assert.deepEqual(retiredIds, [
    "grok-build-hook-confirmed",
    "grok-build-hook-confirmed",
    "grok-build-hook-failed",
    "grok-build-hook-waiting",
  ]);
});

test("cursor conversation publisher upgrades failed Grok Build hook to rate_limit_blocked on molten resource_exhausted", async () => {
  const posted = [];
  const conversationId = "00000006-0000-4000-8000-000000000006";
  const nowMs = Date.parse("2026-12-01T07:04:25.000Z");
  const publisher = createGrokBuildConversationPublisher({
    readConfig: () => ({ grokBuildConversationMetadataAccessEnabled: true }),
    readPresentations: () => new Map(),
    readViewStates: () => ({ states: new Map(), selectedAgentId: null }),
    observeMoltenQuota: {
      observe: ({ enabled }) => enabled
        ? new Map([[conversationId, { outcome: "resource_exhausted", timestampMs: nowMs - 1000 }]])
        : new Map(),
      reset() {},
    },
    sourceIdentity: () => "stable",
    now: () => 10_000,
    postEvent: async (event) => {
      posted.push(event);
      return true;
    },
  });
  await publisher({
    present: true,
    tasks: [{
      project_id: "proj-grok",
      task_id: `grok-build-hook-${conversationId}`,
      agent: "grok-build",
      platform: "macos",
      source: "grok_build_hook_stop",
      current_status: "failed",
      generation: TASK_GENERATION,
      updated_at: new Date(nowMs - 500).toISOString(),
    }],
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].status, "rate_limit_blocked");
  assert.equal(posted[0].source, "grok_build_macos_watcher");
  assert.equal(posted[0].expected_generation, TASK_GENERATION);
});

test("Cursor process surface distinguishes terminal CLI from desktop and prefers desktop evidence", () => {
  const cli = { pid: 3101, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: "cursor-agent", terminalTty: "ttys001", cwd: "/tmp/surface-fixture" };
  const desktop = { ...cli, pid: 3102, commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor" };
  const background = buildMacosGrokBuildEvents({ processes: [cli] });
  assert.equal(background[0].client_surface, "terminal");
  assert.equal(background[0].status, "idle");
  assert.equal(buildMacosGrokBuildEvents({ processes: [{ ...cli, terminalTty: undefined }] })[0].client_surface, "unknown");
  for (const processes of [[cli, desktop], [desktop, cli]]) {
    const events = buildMacosGrokBuildEvents({ processes });
    assert.equal(events.length, 1);
    assert.equal(events[0].client_surface, "desktop");
    assert.equal(events[0].task_id, macosGrokBuildProcessTaskId(desktop.pid, desktop.startIdentity));
  }
});

function wakeHarness(results = []) {
  let clock = 0;
  const sleeps = [];
  const polls = [];
  const runner = fixtureRunner({
    collectProcesses: async () => [],
    nowMs: () => clock,
    sleepImpl(delay, signal) {
      return new Promise((resolve, reject) => {
        const entry = { delay, resolve: () => { clock += delay; resolve(); } };
        sleeps.push(entry);
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });
  runner.poll = async () => {
    polls.push(clock);
    return results.shift() ?? { deliveryFailed: false, nextIntervalMs: 60_000 };
  };
  return { runner, sleeps, polls, now: () => clock, flush: () => new Promise((resolve) => setImmediate(resolve)) };
}

test("wake follow-up sees newly registered Cursor despite the broker's cached absent snapshot", async () => {
  const h = wakeHarness();
  let present = false;
  let psCalls = 0;
  const snapshots = [];
  const broker = createMacosProcessSnapshotBroker({
    nowMs: h.now,
    env: { CODING_LIGHT_PS_BIN: "/bin/ps" },
    execFileImpl: (_command, _args, _options, callback) => {
      psCalls += 1;
      callback(null, present
        ? "220 1 Thu Jul 30 09:01:00 2026 S ?? /Applications/Cursor.app/Contents/MacOS/Cursor"
        : "1 0 Thu Jul 30 09:01:00 2026 S ?? /sbin/launchd", "");
    },
  });
  h.runner.poll = async () => {
    snapshots.push(await broker.getSnapshot());
    return { deliveryFailed: false, nextIntervalMs: 60_000 };
  };
  const operation = h.runner.start();
  await h.flush();
  present = true;
  h.runner.wake(); // workspaceOpen may arrive only after extension registration.
  await h.flush();
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.equal(psCalls, 1);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0], snapshots[1]);
  assert.doesNotMatch(snapshots[1].rows[0].commandName, /Cursor/u);
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.equal(psCalls, 2);
  assert.match(snapshots.at(-1).rows[0].commandName, /Cursor/u);
  assert.equal(h.sleeps.at(-1).delay, 60_000);
  h.runner.stop();
  await operation;
});

test("wake arriving after final catch-up snapshot remains pending without overlapping polls", async () => {
  const h = wakeHarness();
  let finish;
  let count = 0;
  let active = 0;
  let maximum = 0;
  h.runner.poll = MacosGrokBuildWatcherRunner.prototype.poll.bind(h.runner);
  h.runner.pollOnce = async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    count += 1;
    if (count === 3) await new Promise((resolve) => { finish = resolve; });
    active -= 1;
    return { deliveryFailed: false, nextIntervalMs: 60_000 };
  };
  const operation = h.runner.start();
  await h.flush();
  h.runner.wake();
  await h.flush();
  h.sleeps.at(-1).resolve();
  await h.flush();
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.equal(count, 3);
  for (let index = 0; index < 150; index += 1) h.runner.wake();
  await h.flush();
  assert.equal(count, 3);
  finish();
  await h.flush();
  assert.equal(h.sleeps.at(-1).delay, 1_000);
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.equal(count, 4);
  assert.equal(maximum, 1);
  h.runner.stop();
  await operation;
});

test("workspace wake storm coalesces and catches stale absence once after broker TTL", async () => {
  const h = wakeHarness();
  const operation = h.runner.start();
  await h.flush();
  assert.equal(h.sleeps.at(-1).delay, 60_000);
  for (let index = 0; index < 150; index += 1) h.runner.wake();
  await h.flush();
  assert.equal(h.sleeps.at(-1).delay, 1_000);
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.deepEqual(h.polls, [0, 1_000]);
  assert.equal(h.sleeps.at(-1).delay, 15_000);
  for (let index = 0; index < 150; index += 1) h.runner.wake();
  await h.flush();
  assert.equal(h.sleeps.at(-1).delay, 15_000);
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.deepEqual(h.polls, [0, 1_000, 16_000]);
  assert.equal(h.sleeps.at(-1).delay, 60_000);
  h.runner.stop();
  await operation;
});

test("workspace wake cannot interrupt or reset failure backoff", async () => {
  const h = wakeHarness([{ deliveryFailed: true }, { deliveryFailed: true }, { deliveryFailed: true }]);
  const operation = h.runner.start();
  await h.flush();
  for (let index = 0; index < 150; index += 1) h.runner.wake();
  await h.flush();
  assert.equal(h.sleeps.length, 1);
  assert.equal(h.sleeps.at(-1).delay, 2_000);
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.equal(h.sleeps.at(-1).delay, 15_000);
  h.runner.wake();
  await h.flush();
  assert.equal(h.sleeps.length, 2);
  h.sleeps.at(-1).resolve();
  await h.flush();
  assert.equal(h.sleeps.at(-1).delay, 30_000);
  h.runner.wake();
  await h.flush();
  assert.equal(h.sleeps.length, 3);
  h.runner.stop();
  await operation;
});
const TASK_GENERATION = "a".repeat(32);
const ACK_GENERATION = "c".repeat(32);
const CURSOR_PROJECT_PATH = "/Users/fixture/work/cursor_project";
const CURSOR_START_IDENTITY = "Thu Jul 30 09:00:00 2026";
const CURSOR_TASK_ID = macosGrokBuildProcessTaskId(5100, CURSOR_START_IDENTITY);
const CURSOR_PROJECT_ID = projectIdFromPath(CURSOR_PROJECT_PATH, {
  platform: "darwin",
  nativePlatform: "fixture",
});

function cursorSnapshot(present) {
  const task = {
    project_id: CURSOR_PROJECT_ID, task_id: CURSOR_TASK_ID, cwd: CURSOR_PROJECT_PATH,
    agent: "grok-build", platform: "macos", source: "grok_build_macos_watcher",
    generation: TASK_GENERATION, current_status: "idle",
  };
  const data = present ? [{ project_id: CURSOR_PROJECT_ID, project_name: "cursor_project", tasks: [task] }] : [];
  return { ok: true, status: 200, json: async () => ({ ok: true, data }) };
}

const env = {
  HOME: "/Users/fixture",
  CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN,
  CODING_LIGHT_LSOF_BIN: "/usr/sbin/lsof",
  CODING_LIGHT_SCUTIL_BIN: "/usr/sbin/scutil",
};

verifyWatcherTransport("macOS", "darwin", reportMacosGrokBuildEvents);

test("shared macOS transport rejects malformed UTF-8 before reading daemon state", async (t) => {
  const server = http.createServer((_request, response) => {
    response.end(Buffer.concat([Buffer.from('{"data":"'), Buffer.from([255]), Buffer.from('"}')]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await directLoopbackFetch(`http://127.0.0.1:${server.address().port}/projects`);
  await assert.rejects(response.json(), { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
});

test("macOS runner loopback transport ignores proxy env and refuses redirects", async () => {
  await verifyDirectLoopbackTransport(directLoopbackFetch);
});

test("resolves macOS runner daemon access tokens and fails closed without one", async () => {
  assert.equal(resolveDaemonAccessToken({ env }), VALID_TOKEN);
  assert.equal(
    daemonAccessTokenPath({ env: {}, platform: "darwin", homeDir: "/Users/fixture" }),
    "/Users/fixture/Library/Application Support/CodingLightsSource/daemon-access-token",
  );

  let fetchCalled = false;
  await assert.rejects(
    reportMacosGrokBuildEvents([{}], {
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "/missing/token" },
      fetchImpl: async () => {
        fetchCalled = true;
        return { ok: true };
      },
    }),
    /access token is unavailable/,
  );
  assert.equal(fetchCalled, false);
});

test("macOS reconciliation preserves its watcher lease across a 401 retry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-macos-lease-rotation-"));
  const tokenPath = path.join(root, "daemon-access-token");
  const rotatedToken = "Q".repeat(43);
  fs.writeFileSync(tokenPath, `${VALID_TOKEN}\n`, { mode: 0o600 });
  const requests = [];
  const runner = fixtureRunner({
    env: { ...env, CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath, CODING_LIGHT_ACCESS_TOKEN: undefined },
    platform: "darwin",
    tokenCache: createDaemonAccessTokenCache(),
    collectProcesses: async () => [],
    fetchImpl: async (_url, init) => {
      requests.push({
        authorization: init.headers.Authorization,
        watcherLease: init.headers["X-Coding-Lights-Watcher-Lease"],
      });
      if (requests.length === 1) {
        const replacement = path.join(root, "daemon-access-token.next");
        fs.writeFileSync(replacement, `${rotatedToken}\n`, { mode: 0o600 });
        fs.renameSync(replacement, tokenPath);
        return { ok: false, status: 401, json: async () => ({ ok: false }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: [] }),
      };
    },
  });

  const result = await runner.poll();

  assert.equal(result.deliveryFailed, false);
  assert.deepEqual(requests, [
    {
      authorization: `Bearer ${VALID_TOKEN}`,
      watcherLease: "grok-build-macos",
    },
    {
      authorization: `Bearer ${rotatedToken}`,
      watcherLease: "grok-build-macos",
    },
  ]);
});

test("source macOS runner defaults only to the isolated source daemon and token", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-macos-source-default-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tokenPath = path.join(root, "Library", "Application Support", "CodingLightsSource", "daemon-access-token");
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, `${VALID_TOKEN}\n`, { mode: 0o600 });
  const tokenReads = [];
  const requests = [];
  const results = await reportMacosGrokBuildEvents([{ task_id: "source-default" }], {
    env: { HOME: root },
    platform: "darwin",
    homeDir: root,
    onTokenRead: (bytesRead) => {
      tokenReads.push(bytesRead);
    },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  assert.equal(daemonAccessTokenPath({ env: { HOME: root }, platform: "darwin", homeDir: root }), tokenPath);
  assert.deepEqual(tokenReads, [44]);
  assert.equal(requests[0].url, "http://127.0.0.1:18765/event");
  assert.equal(results[0].ok, true);
});


test("requires an explicit daemon success payload before accepting Cursor event delivery", async () => {
  const responses = [
    { json: async () => null },
    { json: async () => ({}) },
    { json: async () => { throw new Error("invalid json"); } },
    { json: async () => ({ ok: false }) },
    { json: async () => ({ ok: true }) },
  ];
  const results = await reportMacosGrokBuildEvents(
    responses.map((_, index) => ({ task_id: `cursor-${index}` })),
    {
      env,
      fetchImpl: async () => ({ ok: true, status: 200, ...responses.shift() }),
    },
  );

  assert.deepEqual(results.map((result) => result.ok), [false, false, false, false, true]);
});

test("classifies Cursor agent and desktop process candidates on macOS", () => {
  assert.deepEqual(
    classifyMacosGrokBuildProcess({
      commandName: "/usr/local/bin/cursor-agent",
      commandLine: "/usr/local/bin/cursor-agent --print",
    }),
    { agent: "grok-build", family: "grok-build-agent", confidence: "candidate" },
  );

  assert.deepEqual(
    classifyMacosGrokBuildProcess({
      commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor",
      commandLine: "/Applications/Cursor.app/Contents/MacOS/Cursor",
    }),
    { agent: "grok-build", family: "grok-build-desktop-or-cli", confidence: "candidate" },
  );

  assert.deepEqual(
    classifyMacosGrokBuildProcess({
      commandName: "Cursor Helper (Plugin): extension-host sample_workspace [1-2]",
    }),
    {
      agent: "grok-build",
      family: "grok-build-extension-host",
      confidence: "candidate",
    },
  );
  assert.deepEqual(
    classifyMacosGrokBuildProcess({
      commandName: "Cursor Helper (Plugin): extension-host (retrieval) sample_workspace [1-2]",
    }),
    {
      agent: "grok-build",
      family: "grok-build-extension-host",
      confidence: "candidate",
    },
  );
  assert.deepEqual(
    classifyMacosGrokBuildProcess({
      commandName: "Cursor Helper (Plugin): extension-host (user) sample_workspace [1-2]",
    }),
    {
      agent: "grok-build",
      family: "grok-build-extension-host",
      confidence: "candidate",
    },
  );
  assert.deepEqual(
    classifyMacosGrokBuildProcess({
      commandName: "Cursor Helper (Plugin): extension-host Agents Window [1-1]",
    }),
    {
      agent: "grok-build",
      family: "grok-build-extension-host",
      confidence: "candidate",
    },
  );
  assert.equal(
    classifyMacosGrokBuildProcess({
      commandName: "Cursor Helper (Plugin): extension-host sample_workspace",
    }),
    null,
  );

  assert.equal(classifyMacosGrokBuildProcess({ commandName: "node", commandLine: "node cursor-runner.mjs" }), null);
  assert.deepEqual(
    classifyMacosGrokBuildProcess({
      commandName: "/usr/local/bin/cursor-agent",
      commandLine: "/usr/local/bin/cursor-agent --cwd /Users/fixture/work/example-app --print",
    }),
    { agent: "grok-build", family: "grok-build-agent", confidence: "candidate" },
  );
});

test("extracts Cursor project paths only from structured cwd fields", () => {
  assert.equal(
    extractMacosProjectPath(
      {
        commandName: "/usr/local/bin/cursor-agent",
        commandLine: "/usr/local/bin/cursor-agent --print",
        cwd: "/Users/fixture/work/demo",
      },
      env,
    ),
    "/Users/fixture/work/demo",
  );

  assert.equal(
    extractMacosProjectPath(
      {
        commandName: "/usr/local/bin/cursor-agent",
        commandLine: "/usr/local/bin/cursor-agent --cwd \"/Users/fixture/work/space project\" --print",
        cwd: "/Users/fixture",
      },
      env,
    ),
    null,
  );

  assert.equal(
    extractMacosProjectPath(
      {
        commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor",
        commandLine: "/Applications/Cursor.app/Contents/MacOS/Cursor",
        cwd: "/Users/fixture/Library/Application Support/Cursor",
      },
      env,
    ),
    null,
  );
});

test("maps Cursor macOS processes to minimal daemon event payloads", () => {
  const snapshot = buildMacosGrokBuildSnapshot({
    processes: [
      {
        pid: 5100,
        startIdentity: CURSOR_START_IDENTITY,
        commandName: "/usr/local/bin/cursor-agent",
        commandLine: "/usr/local/bin/cursor-agent --print",
        cwd: "/Users/fixture/work/cursor_project",
      },
      {
        pid: 5200,
        startIdentity: CURSOR_START_IDENTITY,
        commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor",
        commandLine: "/Applications/Cursor.app/Contents/MacOS/Cursor",
        cwd: "/Users/fixture/Library/Application Support/Cursor",
      },
    ],
    env,
    nowIso: "2026-07-07T00:00:00.000Z",
  });

  const events = buildMacosGrokBuildEvents(snapshot);

  assert.equal(snapshot.classifiedProcesses.length, 2);
  assert.equal(events.length, 2);
  const projectEvents = events.filter((event) => event.cwd);
  assert.deepEqual(
    projectEvents.map((event) => [event.agent, event.project_id, event.task_id, event.cwd]),
    [["grok-build", CURSOR_PROJECT_ID, CURSOR_TASK_ID, CURSOR_PROJECT_PATH]],
  );
  assert.equal(projectEvents[0].source, "grok_build_macos_watcher");
  assert.equal(projectEvents[0].platform, "macos");
  assert.equal(projectEvents[0].status, "idle");
  assert.equal(projectEvents[0].message, "Grok Build macOS 已打开");
  assert.equal(Object.hasOwn(projectEvents[0], "raw"), false);
  const presence = events.find((event) => event.project_id === "grok-build-application-presence");
  assert.equal(presence?.project_name, "Grok Build");
  assert.equal(presence?.status, "idle");
  assert.equal(presence?.cwd, "");
  assert.equal(Object.hasOwn(presence, "raw"), false);
});

test("keeps Cursor application presence when every project window is closed", () => {
  const events = buildMacosGrokBuildEvents(buildMacosGrokBuildSnapshot({
    processes: [{
      pid: 5200,
      startIdentity: CURSOR_START_IDENTITY,
      commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor",
      cwd: "/Users/fixture/Library/Application Support/Cursor",
    }],
    env,
    nowIso: "2026-07-07T00:00:00.000Z",
  }));

  assert.equal(events.length, 1);
  assert.equal(events[0].project_id, "grok-build-application-presence");
  assert.equal(
    events[0].task_id,
    macosGrokBuildProcessTaskId(5200, CURSOR_START_IDENTITY),
  );
  assert.equal(events[0].cwd, "");
});

test("builds inactive events when a Cursor macOS process disappears", () => {
  const first = buildMacosGrokBuildPollResult({
    processes: [
      {
        pid: 5100,
        startIdentity: CURSOR_START_IDENTITY,
        commandName: "/usr/local/bin/cursor-agent",
        commandLine: "/usr/local/bin/cursor-agent --print",
        cwd: "/Users/fixture/work/cursor_project",
      },
    ],
    env,
    nowIso: "2026-07-07T00:00:00.000Z",
  });
  const second = buildMacosGrokBuildPollResult({
    processes: [],
    previousRunningEvents: first.runningEvents,
    env,
    nowIso: "2026-07-07T00:00:05.000Z",
  });

  assert.equal(first.runningEvents.length, 1);
  assert.equal(second.runningEvents.length, 0);
  assert.equal(second.inactiveEvents.length, 1);
  assert.equal(second.inactiveEvents[0].status, "inactive");
  assert.equal(second.inactiveEvents[0].agent, "grok-build");
  assert.equal(Object.hasOwn(second.inactiveEvents[0], "raw"), false);
});

test("macOS Cursor process identity distinguishes PID reuse and refuses identity-free tasks", () => {
  const first = buildMacosGrokBuildPollResult({
    processes: [{
      pid: 5100,
      startIdentity: CURSOR_START_IDENTITY,
      commandName: "cursor-agent",
      cwd: CURSOR_PROJECT_PATH,
    }],
    env,
    nowIso: "2026-07-07T00:00:00.000Z",
  });
  const replacementIdentity = "Thu Jul 30 09:30:00 2026";
  const reused = buildMacosGrokBuildPollResult({
    processes: [{
      pid: 5100,
      startIdentity: replacementIdentity,
      commandName: "cursor-agent",
      cwd: CURSOR_PROJECT_PATH,
    }],
    previousRunningEvents: first.runningEvents,
    env,
    nowIso: "2026-07-07T00:01:00.000Z",
  });

  assert.equal(first.runningEvents[0].task_id, CURSOR_TASK_ID);
  assert.equal(
    reused.runningEvents[0].task_id,
    macosGrokBuildProcessTaskId(5100, replacementIdentity),
  );
  assert.notEqual(reused.runningEvents[0].task_id, first.runningEvents[0].task_id);
  assert.equal(reused.inactiveEvents[0].task_id, first.runningEvents[0].task_id);
  assert.equal(reused.inactiveEvents[0].status, "inactive");

  const ambiguous = buildMacosGrokBuildPollResult({
    processes: [{
      pid: 5100,
      commandName: "cursor-agent",
      cwd: CURSOR_PROJECT_PATH,
    }],
    env,
  });
  assert.equal(ambiguous.snapshot.classifiedProcesses.length, 1);
  assert.deepEqual(ambiguous.runningEvents, []);
});

test("parses brokered macOS rows and reads Cursor cwd through injectable lsof", async () => {
  const calls = [];
  const rows = await collectMacosProcessRows({
    allowNonDarwin: true,
    env: {
      ...env,
      HOME: "/private/tmp/coding-lights-missing-cursor-home",
    },
    snapshot: { collectedAtMs: 0, rows: [{ pid: 5100, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: "/usr/local/bin/cursor-agent" }] },
    execFileImpl: (command, args, options, callback) => {
      calls.push({ command, args, options });
      callback(null, "p5100\nn/Users/fixture/work/cursor_project\n", "");
    },
  });

  assert.equal(calls[0].command, "/usr/sbin/lsof");
  assert.equal(calls[0].options.maxBuffer, 64 * 1024);
  assert.deepEqual(rows, [
    {
      pid: 5100,
      commandName: "/usr/local/bin/cursor-agent",
      startIdentity: "Thu Jul 30 09:00:00 2026",
      cwd: "/Users/fixture/work/cursor_project",
    },
  ]);
});

test("verifies the physical Cursor glass extension host before using its open workspace marker", async () => {
  const calls = [];
  const snapshot = { collectedAtMs: 0, rows: [{ pid: 6100, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: "Cursor Helper (Plugin): extension-host sample_workspace [1-2]" }] };
  const rows = await collectMacosProcessRows({
    allowNonDarwin: true,
    env,
    snapshot,
    execFileImpl: (command, args, options, callback) => {
      calls.push({ command, args, options });
      callback(
        null,
        [
          "p6100",
          "fcwd",
          "n/",
          "ftxt",
          "n/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
          "f19",
          "n/Users/fixture/work/sample_workspace/.git/cursor/crepe/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/index.bin",
          "f20",
          "n/Users/fixture/work/sample_workspace/.git/cursor/crepe/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/postings.bin",
          "",
        ].join("\n"),
        "",
      );
    },
  });

  assert.deepEqual(calls.map((call) => call.args), [
    ["-a", "-p", "6100", "-Fn"],
  ]);
  assert.deepEqual(rows, [{
    pid: 6100,
    commandName: "Cursor Helper (Plugin): extension-host sample_workspace [1-2]",
    startIdentity: CURSOR_START_IDENTITY,
    cwd: "/Users/fixture/work/sample_workspace",
  }]);

  await assert.rejects(
    collectMacosProcessRows({
      allowNonDarwin: true,
      env,
      snapshot,
      execFileImpl: (_command, _args, _options, callback) => {
        callback(
          null,
          [
            "p6100",
            "fcwd",
            "n/",
            "ftxt",
            "n/private/tmp/Cursor Helper (Plugin)",
            "f19",
            "n/Users/fixture/work/sample_workspace/.git/cursor/crepe/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/index.bin",
            "",
          ].join("\n"),
          "",
        );
      },
    }),
    /extension-host identity failed closed/u,
  );

  await assert.rejects(
    collectMacosProcessRows({
      allowNonDarwin: true,
      env,
      snapshot,
      execFileImpl: (_command, _args, _options, callback) => {
        callback(
          null,
          [
            "p6100",
            "fcwd",
            "n/",
            "ftxt",
            "n/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
            "f19",
            "n/Users/fixture/work/sample_workspace/.git/cursor/crepe/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/index.bin",
            "f20",
            "n/Users/fixture/work/other/.git/cursor/crepe/0123456789abcdef0123456789abcdef01234567/index.bin",
            "",
          ].join("\n"),
          "",
        );
      },
    }),
    /extension-host workspace identity is ambiguous/u,
  );
});

test("ignores a verified Cursor Agents Window extension host without a workspace marker", async () => {
  const rows = await collectMacosProcessRows({
    allowNonDarwin: true,
    env,
    snapshot: { collectedAtMs: 0, rows: [{ pid: 6101, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: "Cursor Helper (Plugin): extension-host Agents Window [1-1]" }] },
    execFileImpl: (_command, _args, _options, callback) => {
      callback(
        null,
        [
          "p6101",
          "fcwd",
          "n/",
          "ftxt",
          "n/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
          "",
        ].join("\n"),
        "",
      );
    },
  });

  assert.deepEqual(rows, []);
});

test("rechecks a new Cursor extension host quickly, then backs off an empty workspace marker", async () => {
  const cache = new Map();
  let nowMs = Date.parse("2026-07-30T09:00:00.000Z");
  let startIdentity = "Thu Jul 30 09:00:00 2026";
  let lsofCalls = 0;
  let workspaceMarker = "";
  const collect = () => collectMacosProcessRows({
    allowNonDarwin: true,
    env,
    cwdCache: cache,
    nowMs,
    cwdRefreshMs: 300_000,
    snapshot: { collectedAtMs: 0, rows: [{ pid: 6101, startIdentity, commandName: "Cursor Helper (Plugin): extension-host Agents Window [1-1]" }] },
    execFileImpl: (_command, _args, _options, callback) => {
      lsofCalls += 1;
      callback(
        null,
        [
          "p6101",
          "fcwd",
          "n/",
          "ftxt",
          "n/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
          ...(workspaceMarker ? [
            "f47",
            `n${workspaceMarker}/.git/cursor/crepe/0123456789abcdef0123456789abcdef01234567/index.bin`,
          ] : []),
          "",
        ].join("\n"),
        "",
      );
    },
  });

  assert.deepEqual(await collect(), []);
  nowMs += 14_999;
  assert.deepEqual(await collect(), []);
  assert.equal(lsofCalls, 1);
  assert.equal(cache.get(6101)?.cwd, "");
  assert.equal(cache.get(6101)?.emptyChecks, 1);

  nowMs += 1;
  assert.deepEqual(await collect(), []);
  assert.equal(lsofCalls, 2);
  assert.equal(cache.get(6101)?.emptyChecks, 2);

  nowMs += 29_999;
  assert.deepEqual(await collect(), []);
  assert.equal(lsofCalls, 2);

  workspaceMarker = "/Users/fixture/work/agents-project";
  nowMs += 1;
  assert.deepEqual(await collect(), [{
    pid: 6101,
    commandName: "Cursor Helper (Plugin): extension-host Agents Window [1-1]",
    startIdentity,
    cwd: workspaceMarker,
  }]);
  assert.equal(lsofCalls, 3);
  assert.equal(cache.get(6101)?.emptyChecks, 0);

  nowMs += 15_000;
  assert.equal((await collect())[0]?.cwd, workspaceMarker);
  assert.equal(lsofCalls, 3);

  startIdentity = "Thu Jul 30 09:05:16 2026";
  workspaceMarker = "";
  nowMs += 15_000;
  assert.deepEqual(await collect(), []);
  assert.equal(lsofCalls, 4);
  assert.equal(cache.size, 1);
});

test("bounds empty Cursor workspace-marker backoff at one minute", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 20].map((emptyChecks) => emptyCwdRefreshMs(emptyChecks)),
    [15_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000],
  );
});

test("rechecks a saturated empty marker immediately when the same Cursor host changes role", async () => {
  const nowMs = Date.parse("2026-07-30T10:00:00.000Z");
  const startIdentity = "Thu Jul 30 09:00:00 2026";
  const cache = new Map([[
    6101,
    {
      identity: `6101:${startIdentity}`,
      checkedAtMs: nowMs,
      commandName: "Cursor Helper (Plugin): extension-host Agents Window [1-1]",
      cwd: "",
      emptyChecks: 20,
    },
  ]]);
  let lsofCalls = 0;
  const rows = await collectMacosProcessRows({
    allowNonDarwin: true,
    env,
    cwdCache: cache,
    nowMs: nowMs + 1_000,
    snapshot: { collectedAtMs: 0, rows: [{ pid: 6101, startIdentity, commandName: "Cursor Helper (Plugin): extension-host sample_workspace [1-2]" }] },
    execFileImpl: (_command, _args, _options, callback) => {
      lsofCalls += 1;
      callback(null, [
        "p6101",
        "ftxt",
        "n/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)",
        "f47",
        "n/Users/fixture/work/sample_workspace/.git/cursor/crepe/0123456789abcdef0123456789abcdef01234567/index.bin",
        "",
      ].join("\n"), "");
    },
  });

  assert.equal(lsofCalls, 1);
  assert.equal(rows[0]?.cwd, "/Users/fixture/work/sample_workspace");
  assert.equal(cache.get(6101)?.emptyChecks, 0);
});

test("macOS Cursor collection requires a brokered table without ambient fallback", async () => {
  const calls = [];
  const rows = await collectMacosProcessRows({
    allowNonDarwin: true,
    env: {
      CODING_LIGHT_LSOF_BIN: "/usr/sbin/lsof",
    },
    snapshot: { collectedAtMs: 0, rows: [{ pid: 5100, startIdentity: "Thu Jul 30 09:00:00 2026", commandName: "/usr/local/bin/cursor-agent" }] },
    execFileImpl: (command, args, options, callback) => {
      calls.push({ command, args, options });
      callback(null, "p5100\nn/Users/fixture/work/cursor_project\n", "");
    },
  });

  assert.deepEqual(calls.map((call) => call.command), ["/usr/sbin/lsof"]);
  assert.deepEqual(rows, [{
    pid: 5100,
    commandName: "/usr/local/bin/cursor-agent",
    startIdentity: CURSOR_START_IDENTITY,
    cwd: "/Users/fixture/work/cursor_project",
  }]);
  await assert.rejects(
    collectMacosProcessRows({
      allowNonDarwin: true,
      env,
      snapshot: [],
    }),
    /requires a structured process snapshot/u,
  );
  let ambientCommandCalled = false;
  await assert.rejects(
    collectMacosProcessRows({
      allowNonDarwin: true,
      env,
      execFileImpl: (_command, _args, _options, callback) => {
        ambientCommandCalled = true;
        callback(null, "", "");
      },
    }),
    /requires a structured process snapshot/u,
  );
  assert.equal(ambientCommandCalled, false);
});

test("macOS Cursor cwd cache is keyed by PID and start identity, bounded, and health-refreshed", async () => {
  const cache = new Map();
  let nowMs = Date.parse("2026-07-29T09:00:00.000Z");
  let startIdentity = "Tue Jul 29 09:00:00 2026";
  let lsofCalls = 0;
  const execFileImpl = (_command, _args, _options, callback) => {
    lsofCalls += 1;
    callback(null, `p5100\nn/Users/fixture/work/project-${lsofCalls}\n`, "");
  };
  const collect = () => collectMacosProcessRows({
    allowNonDarwin: true,
    env,
    execFileImpl,
    snapshot: { collectedAtMs: 0, rows: [{ pid: 5100, startIdentity, commandName: "/usr/local/bin/cursor-agent" }] },
    cwdCache: cache,
    nowMs,
    cwdRefreshMs: 300_000,
  });

  assert.equal((await collect())[0].cwd, "/Users/fixture/work/project-1");
  nowMs += 15_000;
  assert.equal((await collect())[0].cwd, "/Users/fixture/work/project-1");
  assert.equal(lsofCalls, 1);

  nowMs += 300_000;
  assert.equal((await collect())[0].cwd, "/Users/fixture/work/project-2");
  assert.equal(lsofCalls, 2);

  startIdentity = "Tue Jul 29 09:05:16 2026";
  nowMs += 15_000;
  assert.equal((await collect())[0].cwd, "/Users/fixture/work/project-3");
  assert.equal(lsofCalls, 3);
  assert.equal(cache.size, 1);
});

test("macOS Cursor cwd collection fails closed and never caches an lsof failure", async () => {
  const cache = new Map();
  await assert.rejects(
    collectMacosProcessRows({
      allowNonDarwin: true,
      env,
      cwdCache: cache,
      snapshot: { collectedAtMs: 0, rows: [{ pid: 5100, startIdentity: "Tue Jul 29 09:00:00 2026", commandName: "/usr/local/bin/cursor-agent" }] },
      execFileImpl: (_command, _args, _options, callback) => {
        callback(new Error("lsof failed"), "", "");
      },
    }),
    /lsof failed/u,
  );
  assert.equal(cache.size, 0);
});

test("bounds macOS Cursor executable rows before snapshot or cwd work", async () => {
  let lsofCalls = 0;
  await assert.rejects(
    collectMacosProcessRows({
      allowNonDarwin: true,
      env,
      snapshot: { collectedAtMs: 0, rows: Array.from({ length: 80 }, (_, index) => ({
        pid: 6100 + index, startIdentity: "Tue Jul 29 09:00:00 2026", commandName: "/usr/local/bin/cursor-agent",
      })) },
      execFileImpl: (_command, _args, _options, callback) => {
        lsofCalls += 1;
        callback(null, `p${6100 + lsofCalls}\nn/tmp/project-${lsofCalls}\n`, "");
      },
    }),
    /exceeded its bounded row limit/u,
  );
  assert.equal(lsofCalls, 0);

  assert.throws(
    () => buildMacosGrokBuildSnapshot({
      processes: Array.from({ length: 80 }, (_, index) => ({
        pid: 7100 + index,
        commandName: "/usr/local/bin/cursor-agent",
        commandLine: `/usr/local/bin/cursor-agent --cwd /tmp/project-${index}`,
        cwd: `/tmp/project-${index}`,
      })),
      env,
    }),
    /exceeded its bounded row limit/u,
  );
});

test("production Cursor runner delegates authorized metadata without direct SQLite queries or history enumeration", () => {
  const coreRunnerSource = fs.readFileSync(new URL("../src/macos/grok-build-runner.mjs", import.meta.url), "utf8");
  const publisherSource = fs.readFileSync(new URL("../src/macos/grok-build-conversation-publisher.mjs", import.meta.url), "utf8");
  const runnerSource = [coreRunnerSource, publisherSource].join("\n");
  assert.doesNotMatch(
    coreRunnerSource,
    /node:sqlite|sqlite-snapshot|withStableReadonlySqliteSnapshot|workspaceMetadata\.entries|composer\.composerHeaders/u,
  );
  assert.doesNotMatch(
    runnerSource,
    /node:sqlite|DatabaseSync|workspaceMetadata\.entries|composer\.composerHeaders/u,
  );
  assert.match(runnerSource, /MACOS_PROCESS_ROW_LIMIT = 64/u);
  assert.match(runnerSource, /MACOS_LSOF_OUTPUT_MAX_BYTES = 64 \* 1024/u);
  assert.doesNotMatch(runnerSource, /maxBuffer: 10 \* 1024 \* 1024/u);
  assert.doesNotMatch(runnerSource, /command=|commandLine|parseCommandArg/u);
  assert.doesNotMatch(
    runnerSource,
    /CODING_LIGHT_PS_BIN|\["-axo"|pathToFileURL|runMacosCursorWatcherCli|parseMacosCursorArgs|dryRun|onDryRun/u,
  );
  assert.match(
    runnerSource,
    /requires an injected brokered process collector/u,
  );
  assert.match(
    runnerSource,
    /process collection requires a structured process snapshot/u,
  );
  assert.doesNotMatch(
    runnerSource,
    /fs\.(?:writeFile|appendFile|truncate|createWriteStream)|localStorage|indexedDB|node:sqlite/iu,
  );
});

test("Cursor poll tiers reserve five seconds for active evidence but failures start at fifteen", () => {
  assert.equal(grokBuildPollIntervalMs({ activeSession: true, toolPresent: true }), 5_000);
  assert.equal(grokBuildPollIntervalMs({ activeSession: false, toolPresent: true }), 15_000);
  assert.equal(grokBuildPollIntervalMs({ activeSession: false, toolPresent: false }), 60_000);
  assert.equal(grokBuildPollIntervalMs({
    activeSession: true,
    toolPresent: true,
    activeIntervalMs: 1,
  }), 5_000);
  assert.equal(grokBuildPollIntervalMs({
    activeSession: false,
    toolPresent: true,
    idleIntervalMs: 1,
  }), 15_000);
  assert.equal(grokBuildPollIntervalMs({
    activeSession: false,
    toolPresent: false,
    absentIntervalMs: 1,
  }), 60_000);
  assert.equal(grokBuildFailureBackoffMs(1), 15_000);
  assert.equal(grokBuildFailureBackoffMs(2), 30_000);
  assert.equal(grokBuildFailureBackoffMs(99), 120_000);
  assert.equal(grokBuildFailureBackoffMs(10_000), 120_000);
  assert.equal(grokBuildFailureBackoffMs(99, { baseMs: 1, maxMs: 1 }), 120_000);
});

test("Cursor runner consumes only current brokered process/cwd state", async () => {
  const baseMs = Date.parse("2026-07-08T00:00:00.000Z");
  let nowMs = baseMs;
  let currentRows = [{
    pid: 5100,
    startIdentity: CURSOR_START_IDENTITY,
    commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor",
    commandLine: "/Applications/Cursor.app/Contents/MacOS/Cursor",
    cwd: "/Users/fixture/work/cursor_project",
  }];
  let collectCount = 0;
  let postCount = 0;
  let daemonHasCurrentTask = false;
  const runner = fixtureRunner({
    env,
    nowIso: () => new Date(nowMs).toISOString(),
    collectProcesses: async () => {
      collectCount += 1;
      return currentRows;
    },
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        return cursorSnapshot(daemonHasCurrentTask);
      }
      postCount += 1;
      daemonHasCurrentTask = JSON.parse(options.body).status !== "inactive";
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const first = await runner.poll();
  nowMs = baseMs + 5_000;
  const duplicate = await runner.poll();
  nowMs = baseMs + 60_000;
  await runner.poll();
  currentRows = [];
  nowMs = baseMs + 65_000;
  const disappeared = await runner.poll();
  nowMs = baseMs + 125_000;
  const absentDuplicate = await runner.poll();
  nowMs = baseMs + 365_000;
  const laterAbsent = await runner.poll();

  assert.equal(first.runningEvents[0].status, "idle");
  assert.equal(first.activeSession, false);
  assert.equal(first.nextIntervalMs, 15_000);
  assert.equal(Object.hasOwn(runner, "lastPollResult"), false);
  assert.equal(duplicate.runningEvents[0].status, "idle");
  assert.equal(duplicate.activeSession, false);
  assert.equal(duplicate.nextIntervalMs, 15_000);
  assert.equal(duplicate.reportResults.length, 0);
  assert.equal(disappeared.inactiveEvents.length, 1);
  assert.equal(
    disappeared.reportResults[0]?.event.expected_generation,
    TASK_GENERATION,
  );
  assert.equal(disappeared.nextIntervalMs, 60_000);
  assert.deepEqual(absentDuplicate.snapshot.classifiedProcesses, []);
  assert.deepEqual(absentDuplicate.reportResults, []);
  assert.equal(laterAbsent.nextIntervalMs, 60_000);
  assert.equal(collectCount, 6);
  assert.equal(postCount, 2);
});

test("Cursor process fallback posts only transitions and repairs missing daemon current state", async () => {
  const baseMs = Date.parse("2026-07-08T00:00:00.000Z");
  let nowMs = baseMs;
  let postCount = 0;
  let daemonHasCurrentTask = false;
  const runner = fixtureRunner({
    env,
    nowIso: () => new Date(nowMs).toISOString(),
    collectProcesses: async () => [{
      pid: 5100,
      startIdentity: CURSOR_START_IDENTITY,
      commandName: "/usr/local/bin/cursor-agent",
      commandLine: "/usr/local/bin/cursor-agent --print",
      cwd: "/Users/fixture/work/cursor_project",
    }],
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        return cursorSnapshot(daemonHasCurrentTask);
      }
      postCount += 1;
      daemonHasCurrentTask = true;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const first = await runner.poll();
  nowMs += 5_000;
  const duplicate = await runner.poll();
  nowMs = baseMs + 300_000;
  const unchangedAfterFiveMinutes = await runner.poll();
  daemonHasCurrentTask = false;
  nowMs += 5_000;
  const repaired = await runner.poll();

  assert.equal(first.runningEvents[0].status, "idle");
  assert.equal(first.activeSession, false);
  assert.equal(first.nextIntervalMs, 15_000);
  assert.equal(duplicate.nextIntervalMs, 15_000);
  assert.equal(first.reportResults.length, 1);
  assert.equal(duplicate.reportResults.length, 0);
  assert.equal(unchangedAfterFiveMinutes.reportResults.length, 0);
  assert.equal(repaired.reportResults.length, 1);
  assert.equal(postCount, 2);
});

test("Cursor watcher restart does not rewrite an already-present daemon current task", async () => {
  let postCount = 0;
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => [{
      pid: 5100,
      startIdentity: CURSOR_START_IDENTITY,
      commandName: "/usr/local/bin/cursor-agent",
      commandLine: "/usr/local/bin/cursor-agent --print",
      cwd: "/Users/fixture/work/cursor_project",
    }],
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [{
              project_id: CURSOR_PROJECT_ID,
              project_name: "cursor_project",
              tasks: [{
                project_id: CURSOR_PROJECT_ID,
                task_id: CURSOR_TASK_ID,
                agent: "grok-build",
                platform: "macos",
                source: "grok_build_macos_watcher",
                generation: TASK_GENERATION,
                current_status: "idle",
                cwd: "/Users/fixture/work/cursor_project",
              }],
            }],
          }),
        };
      }
      postCount += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const firstAfterRestart = await runner.poll();

  assert.equal(firstAfterRestart.runningEvents.length, 1);
  assert.equal(firstAfterRestart.reportResults.length, 0);
  assert.equal(postCount, 0);
});

test("Cursor runner fails closed without a brokered process collector", () => {
  assert.throws(
    () => fixtureRunner({ env }),
    /requires an injected brokered process collector/u,
  );
});

test("Cursor process fallback bounds its in-memory report cache", () => {
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => [],
  });
  for (let index = 0; index < 300; index += 1) {
    runner.rememberReportedEvent({
      project_id: `project-${index}`,
      project_name: `Project ${index}`,
      agent: "grok-build",
      task_id: `task-${index}`,
      status: "idle",
      message: "present",
      cwd: `/tmp/project-${index}`,
      source: "grok_build_macos_watcher",
      platform: "macos",
    }, index);
  }

  assert.equal(runner.reportedEventStates.size, 256);
  assert.equal(runner.reportedEventStates.has("macos:grok-build:project-0:task-0"), false);
  assert.equal(runner.reportedEventStates.has("macos:grok-build:project-299:task-299"), true);
});

test("Cursor start backs off silently for repeated reconciliation failures", async (t) => {
  let consoleErrors = 0;
  let consoleWarnings = 0;
  t.mock.method(console, "error", () => {
    consoleErrors += 1;
  });
  t.mock.method(console, "warn", () => {
    consoleWarnings += 1;
  });
  const sleeps = [];
  const healthReports = [];
  let getAttempt = 0;
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => [{
      pid: 5100,
      startIdentity: CURSOR_START_IDENTITY,
      commandName: "/usr/local/bin/cursor-agent",
      commandLine: "/usr/local/bin/cursor-agent --print",
      cwd: "/Users/fixture/work/cursor_project",
    }],
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        getAttempt += 1;
        if (getAttempt === 1) {
          return { ok: false, status: 503, json: async () => ({ ok: false }) };
        }
        if (getAttempt === 2) throw new Error("daemon unavailable");
        if (getAttempt === 3) {
          return { ok: true, status: 200, json: async () => ({ ok: false, data: [] }) };
        }
        if (getAttempt === 4) {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) };
        }
        if (getAttempt === 5) {
          return { ok: false, status: 503, json: async () => ({ ok: false }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    sleepImpl: async (delay) => {
      sleeps.push(delay);
      if (sleeps.length === 6) runner.stop();
    },
  });

  await runner.start({ reportHealth: (healthy) => healthReports.push(healthy) });

  assert.equal(getAttempt, 6);
  assert.deepEqual(sleeps, [2_000, 15_000, 30_000, 60_000, 120_000, 15_000]);
  assert.deepEqual(healthReports, [false, false, false, false, true]);
  assert.equal(consoleErrors, 0);
  assert.equal(consoleWarnings, 0);
});

test("Cursor retries an inactive event after an HTTP rejection", async () => {
  let processes = [{
    pid: 5100,
    startIdentity: CURSOR_START_IDENTITY,
    commandName: "/usr/local/bin/cursor-agent",
    commandLine: "/usr/local/bin/cursor-agent --print",
    cwd: "/Users/fixture/work/cursor_project",
  }];
  let rejectNextInactive = true;
  let daemonHasCurrentTask = false;
  const postedStatuses = [];
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => processes,
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        return cursorSnapshot(daemonHasCurrentTask);
      }
      const event = JSON.parse(options.body);
      postedStatuses.push(event.status);
      if (event.status === "inactive" && rejectNextInactive) {
        rejectNextInactive = false;
        return { ok: false, status: 503, json: async () => ({ ok: true }) };
      }
      daemonHasCurrentTask = event.status !== "inactive";
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    logger: { error() {}, warn() {} },
  });

  await runner.poll();
  processes = [];
  const rejected = await runner.poll();
  const retried = await runner.poll();

  assert.equal(rejected.deliveryFailed, true);
  assert.equal(retried.deliveryFailed, false);
  assert.deepEqual(postedStatuses, ["idle", "inactive", "inactive"]);
  assert.equal(
    retried.reportResults[0]?.event.expected_generation,
    TASK_GENERATION,
  );
});

test("Cursor runner coalesces concurrent polls instead of overlapping collection", async () => {
  let releaseCollection;
  let collectCount = 0;
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => {
      collectCount += 1;
      await new Promise((resolve) => { releaseCollection = resolve; });
      return [];
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data: [] }),
    }),
  });

  const first = runner.poll();
  const second = runner.poll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(collectCount, 1);
  releaseCollection();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult, secondResult);
  assert.equal(collectCount, 1);
});

test("runner posts inactive for daemon Cursor tasks missing from the current snapshot", async () => {
  const posted = [];
  const runner = fixtureRunner({
    env,
    nowIso: () => "2026-07-08T00:00:00.000Z",
    collectProcesses: async () => [],
    fetchImpl: async (url, options = {}) => {
      const href = String(url);
      assert.equal(options.headers.Authorization, `Bearer ${VALID_TOKEN}`);
      if (!options.method || options.method === "GET") {
        assert.equal(
          options.headers["X-Coding-Lights-Watcher-Lease"],
          "grok-build-macos",
        );
        assert.equal(href, "http://127.0.0.1:18765/projects");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [
              {
                project_id: "old_cursor_project",
                project_name: "Old Cursor Project",
                tasks: [
                  {
                    project_id: "old_cursor_project",
                    task_id: `grok-build-macos-process-999-${"e".repeat(32)}`,
                    agent: "grok-build",
                    platform: "macos",
                    source: "grok_build_macos_watcher",
                    generation: TASK_GENERATION,
                    current_status: "running",
                    cwd: "/Users/fixture/work/old_cursor_project",
                  },
                  {
                    project_id: "old_cursor_project",
                    task_id: "grok-build-hook-opened-after-collection",
                    agent: "grok-build", platform: "macos", source: "grok_build_hook_activity",
                    generation: TASK_GENERATION, current_status: "running",
                    updated_at: "2026-07-08T00:00:00.001Z",
                  },
                  {
                    task_id: "grok-build-hook-windows-session",
                    agent: "grok-build",
                    platform: "windows",
                    source: "grok_build_hook_activity",
                    current_status: "running",
                  },
                ],
              },
            ],
          }),
        };
      }
      posted.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const result = await runner.poll();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].status, "inactive");
  assert.equal(posted[0].task_id, `grok-build-macos-process-999-${"e".repeat(32)}`);
  assert.equal(posted[0].expected_generation, TASK_GENERATION);
  assert.equal(Object.hasOwn(posted[0], "raw"), false);
  assert.equal(result.inactiveEvents.length, 1);
});

async function assertRejectedSnapshot(snapshot) {
  let reads = 0;
  let posts = 0;
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => [],
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        reads += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, ...snapshot }) };
      }
      posts += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    logger: { error() {}, warn() {} },
  });

  const result = await runner.poll();
  assert.ok(reads > 0);
  assert.equal(result.deliveryFailed, true);
  assert.deepEqual(result.inactiveEvents, []);
  assert.deepEqual(result.reportResults, []);
  assert.equal(posts, 0);
}

test("runner fails closed when daemon Cursor state lacks a valid generation", async () => {
  await assertRejectedSnapshot({
    data: [{
      project_id: "stale-cursor-project",
      project_name: "Stale Cursor Project",
      tasks: [{
        project_id: "stale-cursor-project",
        task_id: "grok-build-hook-stale",
        agent: "grok-build",
        platform: "macos",
        source: "grok_build_hook_activity",
        generation: "A".repeat(32),
        current_status: "running",
      }],
    }],
  });
});

test("real workspace reporters and daemon snapshot coexist with Cursor runner reconciliation", async (t) => {
  // Exercise production reporter -> daemon state/public snapshot -> runner; only
  // transport and physical process collection are substituted, never poll/validation.
  const { createDaemonRuntime, CURRENT_GROK_BUILD_WORKSPACE_LIVENESS_TIMEOUT_MS } = await import("../../daemon/dist/services.js");
  const { taskKey } = await import("../../daemon/dist/state/store.js");
  const daemon = createDaemonRuntime();
  t.after(() => daemon.close());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const posted = [];
  let unavailable = false;
  let renewHookBeforeDelete = false;
  const fetchImpl = async (_url, options = {}) => {
    if (unavailable) return { ok: false, status: 503 };
    const payload = options.method === "POST"
      ? JSON.parse(options.body) : undefined;
    if (payload) posted.push(payload);
    if (renewHookBeforeDelete && payload?.task_id === "grok-build-hook-stale"
      && payload.status === "inactive") {
      renewHookBeforeDelete = false;
      assert.equal(daemon.processEvent({
        ...payload, source: "grok_build_hook_attention", status: "waiting_input",
        expected_generation: undefined,
      }).ok, true);
    }
    const result = payload ? daemon.processEvent(payload) : daemon.getProjects({
      watcherLease: options.headers?.["X-Coding-Lights-Watcher-Lease"],
    });
    return { ok: result.ok, status: result.ok ? 200 : 409, json: async () => result };
  };
  const reporter = (windowId) => new GrokBuildWorkspaceReporter({
    windowId, platform: "darwin", contentIdentity: "d".repeat(64), env, fetchImpl,
  });
  const firstWindow = reporter("window-a");
  const secondWindow = reporter("window-b");
  assert.equal((await firstWindow.sync([CURSOR_PROJECT_PATH])).delivered, true);
  assert.equal((await secondWindow.sync([CURSOR_PROJECT_PATH])).delivered, true);
  const workspaceTasks = daemon.getProjects().data.flatMap((project) => project.tasks);
  assert.equal(workspaceTasks.length, 2);
  assert.notEqual(workspaceTasks[0].task_id, workspaceTasks[1].task_id);
  const timing = task => {
    const row = daemon.state.get(taskKey(task.project_id, task.task_id, task.agent));
    assert.equal(row.project_id, task.project_id);
    return { changedAtMs: row.changedAtMs, observedAtMs: row.observedAtMs };
  };
  const timings = workspaceTasks.map(timing);
  const owned = [
    { task_id: CURSOR_TASK_ID, source: "grok_build_macos_watcher", status: "idle" },
    { task_id: "grok-build-hook-stale", source: "grok_build_hook_activity", status: "running" },
  ];
  for (const task of owned) assert.equal(daemon.processEvent({
    ...task, project_id: CURSOR_PROJECT_ID, project_name: "cursor_project",
    agent: "grok-build", platform: "macos", cwd: CURSOR_PROJECT_PATH,
  }).ok, true);
  assert.equal(daemon.processEvent({
    project_id: "unrelated", project_name: "Unrelated", task_id: "other-session",
    source: "claude_hook", agent: "claude", platform: "macos", status: "running",
  }).ok, true);
  const before = daemon.getProjects().data.flatMap((project) => project.tasks);
  let processes = [];
  const createRunner = () => fixtureRunner({
    env, fetchImpl, collectProcesses: async () => processes,
  });
  let runner = createRunner();
  posted.length = 0;
  t.mock.timers.tick(15_000);
  const retired = await runner.poll();
  assert.equal(retired.deliveryFailed, false);
  assert.equal(retired.nextIntervalMs, 60_000);
  assert.deepEqual(posted.map((event) => event.task_id).sort(), owned.map((task) => task.task_id).sort());
  for (const event of posted) assert.equal(event.expected_generation,
    before.find((task) => task.task_id === event.task_id).generation);
  assert.equal(daemon.getProjects().data.some((project) => project.project_id === "unrelated"), true);
  for (const [index, task] of workspaceTasks.entries()) {
    assert.deepEqual(timing(task), timings[index]);
  }
  assert.equal(daemon.processEvent({
    ...owned[1], project_id: CURSOR_PROJECT_ID, project_name: "cursor_project",
    agent: "grok-build", platform: "macos", cwd: CURSOR_PROJECT_PATH,
  }).ok, true);
  t.mock.timers.tick(1); // Collect after the generation being retired.
  renewHookBeforeDelete = true;
  // Stale generation 409 is expected under concurrent hook renewal and must not degrade health.
  assert.equal((await runner.poll()).deliveryFailed, false);
  const renewed = daemon.getProjects().data.flatMap((project) => project.tasks)
    .find((task) => task.task_id === "grok-build-hook-stale");
  assert.equal(renewed.current_status, "waiting_input");
  assert.notEqual(renewed.generation, posted.at(-1).expected_generation);
  t.mock.timers.tick(1);
  assert.equal((await runner.poll()).deliveryFailed, false);
  assert.equal(posted.at(-1).expected_generation, renewed.generation);
  // Capacity 409 and bare 409 without an explicit stale conflict code must still fail delivery.
  for (const responseBody of [
    { ok: false, error: "Current task capacity reached", code: "task_capacity_reached" },
    { ok: false },
  ]) {
    const capacityRunner = fixtureRunner({
      env,
      collectProcesses: async () => [{ pid: 5101, startIdentity: CURSOR_START_IDENTITY,
        commandName: "cursor-agent", cwd: CURSOR_PROJECT_PATH }],
      fetchImpl: async (_url, options = {}) => {
        if (!options.method || options.method === "GET") {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) };
        }
        return { ok: false, status: 409, json: async () => responseBody };
      },
    });
    assert.equal((await capacityRunner.poll()).deliveryFailed, true);
  }
  unavailable = true;
  assert.equal((await runner.poll()).deliveryFailed, true);
  unavailable = false;
  runner = createRunner(); // No private remembered state is needed after restart.
  assert.equal((await runner.poll()).deliveryFailed, false);
  assert.equal((await firstWindow.sync([])).delivered, true);
  assert.equal(daemon.getProjects().data.flatMap((project) => project.tasks)
    .filter((task) => task.source === "grok_build_workspace_watcher").length, 1);
  processes = [{ pid: 5100, startIdentity: CURSOR_START_IDENTITY,
    commandName: "cursor-agent", cwd: CURSOR_PROJECT_PATH }];
  assert.equal((await runner.poll()).nextIntervalMs, 15_000);
  processes = [];
  assert.equal((await runner.poll()).nextIntervalMs, 60_000);
  // Process watcher leases must not renew the remaining window's lifetime.
  t.mock.timers.tick(CURRENT_GROK_BUILD_WORKSPACE_LIVENESS_TIMEOUT_MS + 1);
  assert.equal((await runner.poll()).deliveryFailed, false);
  assert.equal(daemon.getProjects().data.flatMap((project) => project.tasks)
    .some((task) => task.source === "grok_build_workspace_watcher"), false);
});

test("runner fails closed for mismatched or non-canonical owned Cursor task metadata", async () => {
  const baseTask = {
    project_id: "cursor-project",
    task_id: "grok-build-hook-owned",
    agent: "grok-build",
    platform: "macos",
    source: "grok_build_hook_activity",
    generation: TASK_GENERATION,
    current_status: "completed",
  };
  const cases = [
    { ...baseTask, project_id: "other-project" },
    { ...baseTask, source: "cursor_hook_evil" },
    ...["agent", "platform", "source", "task_id", "project_id", "generation"].map(key =>
      ({ ...baseTask, [key]: [baseTask[key]] })),
    { ...baseTask, source: "grok_build_macos_watcher" },
    ...[
      { task_id: "grok-build-workspace-" + "d".repeat(32), source: "grok_build_workspace_watcher", project_id: "other-project" },
      { task_id: "grok-build-workspace-invalid", source: "grok_build_workspace_watcher" },
      { source: "grok_build_workspace_watcher" },
      { task_id: CURSOR_TASK_ID, source: "grok_build_workspace_watcher" },
      { task_id: "grok-build-workspace-" + "d".repeat(32) },
      { task_id: "grok-build-workspace-" + "d".repeat(32), source: "grok_build_macos_watcher" },
      { task_id: "grok-build-workspace-" + "d".repeat(32), source: "grok_build_workspace_watcher", agent: "claude" },
      { task_id: "grok-build-workspace-" + "d".repeat(32), source: "grok_build_workspace_watcher", platform: "MACOS" },
      { task_id: "grok-build-workspace-" + "d".repeat(32), source: "grok_build_workspace_watcher", generation: "bad" },
      { task_id: "grok-build-workspace-" + "d".repeat(32), source: "grok_build_workspace_watcher", current_status: "running" },
      ...["agent", "platform", "source", "task_id", "project_id", "generation"].map((key) => {
        const workspace = { ...baseTask, task_id: "grok-build-workspace-" + "d".repeat(32),
          source: "grok_build_workspace_watcher", current_status: "idle" };
        return { ...workspace, [key]: [workspace[key]] };
      }),
    ].map((changes) => ({ ...baseTask, current_status: "idle", ...changes })),
  ];

  for (const task of cases) {
    await assertRejectedSnapshot({
      data: [{ project_id: "cursor-project", project_name: "Cursor Project", tasks: [task] }],
    });
  }
});

test("runner fails closed for missing or unknown Cursor acknowledgement sources", async () => {
  const baseAcknowledgement = {
    project_id: "cursor-project",
    project_name: "Cursor Project",
    task_id: "grok-build-hook-acknowledged",
    agent: "grok-build",
    platform: "macos",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
  };
  const cases = [
    { ...baseAcknowledgement, source: undefined },
    { ...baseAcknowledgement, source: "cursor_ack_evil" },
  ];

  for (const acknowledgement of cases) {
    await assertRejectedSnapshot({ data: [], acknowledged_completions: [acknowledgement] });
  }
});

test("runner performs zero reconciliation when daemon state or process bounds fail", async () => {
  let postCount = 0;
  const unavailable = fixtureRunner({
    env,
    collectProcesses: async () => [],
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        return { ok: false, status: 503, json: async () => ({ ok: false }) };
      }
      postCount += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  unavailable.previousRunningEvents = [{
    project_id: CURSOR_PROJECT_ID,
    project_name: "cursor_project",
    task_id: CURSOR_TASK_ID,
    agent: "grok-build",
    platform: "macos",
    source: "grok_build_macos_watcher",
    status: "idle",
    cwd: CURSOR_PROJECT_PATH,
  }];

  const failedGet = await unavailable.poll();
  assert.equal(failedGet.deliveryFailed, true);
  assert.deepEqual(failedGet.inactiveEvents, []);
  assert.equal(postCount, 0);

  await assertRejectedSnapshot({
    data: Array.from({ length: 257 }, (_, index) => ({
      project_id: `project-${index}`,
      tasks: [],
    })),
  });

  let fetchCount = 0;
  const processOverflow = fixtureRunner({
    env,
    collectProcesses: async () => Array.from({ length: 65 }, (_, index) => ({
      pid: index + 1,
      startIdentity: `start-${index}`,
      commandName: "cursor-agent",
      cwd: `/Users/fixture/work/project-${index}`,
    })),
    fetchImpl: async () => {
      fetchCount += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) };
    },
  });
  await assert.rejects(processOverflow.poll(), /bounded row limit/u);
  assert.equal(fetchCount, 0);
});

test("macOS reconciliation validates 256 task and 256 acknowledgement rows before bounded output", async () => {
  const tasks = Array.from({ length: 256 }, (_, index) => ({
    project_id: "project",
    task_id: `grok-build-hook-task-${index}`,
    agent: "grok-build",
    platform: "macos",
    source: "grok_build_hook_activity",
    generation: TASK_GENERATION,
    current_status: "running",
  }));
  const acknowledgements = Array.from({ length: 256 }, (_, index) => ({
    project_id: "project",
    project_name: "Project",
    task_id: `cursor-ack-${index}`,
    agent: "grok-build",
    platform: "macos",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
    cwd: "",
  }));
  const runSnapshot = async ({ taskRows = tasks, acknowledgementRows = acknowledgements } = {}) => {
    const posted = [];
    const runner = fixtureRunner({
      env,
      collectProcesses: async () => [],
      fetchImpl: async (_url, options = {}) => {
        if (!options.method || options.method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: [{ project_id: "project", project_name: "Project", tasks: taskRows }],
              acknowledged_completions: acknowledgementRows,
            }),
          };
        }
        posted.push(JSON.parse(options.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
      logger: { error() {}, warn() {} },
    });
    return { result: await runner.poll(), posted };
  };

  const bounded = await runSnapshot();
  assert.equal(bounded.result.deliveryFailed, false);
  assert.equal(bounded.result.inactiveEvents.length, 256);
  assert.equal(bounded.posted.length, 256);
  assert.equal(bounded.posted.every((event) => event.task_id.startsWith("grok-build-hook-task-")), true);

  const invalidAfterOutputCap = await runSnapshot({
    acknowledgementRows: [
      ...acknowledgements.slice(0, 255),
      { ...acknowledgements[255], generation: "invalid" },
    ],
  });
  assert.equal(invalidAfterOutputCap.result.deliveryFailed, true);
  assert.deepEqual(invalidAfterOutputCap.result.inactiveEvents, []);
  assert.deepEqual(invalidAfterOutputCap.posted, []);

  const taskOverflow = await runSnapshot({
    taskRows: [...tasks, { ...tasks[0], task_id: "grok-build-hook-overflow" }],
    acknowledgementRows: [],
  });
  assert.equal(taskOverflow.result.deliveryFailed, true);
  assert.deepEqual(taskOverflow.posted, []);

  const workspace = {
    ...tasks[0], task_id: "grok-build-workspace-" + "d".repeat(32),
    source: "grok_build_workspace_watcher", current_status: "idle",
  };
  const withWorkspace = await runSnapshot({
    taskRows: [...tasks.slice(0, 255), workspace], acknowledgementRows: [],
  });
  assert.equal(withWorkspace.result.deliveryFailed, false);
  assert.equal(withWorkspace.posted.length, 255);
  assert.equal(withWorkspace.posted.some((event) => event.task_id === workspace.task_id), false);
  const workspaceOverflow = await runSnapshot({
    taskRows: [...tasks, workspace], acknowledgementRows: [],
  });
  assert.equal(workspaceOverflow.result.deliveryFailed, true);
  assert.deepEqual(workspaceOverflow.posted, []);

  const acknowledgementOverflow = await runSnapshot({
    taskRows: [],
    acknowledgementRows: [
      ...acknowledgements,
      { ...acknowledgements[0], task_id: "cursor-ack-overflow" },
    ],
  });
  assert.equal(acknowledgementOverflow.result.deliveryFailed, true);
  assert.deepEqual(acknowledgementOverflow.posted, []);
});

async function verifyAcknowledgementRetirement(cwd, identity) {
  let processes = [{
    pid: 5100,
    startIdentity: CURSOR_START_IDENTITY,
    commandName: "/usr/local/bin/cursor-agent",
    commandLine: "/usr/local/bin/cursor-agent --print",
    cwd,
  }];
  let acknowledgementPresent = true;
  const posted = [];
  const acknowledgement = {
    ...identity,
    agent: "grok-build",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
    platform: "macos",
  };
  const runner = fixtureRunner({
    env,
    collectProcesses: async () => processes,
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [],
            acknowledged_completions: acknowledgementPresent ? [acknowledgement] : [],
          }),
        };
      }
      const event = JSON.parse(options.body);
      posted.push(event);
      if (event.task_id === acknowledgement.task_id && event.status === "inactive") {
        acknowledgementPresent = false;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  await runner.poll();
  assert.equal(posted.some((event) => event.task_id === acknowledgement.task_id), false);

  processes = [];
  const disappeared = await runner.poll();
  const retiredAcknowledgement = posted.find(
    (event) => event.task_id === acknowledgement.task_id,
  );
  assert.equal(retiredAcknowledgement?.status, "inactive");
  assert.equal(retiredAcknowledgement?.expected_generation, ACK_GENERATION);
  assert.equal(Object.hasOwn(retiredAcknowledgement, "raw"), false);
  assert.equal(disappeared.deliveryFailed, false);
  return retiredAcknowledgement;
}

test("runner preserves a Cursor acknowledgement while any raw Cursor process exists", async () => {
  const retired = await verifyAcknowledgementRetirement(CURSOR_PROJECT_PATH, {
    project_id: CURSOR_PROJECT_ID,
    task_id: "grok-build-hook-acknowledged",
  });
  assert.equal(retired.project_name, CURSOR_PROJECT_ID);
  assert.equal(retired.cwd, "");
});

test("runner preserves an empty-cwd Cursor acknowledgement while any macOS Cursor source remains", async () => {
  await verifyAcknowledgementRetirement("/Users/fixture/Library/Application Support/Cursor", {
    project_id: "cursor-unlinked",
    project_name: "Unlinked Cursor",
    task_id: "grok-build-hook-unlinked-ack",
    cwd: "",
  });
});

test("runner fails closed instead of clearing a Cursor acknowledgement without generation", async () => {
  await assertRejectedSnapshot({
    data: [],
    acknowledged_completions: [{
      project_id: CURSOR_PROJECT_ID,
      project_name: "cursor_project",
      task_id: "grok-build-hook-invalid-ack",
      agent: "grok-build",
      source: "ui_user_ack",
      cwd: CURSOR_PROJECT_PATH,
      platform: "macos",
    }],
  });
});

test("runner preserves an unlinked hook task for ambiguous raw Cursor presence and retires it only when absent", async () => {
  let processes = [
    {
      pid: 9000,
      commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor",
      commandLine: "/Applications/Cursor.app/Contents/MacOS/Cursor",
      cwd: "/Users/fixture/Library/Application Support/Cursor",
    },
  ];
  const posted = [];
  const runner = fixtureRunner({
    env,
    nowIso: () => "2026-07-10T06:00:00.000Z",
    collectProcesses: async () => processes,
    fetchImpl: async (_url, options = {}) => {
      assert.equal(options.headers.Authorization, `Bearer ${VALID_TOKEN}`);
      if (!options.method || options.method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [
              {
                project_id: CURSOR_PROJECT_ID,
                project_name: "cursor_project",
                tasks: [{
                  project_id: CURSOR_PROJECT_ID,
                  task_id: CURSOR_TASK_ID,
                  agent: "grok-build",
                  platform: "macos",
                  source: "grok_build_macos_watcher",
                  generation: TASK_GENERATION,
                  current_status: "idle",
                  cwd: CURSOR_PROJECT_PATH,
                }],
              },
              {
                project_id: "cursor-unlinked",
                project_name: "未关联项目",
                tasks: [{
                  project_id: "cursor-unlinked",
                  task_id: "grok-build-hook-conversation-123",
                  agent: "grok-build",
                  platform: "macos",
                  source: "grok_build_hook_activity",
                  generation: TASK_GENERATION,
                  current_status: "running",
                  cwd: "",
                }],
              },
            ],
          }),
        };
      }
      posted.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const ambiguous = await runner.poll();

  assert.equal(ambiguous.snapshot.classifiedProcesses.length, 1);
  assert.equal(ambiguous.runningEvents.length, 0);
  assert.equal(posted.length, 0);

  processes = [];
  const absent = await runner.poll();
  assert.equal(posted.length, 2);
  const retiredHook = posted.find((event) => event.task_id === "grok-build-hook-conversation-123");
  assert.equal(retiredHook?.status, "inactive");
  assert.equal(retiredHook?.expected_generation, TASK_GENERATION);
  assert.equal(Object.hasOwn(retiredHook, "raw"), false);
  const retiredProcess = posted.find((event) => event.task_id === CURSOR_TASK_ID);
  assert.equal(retiredProcess?.status, "inactive");
  assert.equal(retiredProcess?.expected_generation, TASK_GENERATION);
  assert.equal(absent.inactiveEvents.length, 2);
});

test("runner keeps a hook task while any raw Cursor process exists", async () => {
  const posted = [];
  const runner = fixtureRunner({
    env,
    nowIso: () => "2026-07-10T06:00:00.000Z",
    collectProcesses: async () => [
      {
        pid: 9001,
        startIdentity: "Thu Jul 30 09:00:01 2026",
        commandName: "cursor-agent",
        commandLine: "cursor-agent --project /Users/fixture/work/cursor_project",
        cwd: "/Users/fixture/work/cursor_project",
      },
    ],
    fetchImpl: async (_url, options = {}) => {
      assert.equal(options.headers.Authorization, `Bearer ${VALID_TOKEN}`);
      if (!options.method || options.method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [
              {
                project_id: CURSOR_PROJECT_ID,
                project_name: "cursor_project",
                repo_path: "/Users/fixture/work/cursor_project",
                tasks: [
                  {
                    task_id: "grok-build-hook-conversation-123",
                    project_id: CURSOR_PROJECT_ID,
                    agent: "grok-build",
                    platform: "macos",
                    source: "grok_build_hook_activity",
                    generation: TASK_GENERATION,
                    current_status: "running",
                    cwd: "/Users/fixture/work/cursor_project",
                  },
                ],
              },
            ],
          }),
        };
      }
      posted.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const result = await runner.poll();

  assert.equal(result.runningEvents.length, 1);
  assert.equal(result.runningEvents[0].project_id, CURSOR_PROJECT_ID);
  assert.equal(posted.some((event) => (
    event.task_id === "grok-build-hook-conversation-123" && event.status === "inactive"
  )), false);
  assert.equal(result.inactiveEvents.some((event) => (
    event.task_id === "grok-build-hook-conversation-123"
  )), false);
});

test("runner preserves a hook task when raw Cursor presence belongs to another cwd", async () => {
  const originalProjectId = projectIdFromPath(
    "/Users/fixture/work/original/cursor_project",
    { platform: "darwin", nativePlatform: "fixture" },
  );
  const posted = [];
  const runner = fixtureRunner({
    env,
    nowIso: () => "2026-07-10T06:00:00.000Z",
    collectProcesses: async () => [
      {
        pid: 9002,
        startIdentity: "Thu Jul 30 09:00:02 2026",
        commandName: "cursor-agent",
        commandLine: "cursor-agent --project /Users/fixture/work/other/cursor_project",
        cwd: "/Users/fixture/work/other/cursor_project",
      },
    ],
    fetchImpl: async (_url, options = {}) => {
      assert.equal(options.headers.Authorization, `Bearer ${VALID_TOKEN}`);
      if (!options.method || options.method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [
              {
                project_id: originalProjectId,
                project_name: "cursor_project",
                repo_path: "/Users/fixture/work/original/cursor_project",
                tasks: [
                  {
                    task_id: "grok-build-hook-conversation-123",
                    project_id: originalProjectId,
                    agent: "grok-build",
                    platform: "macos",
                    source: "grok_build_hook_activity",
                    generation: TASK_GENERATION,
                    current_status: "running",
                    cwd: "/Users/fixture/work/original/cursor_project",
                  },
                ],
              },
            ],
          }),
        };
      }
      posted.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const result = await runner.poll();

  const retired = posted.find((event) => event.task_id === "grok-build-hook-conversation-123");
  assert.equal(retired, undefined);
  assert.equal(result.inactiveEvents.some((event) => (
    event.task_id === "grok-build-hook-conversation-123"
  )), false);
});


test("Cursor presentation publisher defaults off, revokes labels, binds generation and stays bounded", async () => {
  const uuid = index => `${index.toString(16).padStart(8, "0")}-1234-4234-8234-123456789abc`;
  const tasks = Array.from({length: 40}, (_, index) => ({agent: "grok-build", platform: "macos", project_id: `project-${index}`,
    task_id: `grok-build-hook-${uuid(index)}`, source: "grok_build_hook_stop", current_status: "waiting_confirm", generation: "a".repeat(32),
    conversation: {id: uuid(index), title: "Old name"}}));
  let enabled = false, reads = 0, stats = 0, now = 0, identity = "first";
  const posted = [];
  const publish = createGrokBuildConversationPublisher({
    readConfig: () => ({grokBuildConversationMetadataAccessEnabled: enabled}),
    readViewStates: () => ({ states: new Map() }),
    readPresentations: ids => { reads++; assert.ok(ids.length <= 32); return new Map(ids.map(id => [id, {id, title: "Current name"}])); },
    sourceIdentity: () => {stats++; return identity;}, now: () => now,
    postEvent: event => {posted.push(event); throw Error("metadata delivery fails safely");},
  });
  await publish({tasks: []}); assert.equal(reads, 0); assert.equal(stats, 0);
  await publish({tasks, present: true}); assert.equal(reads, 0); assert.equal(stats, 0); assert.equal(posted.length, 8);
  assert.equal(posted[0].conversation, null); assert.equal(posted[0].expected_generation, "a".repeat(32));
  assert.equal(posted[0].source, "grok_build_metadata");
  // A disabled opt-in revokes beyond the reader's 32-row source budget as well.
  await publish({tasks: tasks.slice(32), present: false}); assert.equal(posted.length, 16);
  enabled = true; posted.length = 0;
  await publish({tasks, present: false}); assert.equal(reads, 0);
  await publish({tasks, present: true}); assert.equal(reads, 1); assert.equal(posted.length, 8);
  assert.equal(posted[0].conversation.id, uuid(0));
  assert.equal(posted[0].project_id, "project-0"); assert.equal(posted[0].client_surface, "desktop");
  await publish({tasks, present: true}); assert.equal(reads, 1);
  now = 15000; await publish({tasks, present: true}); assert.equal(reads, 2);
  identity = "changed"; await publish({tasks, present: true}); assert.equal(reads, 2);
  now += 5000; await publish({tasks, present: true}); assert.equal(reads, 2);
  now += 10000; await publish({tasks, present: true}); assert.equal(reads, 3);
  assert.equal(tasks[0].conversation.title, "Old name");
});

test("Cursor publisher excludes wrong source, non-UUID, retired, terminal and unversioned tasks without reads", async () => {
  let reads = 0;
  const publish = createGrokBuildConversationPublisher({readConfig: () => ({grokBuildConversationMetadataAccessEnabled: true}),
    readPresentations: () => {reads++; throw Error("not eligible");}, postEvent: () => {throw Error("not eligible");}});
  const good = {agent: "grok-build", platform: "macos", project_id: "p", task_id: "grok-build-hook-00000006-0000-4000-8000-000000000006",
    source: "grok_build_hook_stop", current_status: "waiting_confirm", generation: "a".repeat(32)};
  for (const task of [{...good, source: "grok_build_workspace_watcher"}, {...good, task_id: "grok-build-hook-unsafe"},
    {...good, generation: undefined}, {...good, terminal_tty: "ttys001"}, {...good, current_status: "inactive"}]) await publish({tasks: [task], present: true});
  assert.equal(reads, 0);
});

test("Cursor runner reuses its one current-task GET and ignores metadata delivery failure", async () => {
  const id = "00000006-0000-4000-8000-000000000006";
  let gets = 0, reads = 0;
  const posts = [];
  const task = {project_id: "metadata-project", task_id: `grok-build-hook-${id}`, agent: "grok-build", platform: "macos",
    source: "grok_build_hook_stop", generation: TASK_GENERATION, current_status: "waiting_confirm"};
  const runner = fixtureRunner({env, nowMs: () => 0, conversationSourceIdentity: () => "same",
    collectProcesses: async () => [{pid: 9001, startIdentity: CURSOR_START_IDENTITY,
      commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor"}],
    readConversationConfig: () => ({grokBuildConversationMetadataAccessEnabled: true}),
    readConversationViewStates: () => ({ states: new Map() }),
    readConversationPresentations: ids => {reads++; assert.deepEqual(ids, [id]); return new Map([[id, {id, title: "Current title"}]]);},
    fetchImpl: async (_url, options = {}) => {
      if (!options.method || options.method === "GET") { gets++; return {ok: true, status: 200, json: async () => ({ok: true,
        data: [{project_id: "metadata-project", project_name: "Metadata", tasks: [task]}]})}; }
      const event = JSON.parse(options.body); posts.push(event);
      if (event.source === "grok_build_metadata") return {ok: false, status: 409, json: async () => ({ok: false})};
      return {ok: true, status: 200, json: async () => ({ok: true})};
    },
  });
  const first = await runner.poll();
  assert.equal(first.deliveryFailed, false); assert.equal(first.nextIntervalMs, 2_500);
  assert.equal(gets, 1); assert.equal(reads, 1);
  assert.equal(posts.filter(event => event.source === "grok_build_metadata").length, 1);
  assert.equal(posts.find(event => event.source === "grok_build_metadata").expected_generation, TASK_GENERATION);
  const second = await runner.poll();
  assert.equal(second.deliveryFailed, false); assert.equal(gets, 2); assert.equal(reads, 1);
  assert.equal(task.current_status, "waiting_confirm"); assert.equal(task.conversation, undefined);
});


test("Cursor metadata source misses back off even while WAL identity keeps changing", async () => {
  const task = {agent: "grok-build", platform: "macos", project_id: "p", task_id: "grok-build-hook-00000006-0000-4000-8000-000000000006",
    source: "grok_build_hook_stop", current_status: "waiting_confirm", generation: TASK_GENERATION};
  let now = 0, reads = 0;
  const publish = createGrokBuildConversationPublisher({readConfig: () => ({grokBuildConversationMetadataAccessEnabled: true}),
    sourceIdentity: () => String(now), now: () => now,
    readViewStates: () => ({ states: new Map() }),
    readPresentations: () => { reads++; return new Map(); }, postEvent: () => {throw Error("no label changes");}});
  await publish({tasks: [task], present: true}); assert.equal(reads, 1);
  now = 5000; await publish({tasks: [task], present: true}); assert.equal(reads, 1);
  now = 15000; await publish({tasks: [task], present: true}); assert.equal(reads, 2);
  now = 30000; await publish({tasks: [task], present: true}); assert.equal(reads, 2);
  now = 45000; await publish({tasks: [task], present: true}); assert.equal(reads, 3);
});

function cursorViewFixture() {
  const id = "00000006-0000-4000-8000-000000000006";
  const updated = Date.now() - 60_000;
  const task = {
    agent: "grok-build", platform: "macos", project_id: "view-project", task_id: `grok-build-hook-${id}`,
    source: "grok_build_hook_stop", current_status: "waiting_confirm", generation: TASK_GENERATION,
    completion_id: "c".repeat(64), updated_at: new Date(updated).toISOString(),
  };
  const state = {
    now: 0, enabled: true, readCount: 0, presentationReads: 0,
    selectedAgentId: null, hasUnreadMessages: 0, lastUpdatedAtMs: updated, posts: [],
  };
  const publish = createGrokBuildConversationPublisher({
    readConfig: () => ({ grokBuildConversationMetadataAccessEnabled: state.enabled }),
    sourceIdentity: () => "stable",
    now: () => state.now,
    readPresentations: () => {
      state.presentationReads++;
      return new Map([[id, { id, title: "Fixture label" }]]);
    },
    readViewStates: (ids, options) => {
      assert.deepEqual(ids, [id]);
      assert.equal(options.enabled, true);
      state.readCount++;
      const { selectedAgentId, hasUnreadMessages, lastUpdatedAtMs } = state;
      return { selectedAgentId, states: new Map([[id, { hasUnreadMessages, lastUpdatedAtMs }]]) };
    },
    postEvent: async event => { if (event.source === "ui_user_ack") state.posts.push(event); },
  });
  const poll = (next = task) => publish({
    tasks: next ? [{ conversation: { id, title: "Fixture label" }, ...next }] : [], present: true,
  });
  return { state, task, poll, id, updated };
}

test("Cursor view polling confirms a per-generation unread-to-read transition on its own cadence", async () => {
  const { state, task, poll } = cursorViewFixture();
  await poll();
  assert.deepEqual(state.posts, [], "an initial read flag alone proves nothing");
  state.hasUnreadMessages = 1;
  state.now = 2499;
  await poll();
  assert.equal(state.readCount, 1);
  state.now = 2500;
  await poll();
  state.hasUnreadMessages = 0;
  state.now = 5000;
  await poll();
  assert.equal(state.readCount, 3);
  assert.equal(state.presentationReads, 1);
  assert.deepEqual(state.posts, [{
    project_id: task.project_id, task_id: task.task_id, agent: "grok-build", platform: "macos",
    source: "ui_user_ack", status: "confirmed", expected_generation: task.generation, completion_id: task.completion_id,
  }]);
});

test("Cursor unread evidence is pruned on generation change, candidate removal and opt-out", async () => {
  for (const interruption of ["generation", "removed", "disabled", "waiting"]) {
    const { state, task, poll } = cursorViewFixture();
    state.hasUnreadMessages = 1;
    await poll();
    state.hasUnreadMessages = 0;
    state.now = 2500;
    if (interruption === "generation") {
      await poll({ ...task, generation: "9".repeat(32) });
    } else {
      if (interruption === "disabled") {
        state.enabled = false;
        await poll();
        state.enabled = true;
      } else {
        await poll(interruption === "removed" ? null : { ...task, current_status: "waiting_input" });
      }
      state.now = 5000;
      await poll();
    }
    assert.deepEqual(state.posts, [], interruption);
  }
});

test("Cursor initial read state requires exact selection and a current timestamp; attention is untouched", async () => {
  const { state, id, task, updated, poll } = cursorViewFixture();
  state.selectedAgentId = "00000009-0000-4000-8000-000000000009";
  await poll();
  state.selectedAgentId = id;
  for (const badTime of [updated - 15_001, null, updated + 0.5, Date.now() + 60_000]) {
    state.now += 2500;
    state.lastUpdatedAtMs = badTime;
    await poll();
  }
  assert.deepEqual(state.posts, []);
  state.lastUpdatedAtMs = updated - 5_500;
  for (const current_status of ["waiting_input", "waiting_approval", "running", "confirmed"]) {
    state.now += 2500;
    assert.equal(await poll({ ...task, current_status }), false);
  }
  assert.equal(state.readCount, 5);
  assert.deepEqual(state.posts, []);
  state.now += 2500;
  await poll({ ...task, updated_at: "invalid" });
  assert.deepEqual(state.posts, []);
  state.now += 2500;
  await poll();
  assert.deepEqual(state.posts, [], "without a baseline selection may refer to the previous reply");
  state.now += 2500;
  state.lastUpdatedAtMs = updated;
  await poll();
  assert.equal(state.posts.length, 1);
  assert.equal(state.posts[0].expected_generation, task.generation);
  // A subsequent turn on the same UUID cannot be confirmed by the already-consumed prior lastUpdatedAtMs.
  state.now += 2500;
  await poll({ ...task, generation: "9".repeat(32), updated_at: new Date(updated + 2_000).toISOString() });
  assert.equal(state.posts.length, 1);
  state.now += 2500;
  state.lastUpdatedAtMs = updated + 1_000;
  await poll({ ...task, generation: "9".repeat(32), updated_at: new Date(updated + 2_000).toISOString() });
  assert.equal(state.posts.length, 2);
  assert.equal(state.posts[1].expected_generation, "9".repeat(32));
});

test("Cursor runner retires stale archived grok_build_hook_activity tasks but keeps active post-archive hooks", async () => {
  const staleId = "0000000a-0000-4000-8000-00000000000a";
  const activeId = "0000000b-0000-4000-8000-00000000000b";
  const nowMs = Date.now();
  const posts = [];
  const publish = createGrokBuildConversationPublisher({
    readConfig: () => ({ grokBuildConversationMetadataAccessEnabled: true }),
    sourceIdentity: () => "stable",
    now: () => 20_000,
    readPresentations: () => new Map(),
    readViewStates: (ids) => {
      assert.deepEqual(ids, [staleId, activeId]);
      return {
        selectedAgentId: null,
        states: new Map([
          [staleId, { hasUnreadMessages: 0, lastUpdatedAtMs: nowMs, isArchived: 1 }],
          [activeId, { hasUnreadMessages: 0, lastUpdatedAtMs: nowMs - 20_000, isArchived: 1 }],
        ]),
      };
    },
    postEvent: async (event) => { posts.push(event); },
  });
  await publish({
    tasks: [
      {
        agent: "grok-build", platform: "macos", project_id: "cursor-unlinked", task_id: `grok-build-hook-${staleId}`,
        source: "grok_build_hook_activity", current_status: "running", generation: TASK_GENERATION,
        updated_at: new Date(nowMs + 1_000).toISOString(),
      },
      {
        agent: "grok-build", platform: "macos", project_id: "cursor-unlinked", task_id: `grok-build-hook-${activeId}`,
        source: "grok_build_hook_activity", current_status: "running", generation: TASK_GENERATION,
        updated_at: new Date(nowMs).toISOString(),
      },
    ],
    present: true,
  });
  assert.deepEqual(posts, [{
    project_id: "cursor-unlinked", task_id: `grok-build-hook-${staleId}`, agent: "grok-build", platform: "macos",
    source: "grok_build_macos_watcher", status: "inactive", expected_generation: TASK_GENERATION,
  }]);
});

test("Cursor runner records header timestamp from manually confirmed tasks so a quick second turn is not auto-cleared", async () => {
  const id = "0000000e-0000-4000-8000-00000000000e";
  const baseMs = Date.now() - 5_000;
  let clock = 20_000;
  const posts = [];
  const publish = createGrokBuildConversationPublisher({
    readConfig: () => ({ grokBuildConversationMetadataAccessEnabled: true }),
    sourceIdentity: () => "stable",
    now: () => clock,
    readPresentations: () => new Map(),
    readViewStates: () => ({
      selectedAgentId: id,
      states: new Map([[id, { hasUnreadMessages: 0, lastUpdatedAtMs: baseMs, isArchived: 0 }]]),
    }),
    postEvent: async (event) => { posts.push(event); return true; },
  });
  // First observe a manually clicked (ui_user_ack confirmed) task on Turn 1.
  await publish({
    tasks: [{
      agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${id}`,
      source: "ui_user_ack", current_status: "confirmed", generation: TASK_GENERATION,
      updated_at: new Date(baseMs).toISOString(),
    }],
    present: true,
  });
  assert.deepEqual(posts, []);
  // Turn 2 completes 3s later on the same UUID before SQLite updates lastUpdatedAtMs: MUST NOT auto-confirm!
  clock += 3_000;
  await publish({
    tasks: [{
      agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${id}`,
      source: "grok_build_hook_stop", current_status: "waiting_confirm", generation: "8".repeat(32),
      updated_at: new Date(baseMs + 3_000).toISOString(),
    }],
    present: true,
  });
  assert.deepEqual(posts, []);
});

test("Cursor runner separates manual and delegated cursor-agent processes in the same repo regardless of input order", () => {
  const repoPath = "/Users/fixture/workspace/demo-repo";
  const manual = {
    pid: 5101,
    startIdentity: "2026-11-26T00:00:01Z",
    commandName: "/usr/local/bin/cursor-agent",
    terminalTty: "ttys004",
    cwd: repoPath,
  };
  const delegated = {
    pid: 5102,
    startIdentity: "2026-11-26T00:00:02Z",
    commandName: "/usr/local/bin/cursor-agent",
    terminalTty: "ttys008",
    cwd: repoPath,
    orchestratorAgent: "claude-code",
    delegationOrigin: "agent_executor",
  };
  const firstOrder = buildMacosGrokBuildEvents({
    now: new Date("2026-11-26T00:01:00.000Z"),
    processes: [delegated, manual],
  });
  const secondOrder = buildMacosGrokBuildEvents({
    now: new Date("2026-11-26T00:01:00.000Z"),
    processes: [manual, delegated],
  });

  const summarize = (events) => events
    .map((event) => ({
      task_id: event.task_id,
      orchestrator_agent: event.orchestrator_agent ?? null,
      delegation_origin: event.delegation_origin ?? null,
      client_surface: event.client_surface,
    }))
    .sort((left, right) => left.task_id.localeCompare(right.task_id));

  assert.equal(firstOrder.length, 2);
  assert.deepEqual(summarize(firstOrder), summarize(secondOrder));
  assert.equal(firstOrder.filter((event) => !event.orchestrator_agent).length, 1);
  const delegatedEvents = firstOrder.filter(
    (event) => event.orchestrator_agent === "claude-code" && event.delegation_origin === "agent_executor",
  );
  assert.equal(delegatedEvents.length, 1);
  assert.equal(delegatedEvents[0]?.client_surface, "unknown");
});

test("Cursor conversation publisher reads titles immediately for a newly added untitled task without waiting 15s", async () => {
  const firstId = "00000011-0000-4000-8000-000000000011";
  const secondId = "00000014-0000-4000-8000-000000000014";
  let clock = 20_000;
  let presentationReads = 0;
  const posts = [];
  const publish = createGrokBuildConversationPublisher({
    readConfig: () => ({ grokBuildConversationMetadataAccessEnabled: true }),
    sourceIdentity: () => "stable",
    now: () => clock,
    readPresentations: (ids) => {
      presentationReads += 1;
      const map = new Map();
      if (ids.includes(firstId)) map.set(firstId, { id: firstId, title: "旧对话标题" });
      if (ids.includes(secondId)) map.set(secondId, { id: secondId, title: "新对话标题" });
      return map;
    },
    readViewStates: () => ({ selectedAgentId: null, states: new Map() }),
    postEvent: async (event) => { posts.push(event); return true; },
  });
  const firstTask = {
    agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${firstId}`,
    source: "grok_build_hook_user_prompt_submit", current_status: "running", generation: TASK_GENERATION,
    updated_at: new Date().toISOString(),
  };
  await publish({ tasks: [firstTask], present: true });
  assert.equal(presentationReads, 1);
  assert.equal(posts.length, 1);

  // Two seconds later, a second brand-new untitled conversation starts: read its title immediately!
  clock += 2_000;
  const secondTask = {
    agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${secondId}`,
    source: "grok_build_hook_user_prompt_submit", current_status: "running", generation: TASK_GENERATION,
    updated_at: new Date().toISOString(),
  };
  await publish({
    tasks: [{ ...firstTask, conversation: { id: firstId, title: "旧对话标题" } }, secondTask],
    present: true,
  });
  assert.equal(presentationReads, 2);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].task_id, `grok-build-hook-${secondId}`);
  assert.deepEqual(posts[1].conversation, { id: secondId, title: "新对话标题" });
});

test("recognizes Grok Build.app main process and grok-build CLI as cursor presence", () => {
  const grokMain = {
    pid: 7001,
    startIdentity: "Mon Nov 30 19:22:00 2026",
    commandName: "/Applications/Grok Build.app/Contents/MacOS/Cursor",
    cwd: "",
  };
  const grokCli = {
    pid: 7002,
    startIdentity: "Mon Nov 30 19:23:00 2026",
    commandName: "/Applications/Grok Build.app/Contents/Resources/app/bin/grok-build",
    cwd: "",
  };
  const result = buildMacosGrokBuildPollResult({
    processes: [grokMain, grokCli],
    env: { HOME: "/Users/example" },
  });
  assert.equal(result.snapshot.classifiedProcesses.length, 2);
  assert.equal(
    result.runningEvents.some(event => event.project_id === "grok-build-application-presence" && event.client_surface === "desktop"),
    true,
  );
});

test("Grok Build marksAtMs confirms a viewed completion without requiring selectedAgentId and does not reconfirm later turns", async () => {
  const id = "00000016-0000-4000-a000-000000000016";
  const posts = [];
  let clock = 100_000;
  const nowMs = Date.now();
  let viewState = {
    hasUnreadMessages: 0,
    lastUpdatedAtMs: nowMs - 2_000,
    isArchived: 0,
    marksAtMs: nowMs,
  };
  const publish = createGrokBuildConversationPublisher({
    readConfig: () => ({ grokBuildConversationMetadataAccessEnabled: true }),
    sourceIdentity: () => "stable",
    now: () => clock,
    readPresentations: () => new Map(),
    readViewStates: () => ({ selectedAgentId: null, states: new Map([[id, viewState]]) }),
    postEvent: async (event) => { posts.push(event); return true; },
  });
  const firstTask = {
    agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${id}`,
    source: "grok_build_hook_stop", current_status: "waiting_confirm", generation: TASK_GENERATION,
    completion_id: "comp-1", updated_at: new Date(nowMs - 1_500).toISOString(),
  };
  await publish({ tasks: [firstTask], present: true });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].status, "confirmed");
  assert.equal(posts[0].source, "ui_user_ack");

  // A later completion with the same older marksAtMs must NOT be falsely confirmed.
  clock += 3_000;
  const nextTask = {
    ...firstTask,
    generation: "b".repeat(32),
    completion_id: "comp-2",
    updated_at: new Date(nowMs + 2_000).toISOString(),
  };
  await publish({ tasks: [nextTask], present: true });
  assert.equal(posts.length, 1);
});

test("Grok Build runner propagates read-receipt delivery failures to poll health while keeping stale 409 healthy", async () => {
  const id = "00000018-0000-4000-a000-000000000018";
  const nowMs = Date.now();
  const task = {
    agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${id}`,
    source: "grok_build_hook_stop", current_status: "waiting_confirm", generation: TASK_GENERATION,
    completion_id: "comp-1", updated_at: new Date(nowMs - 1_500).toISOString(),
  };
  for (const [label, receiptResponse, expectedFailed] of [
    ["stale acknowledgement 409", { ok: false, status: 409, json: async () => ({ ok: false, error: "Stale acknowledgement", code: "stale_acknowledgement" }) }, false],
    ["capacity 409", { ok: false, status: 409, json: async () => ({ ok: false, error: "Current acknowledgement capacity reached", code: "acknowledgement_capacity_reached" }) }, true],
    ["bare 409 without code", { ok: false, status: 409, json: async () => ({ ok: false }) }, true],
    ["503 server error", { ok: false, status: 503, json: async () => ({ ok: false }) }, true],
  ]) {
    let clock = 100_000;
    const runner = fixtureRunner({
      env,
      nowMs: () => clock,
      conversationSourceIdentity: () => "stable",
      collectProcesses: async () => [{ pid: 9101, startIdentity: CURSOR_START_IDENTITY,
        commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor" }],
      readConversationConfig: () => ({ grokBuildConversationMetadataAccessEnabled: true }),
      readConversationPresentations: () => new Map(),
      readConversationViewStates: () => ({
        selectedAgentId: id,
        states: new Map([[id, { hasUnreadMessages: 0, lastUpdatedAtMs: nowMs, isArchived: 0, marksAtMs: nowMs }]]),
      }),
      fetchImpl: async (_url, options = {}) => {
        if (!options.method || options.method === "GET") {
          return { ok: true, status: 200, json: async () => ({ ok: true, data: [{ project_id: "p1", project_name: "P1", tasks: [task] }] }) };
        }
        const event = JSON.parse(options.body);
        if (event.source === "ui_user_ack") return receiptResponse;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const outcome = await runner.poll();
    assert.equal(outcome.deliveryFailed, expectedFailed, label);
  }
});

test("Grok Build runner propagates archived retirement and quota upgrade delivery failures while keeping stale 409 healthy", async () => {
  const id = "00000019-0000-4000-a000-000000000019";
  const nowMs = Date.now();
  const runningTask = {
    agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${id}`,
    source: "grok_build_hook_activity", current_status: "running", generation: TASK_GENERATION,
    updated_at: new Date(nowMs - 10_000).toISOString(),
  };
  const failedTask = {
    agent: "grok-build", platform: "macos", project_id: "p1", task_id: `grok-build-hook-${id}`,
    source: "grok_build_hook_stop", current_status: "failed", generation: TASK_GENERATION,
    updated_at: new Date(nowMs - 2_000).toISOString(),
  };

  for (const [scenario, daemonTask, extraOptions, targetStatus] of [
    [
      "archived retirement",
      runningTask,
      {
        readConversationViewStates: () => ({
          selectedAgentId: null,
          states: new Map([[id, { isArchived: 1, lastUpdatedAtMs: nowMs }]]),
        }),
      },
      "inactive",
    ],
    [
      "molten quota upgrade",
      failedTask,
      {
        readConversationViewStates: () => ({ selectedAgentId: null, states: new Map() }),
        observeMoltenQuota: { observe: () => new Map([[id, { outcome: "resource_exhausted", timestampMs: nowMs }]]), reset() {} },
      },
      "rate_limit_blocked",
    ],
  ]) {
    for (const [label, response, expectedFailed] of [
      ["stale_generation 409", { ok: false, status: 409, json: async () => ({ ok: false, error: "Stale watcher reconciliation", code: "stale_generation" }) }, false],
      ["capacity 409", { ok: false, status: 409, json: async () => ({ ok: false, error: "Current task capacity reached", code: "task_capacity_reached" }) }, true],
      ["bare 409", { ok: false, status: 409, json: async () => ({ ok: false }) }, true],
      ["503", { ok: false, status: 503, json: async () => ({ ok: false }) }, true],
    ]) {
      let sentTarget = false;
      const runner = fixtureRunner({
        env,
        nowMs: () => 100_000,
        conversationSourceIdentity: () => "stable",
        collectProcesses: async () => [{ pid: 9102, startIdentity: CURSOR_START_IDENTITY,
          commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor" }],
        readConversationConfig: () => ({ grokBuildConversationMetadataAccessEnabled: true }),
        readConversationPresentations: () => new Map(),
        ...extraOptions,
        fetchImpl: async (_url, options = {}) => {
          if (!options.method || options.method === "GET") {
            return { ok: true, status: 200, json: async () => ({ ok: true, data: [{ project_id: "p1", project_name: "P1", tasks: [daemonTask] }] }) };
          }
          const event = JSON.parse(options.body);
          if (event.status === targetStatus) {
            sentTarget = true;
            return response;
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      });
      const outcome = await runner.poll();
      assert.equal(sentTarget, true, `${scenario} (${label}): expected target event POST`);
      assert.equal(outcome.deliveryFailed, expectedFailed, `${scenario} (${label})`);
    }
  }
});
