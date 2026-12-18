import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { buildDaemonApp } from "../../../daemon/dist/app.js";
import test from "node:test";
import {

  extractAntigravityAttentionStatus,
  extractAntigravityLastUserViewTimeMs as extract,
} from "../../src/macos/antigravity-enhancers.mjs";
import { createAntigravityWatcherLane } from "../../src/macos/antigravity-watcher.mjs";

function varint(value) {
  let bits = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  while (bits >= 128n) {
    bytes.push(Number(bits & 127n) | 128);
    bits >>= 7n;
  }
  return [...bytes, Number(bits)];
}

const lengthDelimited = (field, bytes) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
const scalar = (field, value) => [...varint(field * 8), ...varint(value)];
const timestamp = (seconds, nanos) => [...scalar(1, seconds), ...scalar(2, nanos)];
const view = members => lengthDelimited(15, lengthDelimited(7, members));
const wireTime = ms => Buffer.from(view(timestamp(Math.floor(ms / 1000), ms % 1000 * 1_000_000)));

test("Antigravity protobuf selects only annotations.lastUserViewTime, including timestamp defaults", () => {
  const time = timestamp(1_790_000_000, 788_618_000);
  const decoy = lengthDelimited(7, timestamp(5, 0));
  const bytes = Uint8Array.from([
    ...lengthDelimited(1, decoy), ...scalar(18, -1), 49, ...Array(8).fill(255),
    61, ...Array(4).fill(255), 67, ...decoy, 68,
    ...lengthDelimited(15, [...lengthDelimited(9, decoy), ...lengthDelimited(7, time)]),
    ...scalar(19, 42),
  ]);
  assert.equal(extract(bytes), 1_790_000_000_788);
  assert.equal(extract(Buffer.from(view([]))), 0);
  assert.equal(extract(Buffer.from(view(timestamp(-1, 999_999_999)))), -1);
  assert.equal(extract(Buffer.from(lengthDelimited(15, lengthDelimited(6, time)))), null);
});

test("Antigravity protobuf fails closed on malformed wire, duplicate evidence and out-of-range values", () => {
  const valid = view(timestamp(1, 1));
  for (const bytes of [
    [], [0], [128], [122, 3, 58, 2, 8], [122, 3, 58, 1, 8],
    [8, ...Array(9).fill(128), 2], [122, 128], [126], [127], [123, 116],
    [...valid, 49, 0], [...valid, 61, 0], [...valid, 67], [...valid, 128],
    [...valid, ...valid], lengthDelimited(15, [...lengthDelimited(7, []), ...lengthDelimited(7, [])]),
    view([...scalar(1, 0), ...scalar(1, 1)]), view(lengthDelimited(1, [])),
    view(timestamp(-62135596801n, 0)), view(timestamp(253402300800n, 0)),
    view(timestamp(1, 1_000_000_000)), view(timestamp(1, -1)),
  ]) assert.equal(extract(Uint8Array.from(bytes)), null, JSON.stringify(bytes));
  assert.equal(extract(Buffer.alloc(65_537)), null);
  assert.equal(extract("122"), null);
  const extra = lengthDelimited(5, Array(65536 - valid.length - 4).fill(0xff));
  assert.equal(extra.length + valid.length, 65536);
  assert.equal(extract(Buffer.from([...valid, ...extra])), 1000);
});

function watcherFixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-view-fixture-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dbPath = path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, "");
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, last_modified_time DATETIME, raw_summary BLOB,
    status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE', parent_conversation_id TEXT DEFAULT '',
    nesting_depth INTEGER DEFAULT 0, last_user_input_step_index INTEGER DEFAULT 0,
    not_fully_idle INTEGER DEFAULT 0, killed INTEGER DEFAULT 0, workspace_uris TEXT DEFAULT '[]',
    title TEXT DEFAULT '', preview TEXT DEFAULT 'PREVIEW_MUST_NEVER_LEAVE_SOURCE'
  )`);
  const insert = database.prepare("INSERT INTO conversation_summaries (conversation_id, last_modified_time, raw_summary) VALUES (?, ?, ?)");
  const updated = Date.now() - 60_000;
  const task = {
    source: "antigravity_watcher", project_id: "p", task_id: "viewed", agent: "antigravity", platform: "macos", client_surface: "desktop",
    current_status: "waiting_confirm", generation: "a".repeat(32), completion_id: "b".repeat(64),
    updated_at: new Date(updated).toISOString(),
  };
  const state = { tasks: [task], appOpen: false, enabled: true, titles: false, acknowledgements: [],
    processRows: [], collectedAtMs: updated, env: {}, leases: [], configReads: 0, snapshots: [], queries: [], sql: [], events: [], delays: [] };
  async function poll() {
    const controller = new AbortController();
    const lane = createAntigravityWatcherLane({
      broker: { async getSnapshot() { return { rows: [...state.processRows, ...(state.appOpen ? [{
        pid: 50, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S",
        commandName: "/synthetic/Antigravity.app/Contents/MacOS/Antigravity",
      }] : [])], collectedAtMs: state.collectedAtMs }; } },
      homeDir,
      env: state.env,
      readRuntimeConfig: async () => {
        state.configReads++;
        return { antigravityHookAccessEnabled: state.enabled, antigravityConversationMetadataAccessEnabled: state.titles };
      },
      inspectDatabase: (filename, inspect) => {
        state.snapshots.push(filename);
        return inspect({ prepare: sql => {
          state.sql.push(sql);
          if (state.failSubtreeQuery && sql.startsWith("WITH RECURSIVE")) throw new Error("subtree unavailable");
          const statement = database.prepare(sql);
          return { all: () => statement.all(), get: id => { state.queries.push(id); return statement.get(id); } };
        } });
      },
      tokenCache: { get: () => "A".repeat(43) },
      fetchImpl: async (url, { method, body, headers }) => {
        if (method !== "POST") state.leases.push([method ?? "GET", new URL(url).search, headers["X-Coding-Lights-Watcher-Lease"]]);
        if (state.daemon) {
          if (method === "POST" && body) state.events.push(JSON.parse(body));
          const response = await state.daemon.inject({ method: method ?? "GET", url: new URL(url).pathname + new URL(url).search,
            headers: { ...headers, host: "127.0.0.1" }, payload: body });
          assert.equal(response.statusCode, 200, response.body);
          return { ok: true, json: async () => response.json() };
        }
        if (method === "POST") {
          const event = JSON.parse(body);
          state.events.push(event);
          if (state.postHandler) return state.postHandler(event);
          return event.task_id === "viewed"
            ? { ok: false, status: 409, json: async () => ({ ok: false, error: "Stale acknowledgement", code: "stale_acknowledgement" }) }
            : { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        const projects = [...new Set(state.tasks.map(task => task.project_id))]
          .map(project_id => ({ project_id, tasks: state.tasks.filter(task => task.project_id === project_id) }));
        return { ok: true, json: async () => ({ ok: true, data: projects, acknowledged_completions: state.acknowledgements }) };
      },
      pause: async delay => {
        state.delays.push(delay);
        controller.abort();
      },
    });
    await lane.start({ signal: controller.signal });
  }
  return { state, task, updated, dbPath, homeDir, database, insert, poll };
}

test("Antigravity watch acknowledgement uses exact SQLite row, current times and generation", async t => {
  const { state, task, updated, dbPath, insert, poll } = watcherFixture(t);
  const rows = [
    ["viewed", updated, updated - 500],
    ["second", null, updated],
    ["old-completion", updated - 1000, updated - 501],
    ["old-modification", updated + 1, updated - 500],
    ["future", updated, Date.now() + 60_000],
    ["oversized", updated, Buffer.alloc(65537)],
    ["malformed", updated, Buffer.from([122, 128])],
    ["waiting", updated, updated],
    ["terminal", updated, updated],
    ["wrong-host", updated, updated],
    ["bad-generation", updated, updated],
    ["bad-time", updated, updated],
  ];
  for (const [id, modified, value] of rows) {
    const sqlTime = modified === null ? null
      : new Date(modified).toISOString().replace("T", " ").replace("Z", "618+00:00");
    insert.run(id, sqlTime, typeof value === "number" ? wireTime(value) : value);
  }
  state.tasks = [
    task,
    { ...task, task_id: "second", current_status: "SUCCESS", generation: "c".repeat(32), completion_id: undefined },
    ...rows.slice(2, 7).map(([task_id]) => ({ ...task, task_id })),
    { ...task, task_id: "missing" },
    { ...task, task_id: "waiting", current_status: "waiting_input" },
    { ...task, task_id: "terminal", terminal_tty: "ttys007" },
    { ...task, task_id: "bad-generation", generation: "invalid" },
    { ...task, task_id: "bad-time", updated_at: "invalid" },
  ];
  await poll();
  assert.deepEqual(state.snapshots, [dbPath]);
  assert.deepEqual(state.queries, [...rows.slice(0, 7).map(([id]) => id), "missing"]);
  assert.deepEqual(state.events, [
    { project_id: "p", task_id: "viewed", agent: "antigravity", platform: "macos",
      status: "confirmed", source: "ui_user_ack", expected_generation: task.generation, completion_id: task.completion_id },
    { project_id: "p", task_id: "second", agent: "antigravity", platform: "macos",
      status: "confirmed", source: "ui_user_ack", expected_generation: "c".repeat(32) },
  ]);
  assert.deepEqual(state.delays, [5000], "a rejected CAS must not prevent the next task or trigger failure backoff");
});

test("Antigravity SQLite watch restores the same project and completion after daemon restart, then confirms its exact view", async t => {
  const { state, updated, homeDir, database, insert, poll } = watcherFixture(t);
  let daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  const root = path.join(homeDir, "Restart workspace");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, ".coding-light.json"), '{"project_id":"restart-workspace","project_name":"Restart Workspace"}');
  const id = "restart-conversation";
  const modified = new Date(updated).toISOString().replace("T", " ").replace("Z", "");
  state.titles = true;
  insert.run(id, modified, wireTime(updated - 5000));
  database.prepare("UPDATE conversation_summaries SET workspace_uris = ?, title = ? WHERE conversation_id = ?")
    .run(JSON.stringify([pathToFileURL(root).href]), "Restart workspace conversation", id);
  const snapshot = async () => (await daemon.inject({ url: "/projects",
    headers: { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` } })).json();
  const current = async () => (await snapshot()).data.find(project => project.project_id === "restart-workspace")?.tasks[0];
  await poll();
  const first = await current();
  assert.equal(first?.current_status, "waiting_confirm");
  assert.equal(first.updated_at, new Date(updated).toISOString(), "timezone-less SQLite modification time is UTC");
  assert.equal(first.conversation, undefined);
  await poll();
  assert.deepEqual((await current()).conversation, { id, title: "Restart workspace conversation" });
  assert.equal((await current()).generation, first.generation);
  assert.match(first.completion_id, /^[a-f0-9]{64}$/u);
  await daemon.close();
  daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  state.daemon = daemon;
  await poll();
  const restored = await current();
  assert.equal(restored.current_color, "yellow");
  assert.equal(restored.completion_id, first.completion_id);
  assert.notEqual(restored.generation, first.generation);
  database.prepare("UPDATE conversation_summaries SET raw_summary = ? WHERE conversation_id = ?").run(wireTime(updated + 1000), id);
  await poll();
  assert.equal((await current()).current_status, "confirmed");
  assert.equal((await snapshot()).acknowledged_completions[0]?.completion_id, first.completion_id);
});

for (const childFirst of [false, true]) {
  test(`cold daemon restores two projects and reconciles a Codex worker (child first: ${childFirst})`, async t => {
    const { state, homeDir, database, poll } = watcherFixture(t);
    const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
    t.after(async () => { await daemon.close(); });
    state.daemon = daemon;
    state.appOpen = true;
    const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
    const snapshot = async (leased = false) => (await daemon.inject({ url: "/projects?renew=0",
      headers: leased ? { ...headers, "X-Coding-Lights-Watcher-Lease": "codex-macos" } : headers })).json();
    const post = (payload) => daemon.inject({ method: "POST", url: "/event", headers, payload });
    const now = Date.now();
    let clock = now;
    t.mock.method(Date, "now", () => clock);
    assert.deepEqual((await snapshot()).data, []);
    const addRoot = (project, id, status, busy) => {
      const root = path.join(homeDir, project);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, ".coding-light.json"), JSON.stringify({ project_id: project, project_name: project }));
      database.prepare(`INSERT INTO conversation_summaries
        (conversation_id, last_modified_time, raw_summary, workspace_uris, status, not_fully_idle)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, new Date(clock).toISOString(), wireTime(clock),
        JSON.stringify([pathToFileURL(root).href]), status, busy);
    };
    const worker = { task_id: "codex-cli-process-42-0123456789abcdef", project_id: "sample_data", project_name: "sample_data",
      agent: "codex-desktop", source: "codex-cli-adapter", platform: "macos", status: "idle",
      cwd: fs.realpathSync(homeDir) + "/sample_data", orchestrator_agent: "antigravity", delegation_origin: "agent_executor" };
    const visible = async () => {
      const tasks = (await snapshot()).data.flatMap(p => p.tasks);
      assert(tasks.every(task => task.agent === "antigravity"), "bare CLI process must never create a Codex group");
      return tasks.filter(task => task.project_id !== "antigravity-app");
    };
    if (childFirst) {
      assert.equal((await post(worker)).statusCode, 200);
      assert.deepEqual(await visible(), []);
    }
    addRoot("sample_notes", "shi-parent", "CASCADE_RUN_STATUS_RUNNING", 0);
    await poll();
    const [shi] = await visible();
    assert.equal(shi.project_id, "sample_notes");
    assert.equal(shi.current_status, "running");
    assert.equal(shi.delegated_agents, undefined);
    addRoot("sample_data", "cite-parent", "CASCADE_RUN_STATUS_IDLE", 1);
    await poll();
    if (!childFirst) {
      assert.equal((await visible()).length, 1, "stale IDLE+not_fully_idle without active child or delegation must not fake running");
      assert.equal((await post(worker)).statusCode, 200);
      await poll();
    }
    const checkParents = async (expectBadge) => {
      const parents = await visible();
      assert.equal(parents.length, 2);
      for (const task of parents) {
        assert.equal(task.current_status, "running");
        assert.deepEqual(task.delegated_agents, expectBadge && task.task_id === "cite-parent" ? ["codex-desktop"] : undefined);
      }
      assert.equal(parents.find(task => task.task_id === "cite-parent")?.project_id, "sample_data");
    };
    await checkParents(true);
    const created = state.events.filter(e => e.status === "running");
    assert.deepEqual(created.map(e => [e.project_id, e.project_name, e.cwd, e.expected_generation]), [
      ["sample_notes", "sample_notes", fs.realpathSync(path.join(homeDir, "sample_notes")), undefined],
      ["sample_data", "sample_data", fs.realpathSync(path.join(homeDir, "sample_data")), undefined],
    ]);
    assert.equal((await post(created[1])).statusCode, 409, "create-only events cannot update a live generation");
    clock += 65_000;
    await poll();
    await checkParents(true);
    const retireWorker = async () => {
      const child = (await snapshot(true)).data.flatMap(p => p.tasks).find(task => task.task_id === worker.task_id);
      assert.match(child.generation, /^[a-f0-9]{32}$/u);
      assert.equal((await post({ ...worker, status: "inactive", expected_generation: child.generation })).statusCode, 200);
    };
    await retireWorker();
    await poll();
    await checkParents(false);

    // Both orders must stay unbound once two same-project parents are visible.
    if (childFirst) assert.equal((await post(worker)).statusCode, 200);
    addRoot("sample_data", "second-cite-parent", "CASCADE_RUN_STATUS_RUNNING", 0);
    await poll();
    if (!childFirst) assert.equal((await post(worker)).statusCode, 200);
    const ambiguous = await visible();
    assert.equal(ambiguous.length, 3);
    assert(ambiguous.every(task => task.current_status === "running" && task.delegated_agents === undefined));
    await retireWorker();
    // A read and fully settled DB row can finally close the original parent.
    database.prepare(`UPDATE conversation_summaries SET not_fully_idle=0, last_modified_time=?, raw_summary=?
      WHERE conversation_id='cite-parent'`).run(new Date(clock).toISOString(), wireTime(clock));
    await poll();
    assert.equal((await visible()).find(task => task.task_id === "cite-parent")?.current_status, "idle");
  });
}

test("optional SQLite recovery failures leave the process and Hook monitoring lease healthy", async t => {
  const { state, database, dbPath, poll } = watcherFixture(t);
  let daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  const leases = async () => (await daemon.inject({ url: "/projects",
    headers: { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` } })).json().watcher_leases;
  fs.renameSync(dbPath, dbPath + ".unavailable");
  await poll();
  assert.deepEqual(await leases(), ["antigravity-macos"]);
  state.enabled = false;
  await poll();
  assert.deepEqual(await leases(), ["antigravity-macos"]);
  await daemon.close();
  daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  state.daemon = daemon;
  state.enabled = true;
  fs.renameSync(dbPath + ".unavailable", dbPath);
  await poll();
  assert.deepEqual(await leases(), ["antigravity-macos"]);
  await daemon.close();
  daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  state.daemon = daemon;
  database.exec("ALTER TABLE conversation_summaries DROP COLUMN not_fully_idle");
  await poll();
  assert.deepEqual(await leases(), ["antigravity-macos"], "an incompatible recovery schema cannot invalidate process presence");
});

test("Antigravity watch reads view evidence only with opt-in, pending completion and a safe bounded source", async t => {
  const { state, task, dbPath, poll } = watcherFixture(t);
  state.tasks = [{ ...task, current_status: "waiting_approval" }];
  await poll();
  assert.equal(state.snapshots.length, 0);
  state.tasks = [task];
  state.enabled = false;
  await poll();
  assert.equal(state.configReads, 2);
  state.enabled = true;
  fs.symlinkSync(dbPath, dbPath + "-wal");
  await poll();
  fs.unlinkSync(dbPath + "-wal");
  assert.equal(state.snapshots.length, 0);
  state.tasks = Array.from({ length: 40 }, (_, index) => ({ ...task, task_id: String(index) }));
  await poll();
  assert.deepEqual(state.queries, state.tasks.slice(0, 32).map(task => task.task_id));
  assert.deepEqual(state.events, []);
});

test("Antigravity backfills only bounded, unread, non-archived top-level conversations and uses native workspace identity", async t => {
  const { state, task, updated, homeDir, database, poll } = watcherFixture(t);
  const titleRoot = path.join(homeDir, "Example space");
  const unconfiguredRoot = path.join(homeDir, "Unconfigured");
  const supportDir = path.join(homeDir, "Library", "Application Support", "CodingLights");
  for (const directory of [titleRoot, unconfiguredRoot, supportDir]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(titleRoot, ".coding-light.json"), '{"project_id":"fixture-native-id","project_name":"Fixture Native Name"}');
  fs.symlinkSync(supportDir, path.join(homeDir, "support-alias"));
  const row = database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, parent_conversation_id, nesting_depth,
      last_user_input_step_index, not_fully_idle, killed, workspace_uris)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const modified = new Date(updated).toISOString();
  const oldView = wireTime(updated - 5000);
  const insert = (id, workspace = [], {raw = oldView, status = "CASCADE_RUN_STATUS_IDLE", parent = "", depth = 0,
    step = 0, busy = 0, killed = 0, time = modified} = {}) => {
    row.run(id, time, raw, status, parent, depth, step, busy, killed, JSON.stringify(workspace));
  };
  const linkedUri = pathToFileURL(titleRoot).href;
  insert("linked", [linkedUri, linkedUri + "/"]);
  insert("hashed", [pathToFileURL(unconfiguredRoot).href]);
  insert("multi", [linkedUri, pathToFileURL(unconfiguredRoot).href]);
  insert("home", [pathToFileURL(homeDir).href]);
  insert("private", [pathToFileURL(path.join(homeDir, "support-alias")).href]);
  insert("remote", ["file://remote/tmp"]);
  insert("running");
  insert("already-pending");
  insert("acknowledged");
  insert("child", [], { parent: "linked" });
  insert("nested", [], { depth: 1 });
  insert("uninitiated", [], { step: -1 });
  insert("busy", [], { busy: 1 });
  insert("canceled", [], { killed: 1 });
  insert("not-idle", [], { status: "CASCADE_RUN_STATUS_RUNNING" });
  insert("already-viewed", [], { raw: wireTime(updated - 500) });
  insert("missing-view", [], { raw: Buffer.from(lengthDelimited(15, [])) });
  insert("malformed", [], { raw: Buffer.from([122, 128]) });
  insert("oversized", [], { raw: Buffer.alloc(65537) });
  insert("archived", [], { raw: Buffer.from(lengthDelimited(15,
    [...scalar(4, 1), ...lengthDelimited(7, timestamp(Math.floor(updated / 1000) - 6, 0))])) });
  const completionId = createHash("sha256").update(`antigravity-unread:acknowledged:${modified}`).digest("hex");
  state.acknowledgements = [{ task_id: "acknowledged", agent: "antigravity", platform: "macos", completion_id: completionId }];
  state.tasks = [{ ...task, task_id: "running", current_status: "running" }, { ...task, task_id: "already-pending" }];
  await poll();
  assert.equal(state.events.length, 0, "closed app must not backfill");
  state.appOpen = true;
  state.enabled = false;
  const unread = () => state.events.filter(event => event.source === "antigravity_desktop_unread");
  await poll();
  assert.deepEqual(unread(), []);
  state.enabled = true;
  await poll();
  const events = new Map(unread().map(event => [event.task_id, event]));
  assert.deepEqual([...events.keys()].sort(), ["hashed", "home", "linked", "multi", "private", "remote", "running"]);
  assert.equal(events.get("linked").project_id, "fixture-native-id");
  assert.equal(events.get("linked").project_name, "Fixture Native Name");
  const cwd = fs.realpathSync(unconfiguredRoot).normalize("NFC");
  assert.equal(events.get("hashed").project_id, "project-" + createHash("sha256")
    .update(`coding-lights/project-id/v1\0posix\0${cwd}`).digest("hex").slice(0, 32));
  assert.equal(events.get("hashed").cwd, cwd);
  for (const id of ["home", "multi", "private", "remote"]) {
    assert.equal(events.get(id).project_id, "antigravity-unlinked");
    assert.equal(events.get(id).project_name, "未关联项目");
    assert.equal(events.get(id).cwd, "");
  }
  assert(state.sql.some(sql => /ORDER BY last_modified_time DESC LIMIT 32/u.test(sql)));
  assert(state.sql.every(sql => !/\b(?:title|preview)\b/u.test(sql)));
  state.events.length = 0;
  database.prepare("UPDATE conversation_summaries SET last_modified_time = ? WHERE conversation_id = ?")
    .run(new Date(updated + 1000).toISOString(), "acknowledged");
  await poll();
  assert.notEqual(unread().find(event => event.task_id === "acknowledged").completion_id, completionId);
});

test("workspace resolution excludes the configured support directory for either environment override", async t => {
  const { state, homeDir, updated, insert, database, poll } = watcherFixture(t);
  const support = path.join(homeDir, "custom-support");
  fs.mkdirSync(support);
  insert.run("custom", new Date(updated).toISOString(), wireTime(updated - 1000));
  database.prepare("UPDATE conversation_summaries SET workspace_uris = ?").run(JSON.stringify([pathToFileURL(support).href]));
  state.appOpen = true;
  for (const env of [
    { CODING_LIGHT_APP_SUPPORT_DIR: support },
    { CODING_LIGHT_SUPPORT_DIR: support, CODING_LIGHT_APP_SUPPORT_DIR: path.join(homeDir, "other-support") },
  ]) {
    state.env = env;
    state.events.length = 0;
    await poll();
    assert.equal(state.events.find(event => event.task_id === "custom")?.project_id, "antigravity-unlinked");
  }
});

test("running desktop reconciliation uses only settled exact rows and stops renewing the lease on quit", async t => {
  const { state, task, updated, insert, database, poll } = watcherFixture(t);
  state.appOpen = true;
  state.tasks = [];
  for (const [id, modified, viewed, taskTime] of [
    ["unread", updated - 2000, updated - 2501, updated],
    ["viewed-exact", updated - 2000, updated - 2500, updated],
    ["newer-turn", updated - 2001, updated - 2001, updated],
    ["busy", Date.now() - 4000, updated, Date.now() - 4000],
    ["recent", updated, updated, Date.now() + 1000],
  ]) {
    state.tasks.push({ ...task, task_id: id, current_status: "running", updated_at: new Date(taskTime).toISOString() });
    insert.run(id, new Date(modified).toISOString(), wireTime(viewed));
  }
  database.exec("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id='busy'");
  state.tasks.push(
    { ...task, task_id: "missing-fresh", current_status: "running", updated_at: new Date(Date.now() - 5_000).toISOString() },
    { ...task, task_id: "missing-old", current_status: "running", updated_at: new Date(Date.now() - 35_000).toISOString() },
  );
  // The exact running rows also need reconciliation outside the recent 32.
  for (let i = 0; i < 32; i++) insert.run(`read-${i}`, new Date(updated + 1).toISOString(), wireTime(updated + 1));
  await poll();
  assert.deepEqual(state.events.filter(e => e.project_id !== "antigravity-app").map(e =>
    [e.task_id, e.status, e.source, e.expected_generation]), [
    ["missing-old", "inactive", "antigravity_watcher", task.generation],
    ["viewed-exact", "idle", "antigravity_watcher", task.generation],
    ["unread", "waiting_confirm", "antigravity_desktop_unread", task.generation],
  ]);
  state.appOpen = false;
  state.tasks = [];
  await poll();
  assert.deepEqual(state.leases, [["GET", "", "antigravity-macos"], ["GET", "", undefined]]);
});

test("quiet time cannot settle an incompletely idle task even without a live descendant", async t => {
  const { state, task, database, insert, poll } = watcherFixture(t);
  const old = Date.now() - 65_000;
  state.appOpen = true;
  state.tasks = [];
  for (const [id, taskTime, modified, raw] of [
    ["timer", old, old, Buffer.alloc(0)],
    ["child-running", old, old, Buffer.alloc(0)],
    ["new-row", old, Date.now(), Buffer.alloc(0)],
    ["old-snapshot", old, old - 3000, Buffer.alloc(0)],
    ["bad-time", old, null, Buffer.alloc(0)],
    ["waiting-step", old, old, Buffer.from(lengthDelimited(8, []))],
  ]) {
    state.tasks.push({ ...task, task_id: id, current_status: "running", updated_at: new Date(taskTime).toISOString() });
    insert.run(id, modified && new Date(modified).toISOString(), raw);
  }
  database.exec("UPDATE conversation_summaries SET not_fully_idle=1");
  database.exec(`INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, killed) VALUES
    ('child', 'child-running', 'CASCADE_RUN_STATUS_IDLE', 0),
    ('deep', 'child', 'CASCADE_RUN_STATUS_RUNNING', 0),
    ('cancelled', 'timer', 'CASCADE_RUN_STATUS_RUNNING', 1)`);
  state.failSubtreeQuery = true;
  await poll();
  assert.deepEqual(state.events.filter(e => e.project_id === task.project_id), []);
  state.failSubtreeQuery = false;
  await poll();
  assert.deepEqual(state.events.filter(e => e.project_id === task.project_id), []);
});

test("Stop yellow disappears on the exact headless row and a real turn survives an old watcher generation", async t => {
  const { state, updated, database, dbPath, insert, poll } = watcherFixture(t);
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
  const snapshot = async () => (await daemon.inject({ url: "/projects", headers })).json();
  const post = payload => daemon.inject({ method: "POST", url: "/event", headers, payload });
  const base = { project_id: "phantom-fixture", task_id: "same-conversation", agent: "antigravity", platform: "macos" };
  const stop = { ...base, source: "antigravity_hook_stop", status: "waiting_confirm", client_surface: "desktop",
    antigravity_user_initiated: true, antigravity_execution_num: 1, timestamp: new Date(updated).toISOString() };
  assert.equal((await post(stop)).statusCode, 200);
  const yellow = (await snapshot()).data[0].tasks[0];
  assert.equal(yellow.current_color, "yellow");
  assert.equal(yellow.current_status, "waiting_confirm");
  const noView = Buffer.from(lengthDelimited(15, []));
  insert.run(base.task_id, stop.timestamp, noView);
  database.prepare("UPDATE conversation_summaries SET last_user_input_step_index=-1 WHERE conversation_id=?").run(base.task_id);
  fs.renameSync(dbPath, dbPath + ".unavailable");
  await poll();
  assert.deepEqual((await snapshot()).data[0].tasks[0], yellow);
  fs.renameSync(dbPath + ".unavailable", dbPath);
  await poll();
  assert.deepEqual((await snapshot()).data, []);
  assert.deepEqual((await snapshot()).acknowledged_completions, []);

  const real = { ...stop, source: "antigravity_hook_pre_invocation", status: "running",
    antigravity_execution_num: undefined, timestamp: new Date(updated + 1000).toISOString() };
  database.prepare("UPDATE conversation_summaries SET last_user_input_step_index=0 WHERE conversation_id=?").run(base.task_id);
  assert.equal((await post(real)).statusCode, 200);
  const next = (await snapshot()).data[0].tasks[0];
  assert.notEqual(next.generation, yellow.generation);
  assert.equal(next.current_status, "running");
  assert.equal((await post({ ...base, status: "inactive", source: "antigravity_watcher",
    expected_generation: yellow.generation })).statusCode, 409);
  assert.equal((await post({ ...stop, antigravity_execution_num: 2, timestamp: new Date(updated + 2000).toISOString() })).statusCode, 200);
  const realYellow = (await snapshot()).data[0].tasks[0];
  await poll();
  assert.equal(realYellow.current_status, "waiting_confirm");
  assert.deepEqual((await snapshot()).data[0].tasks[0], realYellow);
});

test("terminal retirement uses fresh process evidence and the daemon's exact surface, TTY and generation", async t => {
  const { state, updated, poll } = watcherFixture(t);
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
  const snapshot = async () => (await daemon.inject({ url: "/projects", headers })).json();
  const post = payload => daemon.inject({ method: "POST", url: "/event", headers, payload });
  const base = { project_id: "terminal-fixture", task_id: "terminal-conversation", agent: "antigravity", platform: "macos" };
  const terminal = { client_surface: "terminal", terminal_tty: "ttys007" };
  const stop = { ...base, ...terminal, source: "antigravity_hook_stop", status: "waiting_confirm",
    antigravity_user_initiated: true, antigravity_execution_num: 1, timestamp: new Date(updated).toISOString() };
  assert.equal((await post(stop)).statusCode, 200);
  const yellow = (await snapshot()).data[0].tasks[0];
  assert.equal(yellow.current_color, "yellow");
  await poll(); // collection predates this task
  assert.deepEqual((await snapshot()).data[0].tasks[0], yellow);
  const inactive = { ...base, ...terminal, source: "antigravity_watcher", status: "inactive", expected_generation: yellow.generation };
  for (const invalid of [{ expected_generation: "0".repeat(32) }, { terminal_tty: "ttys008" },
    { client_surface: undefined, terminal_tty: undefined }]) {
    assert.equal((await post({ ...inactive, ...invalid })).statusCode, 409);
  }
  state.collectedAtMs = Date.parse(yellow.updated_at) + 1;
  const live = { commandName: "/fixture/bin/agy", terminalTty: "/dev/ttys007", state: "S" };
  state.processRows = [live];
  await poll();
  assert.deepEqual((await snapshot()).data[0].tasks[0], yellow);
  state.processRows = [{ ...live, state: "Z" }, { ...live, terminalTty: "ttys008" }, { ...live, commandName: "/bin/sh" }];
  await poll();
  assert.deepEqual((await snapshot()).data, []);
  assert.deepEqual((await snapshot()).acknowledged_completions, []);
  assert.deepEqual(state.queries, []);
});

test("headless retirement requires a settled, parsed exact row and a numeric negative input index", async t => {
  const { state, task, updated, database, insert, poll } = watcherFixture(t);
  const noView = Buffer.from(lengthDelimited(15, []));
  state.tasks = [];
  state.appOpen = true;
  for (const status of ["waiting_confirm", "running", "idle"]) {
    for (const [kind, raw, step, busy] of [
      ["headless", noView, -1, 0], ["real", noView, 0, 0], ["null-index", noView, null, 0],
      ["text-index", noView, "unavailable", 0], ["busy", noView, -1, 1], ["active", noView, -1, 0],
      ["malformed", Buffer.from([122, 128]), -1, 0], ["malformed-step", Buffer.from(scalar(8, 1)), -1, 0],
      ["oversized", Buffer.alloc(65537), -1, 0],
      ["input", Buffer.from(scalar(32, 1)), -1, 0],
      ["approval", Buffer.from(lengthDelimited(8, lengthDelimited(1, lengthDelimited(56, lengthDelimited(21, []))))), -1, 0],
      ["viewed", wireTime(updated - 60_000), -1, 0],
    ]) {
      const id = `${status}-${kind}`;
      insert.run(id, new Date(updated).toISOString(), raw);
      database.prepare("UPDATE conversation_summaries SET last_user_input_step_index=?, not_fully_idle=?, status=? WHERE conversation_id=?")
        .run(step, busy, kind === "active" ? "CASCADE_RUN_STATUS_RUNNING" : "CASCADE_RUN_STATUS_IDLE", id);
      state.tasks.push({ ...task, task_id: id, current_status: status });
    }
    // Stay within the per-poll batch so every negative control is actually checked.
    state.events.length = 0;
    await poll();
    assert.deepEqual(state.events.filter(e => e.status === "inactive").map(e => [e.task_id, e.expected_generation]),
      [[`${status}-headless`, task.generation]]);
    state.tasks = [];
  }
  database.exec("ALTER TABLE conversation_summaries DROP COLUMN last_user_input_step_index");
  state.tasks = ["running", "idle", "waiting_confirm"].map(current_status =>
    ({ ...task, current_status, task_id: `${current_status}-headless` }));
  state.events.length = 0;
  await poll();
  assert.deepEqual(state.events.filter(e => e.status === "inactive"), []);
});

test("child permission or question takes precedence over retiring its idle, negative-index root", async t => {
  const { state, task, database, updated, insert, poll } = watcherFixture(t);
  state.appOpen = true;
  insert.run(task.task_id, new Date(updated).toISOString(), Buffer.from(lengthDelimited(15, [])));
  insert.run("child", new Date(updated).toISOString(), Buffer.from(scalar(32, 1)));
  database.exec("UPDATE conversation_summaries SET last_user_input_step_index=-1");
  database.prepare("UPDATE conversation_summaries SET parent_conversation_id=?, nesting_depth=1, status='CASCADE_RUN_STATUS_WAITING' WHERE conversation_id='child'").run(task.task_id);
  const approval = Buffer.from(lengthDelimited(8, lengthDelimited(1, lengthDelimited(56, lengthDelimited(21, [])))));
  for (const expected of ["waiting_input", "waiting_approval"]) {
    if (expected === "waiting_approval") database.prepare("UPDATE conversation_summaries SET raw_summary=? WHERE conversation_id='child'").run(approval);
    state.events.length = 0;
    await poll();
    assert.deepEqual(state.events.filter(e => e.project_id === task.project_id).map(e => [e.task_id, e.status]),
      [[task.task_id, expected]]);
  }
  state.appOpen = false;
  state.events.length = 0;
  await poll();
  assert.deepEqual(state.events, [], "active descendants also veto retirement when desktop backfill is offline");
});

test("Antigravity sends title changes and revocations separately from viewing and archive retirement", async t => {
  const { state, task, updated, database, insert, poll } = watcherFixture(t);
  const modified = new Date(updated).toISOString();
  const setTitle = database.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?");
  insert.run("named", modified, wireTime(updated - 5000));
  setTitle.run("  Cafe\u0301\n" + "💡".repeat(100), "named");
  state.titles = true;
  const named = { ...task, task_id: "named", current_status: "idle" };
  state.tasks = [named];
  // Keep the row out of backfill to isolate the title publication.
  database.exec("UPDATE conversation_summaries SET last_user_input_step_index = -1");
  await poll();
  const metadata = () => state.events.filter(event => event.source === "antigravity_metadata");
  const title = metadata()[0].conversation.title;
  assert.equal(title, "Café " + "💡".repeat(61));
  assert.equal(metadata()[0].expected_generation, task.generation);
  assert(state.sql.every(sql => !/\bpreview\b/u.test(sql)));
  state.tasks = [{ ...named, conversation: { id: "named", title } }];
  await poll();
  assert.equal(metadata().length, 1);
  state.enabled = false;
  const snapshotCount = state.snapshots.length;
  await poll();
  assert.equal(state.snapshots.length, snapshotCount);
  assert.equal(metadata().at(-1).conversation, null);

  state.enabled = true;
  state.titles = false;
  state.events.length = 0;
  const unread = { ...task, source: "antigravity_desktop_unread", task_id: "pending" };
  state.tasks = [unread];
  insert.run("pending", modified, Buffer.from(lengthDelimited(15, scalar(4, 1))));
  await poll();
  assert.deepEqual(state.events.find(event => event.task_id === "pending"), {
    project_id: unread.project_id, task_id: unread.task_id, agent: "antigravity", platform: "macos",
    source: "antigravity_desktop_unread", status: "inactive", expected_generation: unread.generation,
  });
});

test("Antigravity protobuf extracts structural waiting_steps and open_card_count without decoding strings", () => {
  const waitingStep = (stepType, interactionFields = []) => lengthDelimited(8, lengthDelimited(1, [
    ...scalar(1, stepType),
    ...(interactionFields.length ? lengthDelimited(56, interactionFields.flatMap(f => lengthDelimited(f, []))) : []),
  ]));
  assert.equal(extractAntigravityAttentionStatus(Buffer.from(waitingStep(132, [21]))), "waiting_approval");
  assert.equal(extractAntigravityAttentionStatus(Buffer.from(waitingStep(138, []))), "waiting_input");
  assert.equal(extractAntigravityAttentionStatus(Buffer.from(waitingStep(132, [20]))), "waiting_input");
  assert.equal(extractAntigravityAttentionStatus(Buffer.from(waitingStep(132, [22]))), "waiting_input");
  assert.equal(extractAntigravityAttentionStatus(Buffer.from(waitingStep(99, []))), null);
  assert.equal(extractAntigravityAttentionStatus(Buffer.from(scalar(32, 1))), "waiting_input");
  assert.equal(extractAntigravityAttentionStatus(Buffer.from(scalar(32, 0))), null);
  assert.equal(extractAntigravityAttentionStatus(Buffer.from([
    ...scalar(32, 1),
    ...waitingStep(132, [3]),
  ])), "waiting_approval");
});

test("Antigravity watcher reconciles child subagent approvals, open feedback cards, resolved states and deleted confirmed rows", async t => {
  const { state, updated, homeDir, database, poll } = watcherFixture(t);
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  const rootDir = path.join(homeDir, "Attention workspace");
  fs.mkdirSync(rootDir);
  fs.writeFileSync(path.join(rootDir, ".coding-light.json"), '{"project_id":"attention-workspace","project_name":"Attention Workspace"}');
  const workspaceJson = JSON.stringify([pathToFileURL(rootDir).href]);
  const rootId = "root-attention-conv";
  const childId = "child-subagent-conv";
  const deletedId = "deleted-confirmed-conv";
  const modified = new Date(updated).toISOString();
  const waitingStepPerm = lengthDelimited(8, lengthDelimited(1, [...scalar(1, 132), ...lengthDelimited(56, lengthDelimited(21, []))]));
  const viewedSummary = view(timestamp(Math.floor((updated - 5000) / 1000), 0));

  const postDaemon = (payload) => daemon.inject({
    method: "POST", url: "/event",
    headers: { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` },
    payload,
  });
  const snapshot = async () => (await daemon.inject({
    url: "/projects", headers: { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` },
  })).json();
  const findTask = async (projectId, taskId) => (await snapshot()).data
    .find(p => p.project_id === projectId)?.tasks.find(item => item.task_id === taskId);

  // Seed a settled confirmed unlinked task whose row was deleted from SQLite,
  // a running unlinked task whose row was deleted >30s ago, and an automation running task (step=-1) that settled idle.
  const deletedRunningId = "deleted-running-conv";
  const killedRunningId = "killed-running-conv";
  const settledAutomationId = "settled-automation-conv";
  await postDaemon({
    agent: "antigravity", project_id: "antigravity-unlinked", project_name: "未关联项目",
    task_id: deletedId, platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_stop", status: "waiting_confirm",
    timestamp: new Date(updated - 10_000).toISOString(),
  });
  const pendingDeleted = await findTask("antigravity-unlinked", deletedId);
  await postDaemon({
    agent: "antigravity", project_id: "antigravity-unlinked", task_id: deletedId,
    platform: "macos", source: "ui_user_ack", status: "confirmed",
    expected_generation: pendingDeleted.generation,
  });
  await postDaemon({
    agent: "antigravity", project_id: "antigravity-unlinked", project_name: "未关联项目",
    task_id: deletedRunningId, platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_pre_invocation", status: "running",
    timestamp: new Date().toISOString(),
  });
  await postDaemon({
    agent: "antigravity", project_id: "antigravity-unlinked", project_name: "未关联项目",
    task_id: killedRunningId, platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_pre_invocation", status: "running",
    timestamp: new Date().toISOString(),
  });
  await postDaemon({
    agent: "antigravity", project_id: "antigravity-unlinked", project_name: "未关联项目",
    task_id: settledAutomationId, platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_pre_invocation", status: "running",
    timestamp: new Date().toISOString(),
  });

  // Backfill root conversation via child subagent waiting on permission.
  const insertFull = database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, parent_conversation_id, nesting_depth,
      last_user_input_step_index, not_fully_idle, killed, workspace_uris)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertFull.run(rootId, modified, Buffer.from(viewedSummary), "CASCADE_RUN_STATUS_RUNNING", "", 0, 1, 1, 0, workspaceJson);
  insertFull.run(childId, modified, Buffer.from(waitingStepPerm), "CASCADE_RUN_STATUS_WAITING", rootId, 1, -1, 1, 0, workspaceJson);
  const nowIso = new Date().toISOString();
  insertFull.run(killedRunningId, nowIso, wireTime(Date.now()), "CASCADE_RUN_STATUS_IDLE", "", 0, -1, 0, 1, "[]");
  insertFull.run(settledAutomationId, nowIso, wireTime(Date.now()), "CASCADE_RUN_STATUS_IDLE", "", 0, -1, 0, 0, "[]");

  await new Promise(resolve => setTimeout(resolve, 3100));
  await poll();
  assert.equal(await findTask("antigravity-unlinked", deletedId), undefined, "deleted confirmed task must retire");
  assert.equal((await findTask("antigravity-unlinked", deletedRunningId))?.current_status, "running", "deleted running task keeps 30s grace");
  assert.equal(await findTask("antigravity-unlinked", killedRunningId), undefined, "killed running task must retire");
  assert.equal((await findTask("antigravity-unlinked", settledAutomationId))?.current_status, "idle", "settled step=-1 task reconciles to idle");
  const waitingApproval = await findTask("attention-workspace", rootId);
  assert.equal(waitingApproval?.current_status, "waiting_approval");
  assert.equal(waitingApproval?.current_color, "yellow");

  // Clear child permission while root continues running -> resumes green running.
  database.prepare("UPDATE conversation_summaries SET raw_summary = ?, status = ? WHERE conversation_id = ?")
    .run(Buffer.from([]), "CASCADE_RUN_STATUS_RUNNING", childId);
  await poll();
  assert.equal((await findTask("attention-workspace", rootId))?.current_status, "running");

  // Root opens a feedback card (open_card_count = 1) -> yellow waiting_input.
  database.prepare("UPDATE conversation_summaries SET raw_summary = ? WHERE conversation_id = ?")
    .run(Buffer.from([...viewedSummary, ...scalar(32, 1)]), rootId);
  await poll();
  assert.equal((await findTask("attention-workspace", rootId))?.current_status, "waiting_input");

  // Feedback card closes and conversation finishes unread -> transitions directly to waiting_confirm in one event (no intermediate idle).
  state.events.length = 0;
  database.prepare("UPDATE conversation_summaries SET raw_summary = ?, status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?")
    .run(Buffer.from(viewedSummary), rootId);
  database.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?")
    .run(childId);
  await poll();
  assert.equal((await findTask("attention-workspace", rootId))?.current_status, "waiting_confirm");
  assert.deepEqual(
    state.events.filter(e => e.task_id === rootId).map(e => [e.status, e.source]),
    [["waiting_confirm", "antigravity_desktop_unread"]],
  );
});

test("delegated tasks and running children block passive idle and settled unread downgrades", async t => {
  const { state, task, database, insert, poll } = watcherFixture(t);
  const old = Date.now() - 65_000;
  state.appOpen = true;
  state.tasks = [
    { ...task, task_id: "delegated-passive", current_status: "running", updated_at: new Date(old).toISOString(), delegated_agents: ["codex-desktop"] },
    { ...task, task_id: "delegated-settled-read", current_status: "running", updated_at: new Date(old).toISOString(), delegated_agents: ["codex-desktop"] },
    { ...task, task_id: "delegated-settled-unread", current_status: "running", updated_at: new Date(old).toISOString(), delegated_agents: ["codex-desktop"] },
    { ...task, task_id: "child-busy-settled", current_status: "running", updated_at: new Date(old).toISOString() },
  ];
  insert.run("delegated-passive", new Date(old).toISOString(), wireTime(old));
  insert.run("delegated-settled-read", new Date(old).toISOString(), wireTime(old));
  insert.run("delegated-settled-unread", new Date(old).toISOString(), wireTime(old - 5000));
  insert.run("child-busy-settled", new Date(old).toISOString(), wireTime(old));
  database.exec(`
    UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id='delegated-passive';
    INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, killed)
    VALUES ('child-live', 'child-busy-settled', 'CASCADE_RUN_STATUS_RUNNING', 0);
  `);
  await poll();
  assert.deepEqual(state.events.filter(e => e.project_id !== "antigravity-app"), []);
});

test("dormant recovery tracks real state transitions and waiting tasks respect busy descendants", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-dormant-fixture-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dbPath = path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, "");
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, last_modified_time DATETIME, raw_summary BLOB,
    status TEXT DEFAULT 'CASCADE_RUN_STATUS_IDLE', parent_conversation_id TEXT DEFAULT '',
    nesting_depth INTEGER DEFAULT 0, last_user_input_step_index INTEGER DEFAULT 0,
    not_fully_idle INTEGER DEFAULT 0, killed INTEGER DEFAULT 0, workspace_uris TEXT DEFAULT '[]',
    title TEXT DEFAULT ''
  )`);
  const insert = database.prepare("INSERT INTO conversation_summaries (conversation_id, last_modified_time, raw_summary, status, killed) VALUES (?, ?, ?, ?, ?)");
  const now = Date.now();
  const baseMs = now - 20_000;
  const gen = "a".repeat(32);
  const taskBase = {
    project_id: "p", agent: "antigravity", platform: "macos", client_surface: "desktop",
    generation: gen, updated_at: new Date(baseMs).toISOString(),
  };
  const waitingPerm = lengthDelimited(8, lengthDelimited(1, [
    ...scalar(1, 50),
    ...lengthDelimited(56, scalar(2, 1)),
  ]));
  const state = {
    appOpen: true,
    tasks: [
      { ...taskBase, task_id: "watcher-idle-earlier-db", source: "antigravity_watcher", current_status: "idle" },
      { ...taskBase, task_id: "confirmed-unchanged-ahead", source: "ui_user_ack", current_status: "confirmed" },
      { ...taskBase, task_id: "confirmed-idle-then-run", source: "ui_user_ack", current_status: "confirmed" },
      { ...taskBase, task_id: "zombie-0001", source: "antigravity_watcher", current_status: "idle" },
      { ...taskBase, task_id: "future-row", source: "antigravity_watcher", current_status: "idle" },
      { ...taskBase, task_id: "killed-null", source: "antigravity_watcher", current_status: "idle" },
      { ...taskBase, task_id: "child-only-busy", source: "antigravity_watcher", current_status: "idle" },
      { ...taskBase, task_id: "running-plus-attention", source: "antigravity_watcher", current_status: "idle" },
      { ...taskBase, task_id: "waiting-child-resumed", source: "antigravity_watcher", current_status: "waiting_input" },
    ],
    events: [],
    failRunningFor: new Set(),
  };
  const waitingQuestion = lengthDelimited(8, lengthDelimited(1, [
    ...scalar(1, 138),
  ]));
  // watcher-idle-earlier-db has modifiedMs 3s BEFORE idle.updated_at -> still recovers!
  insert.run("watcher-idle-earlier-db", new Date(baseMs - 3000).toISOString(), Buffer.alloc(0), "CASCADE_RUN_STATUS_RUNNING", 0);
  // confirmed-unchanged-ahead has RUNNING row +3.5s AHEAD of confirmed.updated_at -> must NOT resurrect while unchanged!
  insert.run("confirmed-unchanged-ahead", new Date(baseMs + 3500).toISOString(), Buffer.alloc(0), "CASCADE_RUN_STATUS_RUNNING", 0);
  // confirmed-idle-then-run starts IDLE on poll 1, flips to RUNNING on poll 2 -> fails with 503 once, retries & recovers on poll 3!
  insert.run("confirmed-idle-then-run", new Date(baseMs).toISOString(), Buffer.alloc(0), "CASCADE_RUN_STATUS_IDLE", 0);
  insert.run("zombie-0001", "0001-01-01 00:00:00+00:00", Buffer.alloc(0), "CASCADE_RUN_STATUS_RUNNING", 0);
  insert.run("future-row", new Date(now + 10_000).toISOString(), Buffer.alloc(0), "CASCADE_RUN_STATUS_RUNNING", 0);
  insert.run("killed-null", new Date(baseMs + 5000).toISOString(), Buffer.alloc(0), "CASCADE_RUN_STATUS_RUNNING", null);
  insert.run("child-only-busy", new Date(baseMs + 5000).toISOString(), Buffer.alloc(0), "CASCADE_RUN_STATUS_IDLE", 0);
  insert.run("running-plus-attention", new Date(baseMs + 5000).toISOString(), Buffer.from(waitingPerm), "CASCADE_RUN_STATUS_RUNNING", 0);
  insert.run("waiting-child-resumed", new Date(baseMs).toISOString(), Buffer.alloc(0), "CASCADE_RUN_STATUS_IDLE", 0);
  // viewed-plus-child-question has viewMs proving viewed completion AND child raising waiting_input -> must emit ONLY waiting_input!
  insert.run("viewed-plus-child-question", new Date(baseMs).toISOString(), wireTime(baseMs + 1000), "CASCADE_RUN_STATUS_IDLE", 0);
  database.exec(`INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, killed, raw_summary) VALUES
    ('busy-sub', 'child-only-busy', 'CASCADE_RUN_STATUS_RUNNING', 0, X''),
    ('resumed-sub', 'waiting-child-resumed', 'CASCADE_RUN_STATUS_RUNNING', 0, X'')`);
  database.prepare("INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, killed, raw_summary) VALUES (?, ?, ?, ?, ?)")
    .run("question-sub", "viewed-plus-child-question", "CASCADE_RUN_STATUS_WAITING", 0, Buffer.from(waitingQuestion));
  state.tasks.push({
    ...taskBase, task_id: "viewed-plus-child-question", source: "antigravity_hook_stop", current_status: "waiting_confirm",
  });

  let releasePause;
  let paused;
  const resetPause = () => {
    paused = new Promise(resolve => { releasePause = resolve; });
  };
  let nextPoll;
  const controller = new AbortController();
  const lane = createAntigravityWatcherLane({
    broker: { async getSnapshot() { return { rows: state.appOpen ? [{
      pid: 50, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S",
      commandName: "/synthetic/Antigravity.app/Contents/MacOS/Antigravity",
    }] : [], collectedAtMs: now }; } },
    homeDir,
    readRuntimeConfig: async () => ({ antigravityHookAccessEnabled: true, antigravityConversationMetadataAccessEnabled: false }),
    inspectDatabase: (_dbPath, fn) => fn(database),
    tokenCache: { get: () => "t", invalidate() {} },
    fetchImpl: async (url, options = {}) => {
      if (new URL(url).pathname === "/projects") {
        return { ok: true, status: 200, async json() { return { ok: true, data: [{ project_id: "p", tasks: state.tasks }], acknowledged_completions: [] }; } };
      }
      const posted = JSON.parse(options.body);
      if (posted.status === "running" && state.failRunningFor.has(posted.task_id)) {
        return { ok: false, status: 503, async json() { return { ok: false }; } };
      }
      state.events.push(posted);
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    },
    pause: async () => {
      releasePause();
      await new Promise(resolve => { nextPoll = resolve; });
    },
  });
  resetPause();
  const runningLane = lane.start({ signal: controller.signal }).catch(() => {});
  t.after(async () => {
    controller.abort();
    nextPoll?.();
    await runningLane;
  });
  const stepPoll = async () => {
    state.events.length = 0;
    await paused;
  };
  const advancePoll = async () => {
    resetPause();
    nextPoll();
    await paused;
  };

  // Poll 1: watcher-idle-earlier-db recovers even with modifiedMs 3s earlier; waiting-child-resumed resumes running (NOT idle);
  // viewed-plus-child-question emits ONLY waiting_input (never also confirmed);
  // confirmed-unchanged-ahead & confirmed-idle-then-run record baselines without resurrecting.
  await stepPoll();
  assert.deepEqual(
    state.events.filter(e => e.project_id !== "antigravity-app").map(e => [e.task_id, e.status, e.source, e.expected_generation]),
    [
      ["waiting-child-resumed", "running", "antigravity_watcher", gen],
      ["watcher-idle-earlier-db", "running", "antigravity_watcher", gen],
      ["running-plus-attention", "waiting_approval", "antigravity_watcher", gen],
      ["viewed-plus-child-question", "waiting_input", "antigravity_watcher", gen],
    ],
  );

  // Poll 2: confirmed-idle-then-run flips to RUNNING, but daemon returns 503 -> baseline MUST be preserved for retry!
  database.exec("DELETE FROM conversation_summaries WHERE conversation_id NOT IN ('confirmed-unchanged-ahead', 'confirmed-idle-then-run')");
  state.tasks = state.tasks.filter(t => ["confirmed-unchanged-ahead", "confirmed-idle-then-run"].includes(t.task_id));
  database.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING', last_modified_time = ? WHERE conversation_id = 'confirmed-idle-then-run'")
    .run(new Date(baseMs + 6000).toISOString());
  state.failRunningFor.add("confirmed-idle-then-run");
  state.events.length = 0;
  await advancePoll();
  assert.deepEqual(state.events.filter(e => e.project_id !== "antigravity-app"), []);

  // Poll 3: daemon recovers from 503 -> confirmed-idle-then-run retries and succeeds cleanly!
  state.failRunningFor.clear();
  state.events.length = 0;
  await advancePoll();
  assert.deepEqual(
    state.events.filter(e => e.project_id !== "antigravity-app").map(e => [e.task_id, e.status, e.source, e.expected_generation]),
    [["confirmed-idle-then-run", "running", "antigravity_watcher", gen]],
  );

  // Poll 4: confirmed-unchanged-ahead finally advances last_modified_time -> now recovers!
  database.exec("DELETE FROM conversation_summaries WHERE conversation_id='confirmed-idle-then-run'");
  state.tasks = state.tasks.filter(t => t.task_id === "confirmed-unchanged-ahead");
  database.prepare("UPDATE conversation_summaries SET last_modified_time = ? WHERE conversation_id = 'confirmed-unchanged-ahead'")
    .run(new Date(baseMs + 9000).toISOString());
  state.events.length = 0;
  await advancePoll();
  assert.deepEqual(
    state.events.filter(e => e.project_id !== "antigravity-app").map(e => [e.task_id, e.status, e.source, e.expected_generation]),
    [["confirmed-unchanged-ahead", "running", "antigravity_watcher", gen]],
  );

  // Poll 5: App closed must not recover dormant tasks.
  state.appOpen = false;
  state.tasks = [{ ...taskBase, task_id: "watcher-idle-earlier-db", source: "antigravity_watcher", current_status: "idle" }];
  state.events.length = 0;
  await advancePoll();
  assert.deepEqual(state.events.filter(e => e.project_id !== "antigravity-app"), []);
});

test("Antigravity cold-boot IDLE+not_fully_idle requires busy descendant or active delegation, and settled Hook running reconciles to idle", async t => {
  const { state, homeDir, database, poll } = watcherFixture(t);
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
  const snapshot = async () => (await daemon.inject({ url: "/projects?renew=0", headers })).json();
  const post = payload => daemon.inject({ method: "POST", url: "/event", headers, payload });
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, "now", () => clock);

  const mkProject = name => {
    const root = path.join(homeDir, name);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, ".coding-light.json"), JSON.stringify({ project_id: name, project_name: name }));
    return { root, uris: JSON.stringify([pathToFileURL(root).href]) };
  };
  const stale = mkProject("examplehub");
  const subagent = mkProject("sample_project");
  const settled = mkProject("sample_settled");

  const insertFull = database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, parent_conversation_id, nesting_depth,
      last_user_input_step_index, not_fully_idle, killed, workspace_uris)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // 1. Stale IDLE + not_fully_idle=1 with no busy descendant and no active delegation -> must NOT cold-create fake running.
  insertFull.run("examplehub-stale", new Date(clock - 3600_000).toISOString(), wireTime(clock - 1800_000),
    "CASCADE_RUN_STATUS_IDLE", "", 0, 5, 1, 0, stale.uris);
  // 2. IDLE + not_fully_idle=1 WITH a live running descendant -> MUST cold-recover as running.
  insertFull.run("sample-project-root", new Date(clock - 60_000).toISOString(), wireTime(clock - 30_000),
    "CASCADE_RUN_STATUS_IDLE", "", 0, 3, 1, 0, subagent.uris);
  insertFull.run("sample-project-sub", new Date(clock - 10_000).toISOString(), Buffer.alloc(0),
    "CASCADE_RUN_STATUS_RUNNING", "sample-project-root", 1, -1, 1, 0, subagent.uris);
  // 3. Hook-owned running task that has already settled and been read in SQLite -> MUST settle to idle after 3s.
  assert.equal((await post({
    project_id: "sample_settled", project_name: "sample_settled", cwd: fs.realpathSync(settled.root),
    task_id: "coding-lights-turn", agent: "antigravity", platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_pre_invocation", status: "running", timestamp: new Date(clock).toISOString(),
  })).statusCode, 200);
  assert.equal((await post({
    project_id: "sample_settled", project_name: "sample_settled", cwd: fs.realpathSync(settled.root),
    task_id: "coding-lights-turn", agent: "antigravity", platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_post_invocation", status: "running", timestamp: new Date(clock + 1000).toISOString(),
  })).statusCode, 200);
  insertFull.run("coding-lights-turn", new Date(clock + 1500).toISOString(), wireTime(clock + 2000),
    "CASCADE_RUN_STATUS_IDLE", "", 0, 2, 0, 0, settled.uris);

  clock += 5000;
  await poll();
  const tasks = (await snapshot()).data.flatMap(p => p.tasks).filter(task => task.project_id !== "antigravity-app");
  assert.equal(tasks.find(task => task.task_id === "examplehub-stale"), undefined, "stale not_fully_idle row must not fake running");
  assert.equal(tasks.find(task => task.task_id === "sample-project-root")?.current_status, "running", "busy descendant must cold-recover root as running");
  assert.equal(tasks.find(task => task.task_id === "coding-lights-turn")?.current_status, "idle", "settled read Hook turn must reconcile from running to idle");
});

test("Antigravity SQLite recovery excludes CLI trajectories before LIMIT 32 across unread and active paths", async t => {
  const { state, updated, database, poll } = watcherFixture(t);
  database.exec("ALTER TABLE conversation_summaries ADD COLUMN source TEXT DEFAULT ''");
  state.appOpen = true;
  state.tasks = [];

  const insertWithSource = database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, parent_conversation_id, nesting_depth,
      last_user_input_step_index, not_fully_idle, killed, workspace_uris, source)
    VALUES (?, ?, ?, ?, '', 0, 2, ?, 0, '[]', ?)`);

  // 35 newer CLI unread rows must not crowd out an older desktop unread row or enter desktop unread.
  for (let i = 0; i < 35; i++) {
    insertWithSource.run(
      `cli-unread-${i}`,
      new Date(updated + 1000 + i * 10).toISOString(),
      wireTime(updated),
      "CASCADE_RUN_STATUS_IDLE",
      0,
      "CORTEX_TRAJECTORY_SOURCE_CLI",
    );
  }
  insertWithSource.run(
    "cli-running",
    new Date(updated + 5000).toISOString(),
    wireTime(updated),
    "CASCADE_RUN_STATUS_RUNNING",
    1,
    "CORTEX_TRAJECTORY_SOURCE_CLI",
  );
  insertWithSource.run(
    "desktop-unread",
    new Date(updated).toISOString(),
    wireTime(updated - 5000),
    "CASCADE_RUN_STATUS_IDLE",
    0,
    "",
  );
  insertWithSource.run(
    "desktop-running",
    new Date(updated + 4000).toISOString(),
    wireTime(updated),
    "CASCADE_RUN_STATUS_RUNNING",
    1,
    "",
  );

  await poll();
  const published = state.events
    .filter(e => e.project_id !== "antigravity-app")
    .map(e => [e.task_id, e.status, e.source])
    .sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(published, [
    ["desktop-running", "running", "antigravity_watcher"],
    ["desktop-unread", "waiting_confirm", "antigravity_desktop_unread"],
  ]);
});

test("Antigravity watcher retires deleted waiting_confirm and idle rows while preserving hook flush grace", async t => {
  const { state, homeDir, database, insert, poll } = watcherFixture(t);
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
  const snapshot = async () => (await daemon.inject({ url: "/projects?renew=0", headers })).json();
  const post = payload => daemon.inject({ method: "POST", url: "/event", headers, payload });
  const findTask = async (projectId, taskId) => (await snapshot()).data
    .find(p => p.project_id === projectId)?.tasks.find(item => item.task_id === taskId);

  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);

  const root = path.join(homeDir, "GhostProject");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, ".coding-light.json"), '{"project_id":"ghost-project","project_name":"GhostProject"}');
  const rootUri = JSON.stringify([pathToFileURL(root).href]);

  // 1. Seed a real unread conversation from SQLite -> enters waiting_confirm via antigravity_desktop_unread.
  insert.run("deleted-unread", new Date(clock - 10_000).toISOString(), wireTime(clock - 20_000));
  database.prepare("UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?").run(rootUri, "deleted-unread");
  await poll();
  assert.equal((await findTask("ghost-project", "deleted-unread"))?.current_status, "waiting_confirm");

  // 2. Seed fresh hook-created waiting_confirm & idle tasks whose rows have not flushed to SQLite yet.
  assert.equal((await post({
    agent: "antigravity", project_id: "antigravity-unlinked", project_name: "未关联项目",
    task_id: "hook-waiting-deleted", platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_stop", status: "waiting_confirm", timestamp: new Date(clock).toISOString(),
  })).statusCode, 200);
  assert.equal((await post({
    agent: "antigravity", project_id: "ghost-project", project_name: "GhostProject", cwd: fs.realpathSync(root),
    task_id: "hook-idle-deleted", platform: "macos", client_surface: "desktop",
    source: "antigravity_hook_stop", status: "idle", timestamp: new Date(clock).toISOString(),
  })).statusCode, 200);

  // Delete the unread row from SQLite while Antigravity is closed -> must NOT retire when desktop is closed.
  database.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run("deleted-unread");
  state.appOpen = false;
  await poll();
  assert.equal((await findTask("ghost-project", "deleted-unread"))?.current_status, "waiting_confirm");

  // Reopen Antigravity within the 30s grace window: SQLite-origin unread retires immediately,
  // while fresh hook-origin tasks stay protected.
  state.appOpen = true;
  clock += 5_000;
  await poll();
  assert.equal(await findTask("ghost-project", "deleted-unread"), undefined, "deleted unread task must retire immediately");
  assert.equal((await findTask("antigravity-unlinked", "hook-waiting-deleted"))?.current_status, "waiting_confirm", "fresh hook waiting_confirm keeps 30s grace");
  assert.equal((await findTask("ghost-project", "hook-idle-deleted"))?.current_status, "idle", "fresh hook idle keeps 30s grace");

  // Re-poll to verify deleted unread task never resurrects.
  await poll();
  assert.equal(await findTask("ghost-project", "deleted-unread"), undefined);

  // Advance past 30s grace -> missing hook-origin waiting_confirm and idle tasks retire cleanly.
  clock += 30_000;
  await poll();
  assert.equal(await findTask("antigravity-unlinked", "hook-waiting-deleted"), undefined, "stale deleted hook waiting_confirm must retire");
  assert.equal(await findTask("ghost-project", "hook-idle-deleted"), undefined, "stale deleted hook idle must retire");
});

test("Antigravity watcher retires already-admitted desktop CLI ghosts while preserving live terminal tasks", async t => {
  const { state, homeDir, database, poll } = watcherFixture(t);
  database.exec("ALTER TABLE conversation_summaries ADD COLUMN source TEXT DEFAULT ''");
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  state.processRows = [{ pid: 99, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S", commandName: "/opt/homebrew/bin/agy", terminalTty: "ttys001" }];
  const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
  const snapshot = async () => (await daemon.inject({ url: "/projects?renew=0", headers })).json();
  const post = payload => daemon.inject({ method: "POST", url: "/event", headers, payload });
  const findTask = async (projectId, taskId) => (await snapshot()).data
    .find(p => p.project_id === projectId)?.tasks.find(item => item.task_id === taskId);

  const now = Date.now();
  const root = path.join(homeDir, "CliGhostProject");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, ".coding-light.json"), '{"project_id":"cli-ghost-project","project_name":"CliGhostProject"}');
  const cwd = fs.realpathSync(root);

  // Seed a previously admitted desktop waiting_confirm task whose SQLite row still exists as a CLI mirror,
  // plus a genuine terminal Antigravity task backed by a live agy TTY.
  const completionId = createHash("sha256").update("cli-ghost-completion").digest("hex");
  assert.equal((await post({
    agent: "antigravity", project_id: "cli-ghost-project", project_name: "CliGhostProject", cwd,
    task_id: "existing-cli-ghost", platform: "macos", client_surface: "desktop",
    source: "antigravity_desktop_unread", status: "waiting_confirm",
    completion_id: completionId, timestamp: new Date(now - 10_000).toISOString(),
  })).statusCode, 200);
  assert.equal((await post({
    agent: "antigravity", project_id: "cli-ghost-project", project_name: "CliGhostProject", cwd,
    task_id: "real-terminal-session", platform: "macos", client_surface: "terminal", terminal_tty: "ttys001",
    source: "antigravity_hook_stop", status: "waiting_confirm", timestamp: new Date(now - 5_000).toISOString(),
  })).statusCode, 200);

  database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, parent_conversation_id, nesting_depth,
      last_user_input_step_index, not_fully_idle, killed, workspace_uris, source)
    VALUES (?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', '', 0, 2, 0, 0, ?, 'CORTEX_TRAJECTORY_SOURCE_CLI')`)
    .run("existing-cli-ghost", new Date(now - 10_000).toISOString(), wireTime(now - 20_000), JSON.stringify([pathToFileURL(root).href]));

  await poll();
  assert.equal(await findTask("cli-ghost-project", "existing-cli-ghost"), undefined, "already-admitted desktop CLI ghost must retire");
  assert.equal((await findTask("cli-ghost-project", "real-terminal-session"))?.current_status, "waiting_confirm", "live terminal task must remain untouched");
});

test("Antigravity watcher syncs sidebar project UUIDs for collapsed automation folders without exposing them in desktop snapshots", async t => {
  const { state, updated, homeDir, database, poll } = watcherFixture(t);
  database.exec("ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT DEFAULT ''");
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
  const root = path.join(homeDir, "WorkspaceRepo");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, ".coding-light.json"), '{"project_id":"workspace-repo","project_name":"WorkspaceRepo"}');
  const cwd = fs.realpathSync(root);
  const autoFolderUuid = "38e2f1c0-aef6-4700-8768-33073bc0854f";
  const otherAutoUuid = "ff0e4ac0-d050-4cb1-98a8-edb17186fa1b";

  // 1) Hook-created conversation synced with sidebar project UUID even when titles are disabled.
  const hookConv = "hook-auto-conv";
  assert.equal((await daemon.inject({
    method: "POST", url: "/event", headers, payload: {
      agent: "antigravity", project_id: "workspace-repo", project_name: "WorkspaceRepo", cwd,
      task_id: hookConv, platform: "macos", client_surface: "desktop",
      source: "antigravity_hook_pre_invocation", status: "running",
      antigravity_user_initiated: true, timestamp: new Date(updated).toISOString(),
    },
  })).statusCode, 200);
  database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, workspace_uris, project_id, title)
    VALUES (?, ?, ?, 'CASCADE_RUN_STATUS_RUNNING', ?, ?, 'Auto Title')`)
    .run(hookConv, new Date(updated).toISOString(), wireTime(updated - 1000), JSON.stringify([pathToFileURL(root).href]), autoFolderUuid);

  // 2) Cold unread automation conversation gets its sidebar project UUID on creation.
  const unreadConv = "unread-auto-conv";
  database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, workspace_uris, project_id)
    VALUES (?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', ?, ?)`)
    .run(unreadConv, new Date(updated).toISOString(), wireTime(updated - 5000), JSON.stringify([pathToFileURL(root).href]), otherAutoUuid);

  state.titles = false;
  await poll();

  // Public desktop snapshot (with Origin header) must never leak internal antigravity_project_id.
  const desktopSnap = (await daemon.inject({
    url: "/projects", headers: { ...headers, origin: "tauri://localhost" },
  })).json();
  const desktopTasks = desktopSnap.data.find(p => p.project_id === "workspace-repo")?.tasks ?? [];
  assert.equal(desktopTasks.length, 2);
  for (const item of desktopTasks) {
    assert.equal("antigravity_project_id" in item, false);
  }

  // Resolve jump targets must carry the exact sidebar project UUIDs.
  const resolve = async (taskId) => {
    const task = desktopTasks.find(item => item.task_id === taskId);
    const res = await daemon.inject({
      method: "POST", url: "/resolve-jump-target", headers,
      payload: { opaque_jump_handle: task.opaque_jump_handle },
    });
    return res.json();
  };
  const hookJump = await resolve(hookConv);
  assert.equal(hookJump.ok, true);
  assert.equal(hookJump.data.kind, "ax_focus");
  assert.equal(hookJump.data.sidebarProjectId, autoFolderUuid);
  const unreadJump = await resolve(unreadConv);
  assert.equal(unreadJump.ok, true);
  assert.equal(unreadJump.data.sidebarProjectId, otherAutoUuid);

  // Subsequent hook Stop (without antigravity_project_id) must preserve the synced sidebarProjectId.
  assert.equal((await daemon.inject({
    method: "POST", url: "/event", headers, payload: {
      agent: "antigravity", project_id: "workspace-repo", project_name: "WorkspaceRepo", cwd,
      task_id: hookConv, platform: "macos", client_surface: "desktop",
      source: "antigravity_hook_stop", status: "waiting_confirm",
      antigravity_execution_num: 1, antigravity_user_initiated: true,
      timestamp: new Date(updated + 2000).toISOString(),
    },
  })).statusCode, 200);
  const afterStopSnap = (await daemon.inject({
    url: "/projects", headers: { ...headers, origin: "tauri://localhost" },
  })).json();
  const hookAfterStop = afterStopSnap.data.find(p => p.project_id === "workspace-repo")
    ?.tasks.find(item => item.task_id === hookConv);
  const afterStopJump = (await daemon.inject({
    method: "POST", url: "/resolve-jump-target", headers,
    payload: { opaque_jump_handle: hookAfterStop.opaque_jump_handle },
  })).json();
  assert.equal(afterStopJump.ok, true);
  assert.equal(afterStopJump.data.sidebarProjectId, autoFolderUuid);

  // Revoking hook access clears antigravity_project_id.
  state.enabled = false;
  await poll();
  const afterRevokeJump = (await daemon.inject({
    method: "POST", url: "/resolve-jump-target", headers,
    payload: { opaque_jump_handle: hookAfterStop.opaque_jump_handle },
  })).json();
  assert.equal(afterRevokeJump.ok, true);
  assert.equal(afterRevokeJump.data.sidebarProjectId, undefined);
});

test("Antigravity watcher rotates sidebar project UUID sync across more than 32 desktop sessions", async t => {
  const { state, updated, homeDir, database } = watcherFixture(t);
  database.exec("ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT DEFAULT ''");
  const uuidFor = i => `38e2f1c0-aef6-4700-8768-${String(i).padStart(12, "0")}`;
  const insert = database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, project_id)
    VALUES (?, ?, ?, 'CASCADE_RUN_STATUS_RUNNING', ?)`);
  state.appOpen = true;
  state.tasks = Array.from({ length: 33 }, (_, i) => {
    const id = `rot-conv-${i}`;
    insert.run(id, new Date(updated).toISOString(), wireTime(updated - 1000), uuidFor(i));
    return {
      source: "antigravity_hook_pre_invocation", project_id: "p", task_id: id, agent: "antigravity",
      platform: "macos", client_surface: "desktop", current_status: "running",
      generation: String(i).padStart(32, "a"), updated_at: new Date(Date.now()).toISOString(),
    };
  });
  let polls = 0;
  const controller = new AbortController();
  const lane = createAntigravityWatcherLane({
    broker: { async getSnapshot() { return { rows: [{ pid: 50, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S",
      commandName: "/synthetic/Antigravity.app/Contents/MacOS/Antigravity" }], collectedAtMs: updated }; } },
    homeDir,
    readRuntimeConfig: async () => ({ antigravityHookAccessEnabled: true, antigravityConversationMetadataAccessEnabled: false }),
    inspectDatabase: (_f, inspect) => inspect(database),
    tokenCache: { get: () => "A".repeat(43) },
    fetchImpl: async (_url, { method, body }) => {
      if (method === "POST") {
        const event = JSON.parse(body);
        state.events.push(event);
        const target = state.tasks.find(item => item.task_id === event.task_id);
        if (target && event.antigravity_project_id) target.antigravity_project_id = event.antigravity_project_id;
        return { ok: true };
      }
      return { ok: true, json: async () => ({ ok: true, data: [{ project_id: "p", tasks: state.tasks }], acknowledged_completions: [] }) };
    },
    pause: async () => { if (++polls >= 2) controller.abort(); },
  });
  await lane.start({ signal: controller.signal });
  const syncedIds = new Set(state.events.filter(e => e.source === "antigravity_metadata" && e.antigravity_project_id).map(e => e.task_id));
  assert.equal(syncedIds.size, 33, "two polls must rotate past 32 and cover the 33rd session");
  assert.equal(syncedIds.has("rot-conv-32"), true);
});

test("Antigravity watcher resolves linked git worktree conversations to their main repository project", async t => {
  const { state, updated, homeDir, database, poll } = watcherFixture(t);
  database.exec("ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT DEFAULT ''");
  const daemon = await buildDaemonApp({ accessToken: "A".repeat(43), timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => { await daemon.close(); });
  state.daemon = daemon;
  state.appOpen = true;
  state.titles = true;

  const mainRepo = path.join(homeDir, "demo_main_repo");
  const wtMeta = path.join(mainRepo, ".git", "worktrees", "english_worktree_slug");
  const worktree = path.join(homeDir, ".gemini", "antigravity", "worktrees", "demo_main_repo", "english_worktree_slug");
  fs.mkdirSync(wtMeta, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${wtMeta}\n`);
  fs.writeFileSync(path.join(wtMeta, "commondir"), "../..\n");
  fs.writeFileSync(path.join(wtMeta, "gitdir"), `${path.join(worktree, ".git")}\n`);

  const convId = "66666666-6666-4666-8666-666666666666";
  const sidebarUuid = "05712df2-6573-4d01-bf9f-c9d69125d133";
  database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, parent_conversation_id, nesting_depth,
      last_user_input_step_index, not_fully_idle, killed, workspace_uris, project_id, title)
    VALUES (?, ?, ?, 'CASCADE_RUN_STATUS_RUNNING', '', 0, 2, 1, 0, ?, ?, ?)`).run(
    convId,
    new Date(updated).toISOString(),
    wireTime(updated - 1000),
    JSON.stringify([pathToFileURL(worktree).href]),
    sidebarUuid,
    "中文对话标题",
  );

  await poll();
  await poll();

  const headers = { host: "127.0.0.1", authorization: `Bearer ${"A".repeat(43)}` };
  const snap = (await daemon.inject({ url: "/projects?renew=0", headers })).json();
  const project = snap.data.find(p => p.tasks.some(item => item.task_id === convId));
  assert.ok(project, "worktree conversation must be present in daemon projects");
  assert.equal(project.project_name, "demo_main_repo");
  assert.equal(project.repo_path, fs.realpathSync(mainRepo));
  const task = project.tasks.find(item => item.task_id === convId);
  assert.equal(task.conversation?.title, "中文对话标题");
  assert.equal(task.antigravity_project_id, sidebarUuid);
});

test("Antigravity watcher preserves deliveryFailed across early returns and rejects non-stale 409s", async t => {
  for (const [label, postResponse, expectedHealthy] of [
    ["503 on last terminal retirement", { ok: false, status: 503, json: async () => ({ ok: false }) }, false],
    ["capacity 409 on last terminal retirement", { ok: false, status: 409, json: async () => ({ ok: false, error: "Current task capacity reached", code: "task_capacity_reached" }) }, false],
    ["bare 409 without stale code", { ok: false, status: 409, json: async () => ({ ok: false }) }, false],
    ["explicit stale generation 409", { ok: false, status: 409, json: async () => ({ ok: false, error: "Stale watcher reconciliation", code: "stale_generation" }) }, true],
  ]) {
    const { state, updated, homeDir, dbPath } = watcherFixture(t);
    state.appOpen = false;
    state.tasks = [{
      project_id: "p",
      task_id: "77777777-7777-4777-8777-777777777777",
      agent: "antigravity",
      platform: "macos",
      client_surface: "terminal",
      terminal_tty: "ttys009",
      current_status: "running",
      generation: "b".repeat(32),
      updated_at: new Date(updated - 10_000).toISOString(),
    }];
    const healthReports = [];
    const controller = new AbortController();
    const lane = createAntigravityWatcherLane({
      env: { CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18888/event" },
      homeDir,
      quotaEnhancer: null,
      readRuntimeConfig: async () => ({ antigravityHookAccessEnabled: true }),
      broker: { async getSnapshot() { return { rows: [], collectedAtMs: updated }; } },
      inspectDatabase: () => { throw new Error(`unexpected db open for ${label}: ${dbPath}`); },
      tokenCache: { get: () => "A".repeat(43) },
      fetchImpl: async (_url, { method }) => {
        if (method === "POST") return postResponse;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: [{ project_id: "p", tasks: state.tasks }],
            acknowledged_completions: [],
          }),
        };
      },
      pause: async delay => {
        state.delays.push(delay);
        if (expectedHealthy || state.delays.length >= 2) {
          controller.abort();
        }
      },
    });
    await lane.start({
      signal: controller.signal,
      reportHealth: healthy => healthReports.push(healthy),
    });
    assert.deepEqual(healthReports, [expectedHealthy], `${label}: health report`);
    if (expectedHealthy) {
      assert.deepEqual(state.delays, [60_000], `${label}: normal absent poll delay`);
    } else {
      assert.deepEqual(state.delays, [2_000, 15_000], `${label}: quick retry then failure backoff delay`);
    }
  }
});

test("Antigravity optional title metadata capacity 409 does not degrade core watcher health", async t => {
  const { state, updated, homeDir, dbPath } = watcherFixture(t);
  const desktopTask = {
    project_id: "p",
    task_id: "88888888-8888-4888-8888-888888888888",
    agent: "antigravity",
    platform: "macos",
    client_surface: "desktop",
    current_status: "idle",
    generation: "d".repeat(32),
    updated_at: new Date(updated - 10_000).toISOString(),
  };
  const postedSources = [];
  const healthReports = [];
  const controller = new AbortController();
  const lane = createAntigravityWatcherLane({
    env: { CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18888/event" },
    homeDir,
    quotaEnhancer: null,
    readRuntimeConfig: async () => ({
      antigravityHookAccessEnabled: true,
      antigravityConversationMetadataAccessEnabled: true,
    }),
    broker: {
      async getSnapshot() {
        return {
          rows: [{
            pid: 5100, parentPid: 1, startedAtMs: updated - 60_000, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S",
            commandName: "/Applications/Antigravity.app/Contents/MacOS/Antigravity", terminalTty: "??",
          }],
          collectedAtMs: updated,
        };
      },
    },
    inspectDatabase: (targetPath, fn) => {
      assert.equal(targetPath, dbPath);
      return fn({});
    },
    recovery: () => ({
      idle: new Set(), archived: new Set(), retired: new Set(), resumedRunning: new Set(),
      attentionUpdates: [], unread: [], newConversations: [], dormantBaselineUpdates: [],
      lifecycleReadComplete: true,
    }),
    receipts: () => [],
    titles: (_db, tasks) => [[tasks[0], { id: desktopTask.task_id, title: "Optional Title" }]],
    sidebarProjects: null,
    tokenCache: { get: () => "A".repeat(43) },
    fetchImpl: async (_url, { method, body }) => {
      if (method === "POST") {
        const event = JSON.parse(body);
        postedSources.push(event.source);
        if (event.source === "antigravity_metadata") {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              ok: false,
              error: "Conversation metadata capacity reached",
              code: "conversation_metadata_capacity_reached",
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [{ project_id: "p", tasks: [desktopTask] }],
          acknowledged_completions: [],
        }),
      };
    },
    pause: async delay => {
      state.delays.push(delay);
      if (state.delays.length >= 3) controller.abort();
    },
  });

  await lane.start({
    signal: controller.signal,
    reportHealth: healthy => healthReports.push(healthy),
  });
  assert.ok(postedSources.includes("antigravity_watcher"), "core app presence write succeeded");
  assert.ok(postedSources.includes("antigravity_metadata"), "metadata write was attempted");
  assert.deepEqual(healthReports, [true, true, true], "metadata capacity 409 must not turn core watcher unhealthy");
  assert.deepEqual(state.delays, [15_000, 15_000, 15_000], "metadata capacity 409 must not trigger failure backoff");
});

test("Antigravity slow optional metadata is bounded by its own budget and runs after core unread backfill", async t => {
  const { state, updated, homeDir, dbPath } = watcherFixture(t);
  const desktopTasks = Array.from({ length: 32 }, (_, index) => ({
    project_id: "p",
    task_id: `88888888-8888-4888-8888-${String(index + 1).padStart(12, "0")}`,
    agent: "antigravity",
    platform: "macos",
    client_surface: "desktop",
    current_status: "idle",
    generation: "d".repeat(32),
    updated_at: new Date(updated - 10_000).toISOString(),
  }));
  const postedOrder = [];
  const healthReports = [];
  const controller = new AbortController();
  const lane = createAntigravityWatcherLane({
    env: { CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18888/event" },
    homeDir,
    quotaEnhancer: null,
    metadataBudgetMs: 60,
    readRuntimeConfig: async () => ({
      antigravityHookAccessEnabled: true,
      antigravityConversationMetadataAccessEnabled: true,
    }),
    broker: {
      async getSnapshot() {
        return {
          rows: [{
            pid: 5100, parentPid: 1, startedAtMs: updated - 60_000, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S",
            commandName: "/Applications/Antigravity.app/Contents/MacOS/Antigravity", terminalTty: "??",
          }],
          collectedAtMs: updated,
        };
      },
    },
    inspectDatabase: (targetPath, fn) => {
      assert.equal(targetPath, dbPath);
      return fn({});
    },
    recovery: () => ({
      idle: new Set(), archived: new Set(), retired: new Set(), resumedRunning: new Set(),
      attentionUpdates: [],
      unread: [{
        id: "99999999-9999-4999-8999-999999999999",
        root: "",
        completionId: "f".repeat(64),
        modifiedMs: updated,
      }],
      newConversations: [],
      dormantBaselineUpdates: [],
      lifecycleReadComplete: true,
    }),
    receipts: () => [],
    titles: (_db, tasks) => tasks.map((task, idx) => [task, { id: task.task_id, title: `Slow Title ${idx}` }]),
    sidebarProjects: null,
    tokenCache: { get: () => "A".repeat(43) },
    fetchImpl: async (_url, { method, body, signal }) => {
      if (method === "POST") {
        const event = JSON.parse(body);
        postedOrder.push(event.source);
        if (event.source === "antigravity_metadata") {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 40);
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(signal.reason ?? new Error("aborted"));
            }, { once: true });
          });
          return {
            ok: false,
            status: 409,
            json: async () => ({
              ok: false,
              error: "Conversation metadata capacity reached",
              code: "conversation_metadata_capacity_reached",
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [{ project_id: "p", tasks: desktopTasks }],
          acknowledged_completions: [],
        }),
      };
    },
    pause: async delay => {
      state.delays.push(delay);
      controller.abort();
    },
  });

  await lane.start({
    signal: controller.signal,
    reportHealth: healthy => healthReports.push(healthy),
  });
  const unreadIdx = postedOrder.indexOf("antigravity_desktop_unread");
  const firstMetaIdx = postedOrder.indexOf("antigravity_metadata");
  assert.ok(unreadIdx >= 0, "core unread backfill must be delivered");
  assert.ok(firstMetaIdx > unreadIdx, "optional metadata updates must run after core unread backfill");
  assert.ok(postedOrder.filter(s => s === "antigravity_metadata").length < 32, "slow metadata loop must stop when its independent budget expires");
  assert.deepEqual(healthReports, [true], "slow metadata budget expiry must keep core watcher healthy");
  assert.deepEqual(state.delays, [5_000], "fastPoll stays active for newly published unread without failure backoff");
});

test("Antigravity watcher syncs sidebarProjectId inline on lifecycle updates and fast-polls when deferred", async t => {
  const { state, updated, homeDir, database } = watcherFixture(t);
  database.exec("ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT DEFAULT ''");
  const folderUuid = "38e2f1c0-aef6-4700-8768-33073bc0854f";
  const otherUuid = "2e8c2229-92d3-4af2-a348-12a343f75b95";
  const idleConv = "mutated-inline-sync";
  const viewedConv = "mutated-viewed-sync";
  const insertRow = database.prepare(`INSERT INTO conversation_summaries
    (conversation_id, last_modified_time, raw_summary, status, project_id, not_fully_idle, last_user_input_step_index)
    VALUES (?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', ?, 0, 1)`);
  insertRow.run(idleConv, new Date(updated).toISOString(), wireTime(updated + 1000), folderUuid);
  insertRow.run(viewedConv, new Date(updated).toISOString(), wireTime(updated + 2000), otherUuid);
  const desktopTasks = [
    {
      source: "antigravity_hook_pre_invocation",
      project_id: "p",
      task_id: idleConv,
      agent: "antigravity",
      platform: "macos",
      client_surface: "desktop",
      current_status: "running",
      generation: "a".repeat(32),
      updated_at: new Date(updated - 10_000).toISOString(),
    },
    {
      source: "antigravity_hook_stop",
      project_id: "p",
      task_id: viewedConv,
      agent: "antigravity",
      platform: "macos",
      client_surface: "desktop",
      current_status: "waiting_confirm",
      generation: "b".repeat(32),
      completion_id: "c".repeat(64),
      updated_at: new Date(updated).toISOString(),
    },
  ];
  const posted = [];
  let pollCount = 0;
  const controller = new AbortController();
  const lane = createAntigravityWatcherLane({
    env: { CODING_LIGHT_DAEMON_URL: "http://127.0.0.1:18888/event" },
    homeDir,
    quotaEnhancer: null,
    inspectDatabase: (_dbPath, fn) => fn(database),
    readRuntimeConfig: async () => ({
      antigravityHookAccessEnabled: true,
      antigravityConversationMetadataAccessEnabled: false,
    }),
    broker: {
      async getSnapshot() {
        return {
          rows: [{
            pid: 5100, parentPid: 1, startedAtMs: updated - 60_000, startIdentity: "Thu Jul 30 12:34:56 2026", state: "S",
            commandName: "/Applications/Antigravity.app/Contents/MacOS/Antigravity", terminalTty: "??",
          }],
          collectedAtMs: updated,
        };
      },
    },
    tokenCache: { get: () => "A".repeat(43) },
    fetchImpl: async (_url, { method = "GET", body } = {}) => {
      if (method === "POST") {
        posted.push(JSON.parse(body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      const currentTasks = pollCount === 0
        ? desktopTasks
        : [
            { ...desktopTasks[0], current_status: "idle", generation: "d".repeat(32), antigravity_project_id: folderUuid },
            { ...desktopTasks[1], current_status: "confirmed", generation: "e".repeat(32) },
          ];
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: [{ project_id: "p", tasks: currentTasks }], acknowledged_completions: [] }),
      };
    },
    pause: async delay => {
      state.delays.push(delay);
      pollCount += 1;
      if (pollCount >= 2) controller.abort();
    },
  });
  await lane.start({ signal: controller.signal });
  const idleEvent = posted.find(event => event.task_id === idleConv && event.status === "idle");
  assert.ok(idleEvent, "settled task should publish idle event");
  assert.equal(idleEvent.antigravity_project_id, folderUuid, "idle lifecycle update must carry sidebarProjectId inline without waiting an extra poll");
  const metaEvents = posted.filter(event => event.source === "antigravity_metadata");
  assert.equal(metaEvents.length, 1, "only the deferred viewed task should post metadata on the follow-up poll");
  assert.equal(metaEvents[0].task_id, viewedConv);
  assert.equal(metaEvents[0].antigravity_project_id, otherUuid);
  assert.equal(metaEvents[0].expected_generation, "e".repeat(32));
  assert.equal(state.delays[0], 5_000, "deferred sidebarProjectId sync keeps fastPoll active for immediate catch-up");
});
