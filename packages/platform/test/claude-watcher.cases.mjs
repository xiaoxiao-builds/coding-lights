import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createClaudeProjectResolver,
  createMacosClaudePoll,
} from "../src/macos/claude-watcher.mjs";
import { createMacosClaudeTransport, taskKey } from "../src/macos/claude-watcher-transport.mjs";
import { createClaudePresentationPublisher } from "../src/macos/claude-conversation-metadata.mjs";
import { createMacosProcessSnapshotBroker } from "../src/macos/process-snapshot-broker.mjs";

const START = 1_793_511_000_000;
const NOW = START + 10_000;
const GENERATION = "a".repeat(32);
const ORIGINAL_REVISION = "claude-cli-process-4000-92d9479f189649915fcc0eaf8b162714";

async function fixture(t) {
  const outer = await realpath(await mkdtemp(path.join(os.tmpdir(), "claude-direct-fixture-")));
  t.after(() => rm(outer, { recursive: true, force: true }));
  const home = path.join(outer, "home");
  const root = path.join(outer, "projects");
  const project = path.join(root, "demo");
  const nested = path.join(project, "nested");
  await mkdir(home);
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(project, "README.md"), "synthetic project marker");
  await writeFile(path.join(project, ".coding-light.json"), '{"project_id":"fixture-demo","project_name":"Demo"}');
  return {
    outer, home, root, project, nested,
    env: { HOME: home, CODING_LIGHT_PROJECT_SEARCH_ROOTS: root, CODING_LIGHT_LSOF_BIN: "/usr/sbin/lsof" },
  };
}

function cli(overrides = {}) {
  return {
    pid: 4000, parentPid: 12, commandName: "/synthetic/bin/claude",
    state: "S+", terminalTty: "ttys007", startedAtMs: START, ...overrides,
  };
}

function desktop(overrides = {}) {
  return cli({
    pid: 4100, terminalTty: "??",
    commandName: "/synthetic/Claude.app/Contents/MacOS/Claude", ...overrides,
  });
}

function task(overrides = {}) {
  return {
    project_id: "fixture-demo", project_name: "Demo",
    task_id: "fixture-hook-task", agent: "claude-code", platform: "macos",
    status: "waiting_input", message: "", cwd: "", terminal_tty: "ttys007",
    source: "claude_code_attention_hook", _generation: GENERATION,
    _task_updated_at_ms: NOW - 5_000, ...overrides,
  };
}

function fakeLsof(pid, directory) {
  return Buffer.from(`p${pid}\0\nfcwd\0n${directory}\0\n`);
}

function harness(context, overrides = {}) {
  const state = { rows: [], current: new Map(), now: NOW, ...overrides };
  const posts = [];
  const reads = [];
  const commands = [];
  const presentations = [];

  const opts = {
    env: context.env,
    nowMs: () => state.now,
    broker: {
      async getSnapshot({ signal }) {
        signal?.throwIfAborted();
        if (state.brokerFailed) throw new Error("synthetic broker unavailable");
        return { collectedAtMs: state.collectedAtMs ?? state.now, rows: state.rows };
      },
    },
    transport: {
      async readTasks({ signal }) {
        signal?.throwIfAborted();
        reads.push(state.now);
        return state.current;
      },
      async postEvent(event, { signal }) {
        signal?.throwIfAborted();
        posts.push(event);
        return state.allowPost?.(event) ?? true;
      },
    },
    async publishPresentations(input) { presentations.push(input); },
    execFileImpl(command, args, options, callback) {
      commands.push({ command, args, options });
      callback(null, state.lsofOutput ?? fakeLsof(args[2], context.nested));
    },
  };
  return { state, posts, reads, commands, presentations, opts, poll: createMacosClaudePoll(opts) };
}

function rowsByTask(...rows) {
  return new Map(rows.map(row => [taskKey(row), row]));
}

test("Claude project resolver uses the nearest project marker in any covered root and skips indirect config", async t => {
  const context = await fixture(t);
  const alias = path.join(context.outer, "project-alias");
  await symlink(context.nested, alias, "dir");
  const resolver = createClaudeProjectResolver({
    env: { ...context.env, CODING_LIGHT_PROJECT_SEARCH_ROOTS: `${context.nested}:${context.root}` },
  });
  const expected = { projectId: "fixture-demo", projectName: "Demo", projectPath: context.project };
  assert.deepEqual(await resolver(alias), expected);
  assert.deepEqual(await resolver(context.nested), expected);
  assert.equal(await resolver(context.root), null);
  assert.equal(await resolver(context.home), null);
  await rm(path.join(context.project, ".coding-light.json"));
  const otherConfig = path.join(context.outer, "not-project-config");
  await writeFile(otherConfig, '{"project_id":"must-not-be-read"}');
  await symlink(otherConfig, path.join(context.project, ".coding-light.json"), "file");
  assert.match((await resolver(alias)).projectId, /^project-[0-9a-f]{32}$/u);
});

test("direct presence uses shared UTC start identity, precise lsof and the CWD TTL; Desktop never queries cwd", async t => {
  const context = await fixture(t);
  const h = harness(context, { rows: [cli(), desktop(), cli({ pid: 4600, state: "Z" })] });
  assert.deepEqual(await h.poll(), { toolPresent: true, deliveryFailed: false });
  assert.equal(h.commands.length, 1);
  assert.equal(h.commands[0].command, "/usr/sbin/lsof");
  assert.deepEqual(h.commands[0].args, ["-a", "-p", "4000", "-d", "cwd", "-Fpfn0"]);
  assert.equal(h.commands[0].options.maxBuffer, 64 * 1024);
  assert.equal(h.posts.length, 2);

  const [cliEvent, desktopEvent] = h.posts;
  assert.equal(cliEvent.task_id, ORIGINAL_REVISION);
  assert.equal(cliEvent.project_id, "fixture-demo");
  assert.equal(cliEvent.cwd, context.project);
  assert.equal(cliEvent.terminal_tty, "ttys007");
  assert.equal(cliEvent.status, "idle");
  assert.match(desktopEvent.task_id, /^claude-desktop-process-4100-[0-9a-f]{32}$/u);
  assert.equal(desktopEvent.project_id, "claude-desktop");
  assert.equal(desktopEvent.cwd, "");
  assert.equal(desktopEvent.terminal_tty, "");

  h.state.current = rowsByTask(...h.posts.map(event => ({
    ...event, _generation: GENERATION, _task_updated_at_ms: NOW,
  })));
  h.state.now += 299_999;
  await h.poll();
  assert.equal(h.commands.length, 1);
  assert.equal(h.posts.length, 2);
  h.state.now += 1;
  await h.poll();
  assert.equal(h.commands.length, 2);
  assert.equal(h.posts.length, 2);
});

test("a reused PID invalidates the cwd cache and retires the previous start identity first", async t => {
  const context = await fixture(t);
  const h = harness(context, { rows: [cli()] });
  await h.poll();
  const original = { ...h.posts[0], _generation: GENERATION, _task_updated_at_ms: NOW };
  h.state.current = rowsByTask(original);
  h.state.now += 10_000;
  h.state.rows = [cli({ startedAtMs: NOW + 5000 })];
  h.posts.length = 0;
  await h.poll();
  assert.equal(h.commands.length, 2);
  assert.deepEqual(h.posts.map(event => event.status), ["inactive", "idle"]);
  assert.equal(h.posts[0].task_id, original.task_id);
  assert.equal(h.posts[0].expected_generation, GENERATION);
  assert.notEqual(h.posts[1].task_id, original.task_id);
});

test("missing or non-authoritative process or daemon evidence cannot retire tasks", async t => {
  const context = await fixture(t);
  const h = harness(context, { current: rowsByTask(task()) });
  h.state.brokerFailed = true;
  await assert.rejects(h.poll(), /broker unavailable/u);
  assert.equal(h.reads.length, 0);
  h.state.brokerFailed = false;
  h.state.collectedAtMs = NOW - 15_000;
  assert.equal((await h.poll()).deliveryFailed, true);
  assert.equal(h.reads.length, 0);
  h.state.collectedAtMs = NOW - 1_000;
  h.state.current = rowsByTask(task({ _task_updated_at_ms: NOW }));
  assert.equal((await h.poll()).deliveryFailed, false);
  assert.equal(h.posts.length, 0);
  h.state.current = null;
  assert.equal((await h.poll()).deliveryFailed, true);
  assert.equal(h.posts.length, 0);
  h.state.current = rowsByTask(task());
  h.state.rows = [cli({ startedAtMs: -1 })];
  await assert.rejects(h.poll(), /structurally incomplete/u);
  assert.equal(h.posts.length, 0);
});

test("a Hook arriving while ps is in flight cannot be retired from that observation", async t => {
  const context = await fixture(t);
  const previous = task({ task_id: "hook-before-scan", _task_updated_at_ms: NOW - 1 });
  const h = harness(context, { current: rowsByTask(previous) });
  let finishScan;
  h.opts.broker = createMacosProcessSnapshotBroker({
    env: { CODING_LIGHT_PS_BIN: "/bin/ps" },
    nowMs: h.opts.nowMs,
    execFileImpl(_command, _args, _options, callback) { finishScan = callback; },
  });

  const inFlight = createMacosClaudePoll(h.opts)();
  assert.equal(typeof finishScan, "function");
  h.state.now += 1_000;
  const concurrent = task({ task_id: "hook-during-scan", _task_updated_at_ms: h.state.now });
  h.state.current = rowsByTask(previous, concurrent);
  h.state.now += 1_000;
  // ps already passed the new process's row. A non-Claude row makes this
  // structurally complete without claiming the new Hook was absent at delivery.
  finishScan(null, "99 1 Sun Nov 1 05:30:00 2026 S ?? /synthetic/bin/codex", "");
  assert.deepEqual(await inFlight, { toolPresent: false, deliveryFailed: false });
  assert.deepEqual(h.posts.map(({ task_id, status, expected_generation }) => [
    task_id, status, expected_generation,
  ]), [[previous.task_id, "inactive", GENERATION]]);
});

test("restart adopts matching live presence, repairs same-second rows, and retires with daemon generation", async t => {
  const context = await fixture(t);
  const first = harness(context, { rows: [cli()] });
  await first.poll();
  const stored = { ...first.posts[0], _generation: GENERATION, _task_updated_at_ms: NOW - 1 };
  const restarted = harness(context, { rows: [cli()], current: rowsByTask(stored) });
  await restarted.poll();
  assert.equal(restarted.posts.length, 0);
  restarted.state.rows = [];
  await restarted.poll();
  assert.equal(restarted.posts.length, 1);
  assert.equal(restarted.posts[0].task_id, stored.task_id);
  assert.equal(restarted.posts[0].status, "inactive");
  assert.equal(restarted.posts[0].expected_generation, GENERATION);
  assert.deepEqual([...restarted.presentations.at(-1).retiring], [taskKey(stored)]);

  const borderline = harness(context, {
    rows: [cli()],
    current: rowsByTask({ ...stored, _task_updated_at_ms: START + 999 }),
  });
  await borderline.poll();
  assert.equal(borderline.posts.length, 1);
  assert.equal(borderline.posts[0].status, "idle");
});

test("same TTY replacement cannot post over a failed retirement; another terminal is independent", async t => {
  const context = await fixture(t);
  const oldTask = task();
  const replacement = cli({ startedAtMs: NOW - 1_000 });
  const unaffected = cli({ pid: 4200, terminalTty: "ttys044", startedAtMs: NOW - 1_000 });
  const h = harness(context, {
    rows: [replacement, unaffected], current: rowsByTask(oldTask),
    allowPost: event => event.status !== "inactive",
  });
  const result = await h.poll();
  assert.equal(result.deliveryFailed, true);
  assert.equal(h.posts[0].expected_generation, GENERATION);
  assert.deepEqual(h.posts.map(event => [event.status, event.terminal_tty]), [
    ["inactive", "ttys007"], ["idle", "ttys044"],
  ]);
  assert.ok(h.presentations[0].retiring.has(taskKey(oldTask)));

  h.state.allowPost = () => true;
  h.posts.length = 0;
  await h.poll();
  assert.deepEqual(h.posts.slice(0, 2).map(event => [event.status, event.terminal_tty]), [
    ["inactive", "ttys007"], ["idle", "ttys007"],
  ]);
});

test("an explicit live owner or ambiguous acknowledgement keeps direct semantics", async t => {
  const context = await fixture(t);
  const linked = task({ project_id: "new-cwd-from-hook", _linked_process_task_id: ORIGINAL_REVISION });
  const acknowledged = task({
    task_id: "existing-ack", source: "claude_code_watcher", status: "confirmed", terminal_tty: "",
    _acknowledgement: true, _task_updated_at_ms: 0,
  });
  const h = harness(context, { rows: [cli()], current: rowsByTask(linked, acknowledged) });
  await h.poll();
  assert.ok(h.posts.every(event => event.status !== "inactive"));
  assert.deepEqual([...h.presentations[0].tasks.keys()], [taskKey(linked), taskKey(acknowledged)]);
  assert.equal(h.presentations[0].retiring.size, 0);

  h.state.rows = [];
  h.posts.length = 0;
  await h.poll();
  assert.deepEqual(h.posts.map(event => event.task_id), [linked.task_id, acknowledged.task_id]);
});

test("unexpected PID, descriptor, or extra NUL field never becomes a project", async t => {
  const context = await fixture(t);
  const malformed = [
    fakeLsof(999, context.nested),
    Buffer.from(`p4000\0\nftxt\0n${context.nested}\0\n`),
    Buffer.from(`p4000\0\nfcwd\0n${context.nested}\0n${context.outer}\0\n`),
    fakeLsof(4000, `${context.nested}\nprivate-sentinel`),
  ];
  for (const lsofOutput of malformed) {
    const h = harness(context, { rows: [cli()], lsofOutput });
    await h.poll();
    assert.equal(h.posts[0].project_id, "claude-code-unlinked");
    assert.equal(h.posts[0].cwd, "");
  }
});

test("lane cancellation reaches lsof and prevents daemon activity", async t => {
  const context = await fixture(t);
  const h = harness(context, { rows: [cli()] });
  const controller = new AbortController();
  let reached;
  const entered = new Promise(resolve => { reached = resolve; });
  h.opts.execFileImpl = (_command, _args, options, callback) => {
    options.signal.addEventListener("abort", () => callback(options.signal.reason), { once: true });
    reached();
  };
  const running = createMacosClaudePoll(h.opts)({ signal: controller.signal });
  await entered;
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.reads, []);
});

test("headless Claude CLI supports existing hook liveness and only publishes process presence for delegation", async t => {
  const context = await fixture(t);
  const headless = cli({terminalTty: "??"});
  const hook = task({terminal_tty: "", _linked_process_task_id: ORIGINAL_REVISION});
  const stalePresence = task({task_id: ORIGINAL_REVISION, source: "claude_code_watcher", terminal_tty: "", status: "idle"});
  const h = harness(context, {rows: [headless], current: rowsByTask(hook, stalePresence)});
  assert.deepEqual(await h.poll(), {toolPresent: false, deliveryFailed: false});
  assert.deepEqual(h.posts.map(event => [event.task_id, event.status]), [[ORIGINAL_REVISION, "inactive"]]);
  h.state.current = rowsByTask(hook);
  h.posts.length = 0;
  h.state.rows = [cli({terminalTty: "ttys008"}), cli({pid: 12, parentPid: 1, commandName: "/synthetic/bin/codex"})];
  await h.poll();
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].orchestrator_agent, "codex-desktop");
  assert.equal(h.posts[0].delegation_origin, "agent_executor");
  assert.equal(h.posts[0].terminal_tty, "");
});

test("Claude project resolver matches when a configured search root itself is the project", async t => {
  const context = await fixture(t);
  const resolve = createClaudeProjectResolver({
    env: {
      ...context.env,
      CODING_LIGHT_PROJECT_SEARCH_ROOTS: context.project,
    },
  });
  const atRoot = await resolve(context.project);
  const atNested = await resolve(context.nested);
  assert.equal(atRoot?.projectId, "fixture-demo");
  assert.equal(atRoot?.projectPath, context.project);
  assert.deepEqual(atNested, atRoot);

  const rejectHome = createClaudeProjectResolver({
    env: {
      HOME: context.home,
      CODING_LIGHT_PROJECT_SEARCH_ROOTS: `${context.home}:/`,
    },
  });
  assert.equal(await rejectHome(context.home), null);
  assert.equal(await rejectHome("/"), null);
});

test("Claude project resolver follows verified git worktrees into covered roots and blocks spoofing or outside repos", async t => {
  const context = await fixture(t);
  const wtMeta = path.join(context.project, ".git", "worktrees", "feature_slug");
  const externalWt = path.join(context.outer, "worktrees", "demo", "feature_slug");
  const externalNested = path.join(externalWt, "packages", "web");
  const forged = path.join(context.outer, "attacker");
  const outsideRepo = path.join(context.outer, "outside_repo");
  const outsideMeta = path.join(outsideRepo, ".git", "worktrees", "in_root");
  const inRootWt = path.join(context.root, "in_root");

  for (const dir of [wtMeta, externalNested, forged, outsideMeta, inRootWt]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(path.join(externalWt, ".git"), `gitdir: ${wtMeta}\n`);
  await writeFile(path.join(wtMeta, "commondir"), "../..\n");
  await writeFile(path.join(wtMeta, "gitdir"), `${path.join(externalWt, ".git")}\n`);

  await writeFile(path.join(forged, ".git"), `gitdir: ${wtMeta}\n`);

  await writeFile(path.join(inRootWt, ".git"), `gitdir: ${outsideMeta}\n`);
  await writeFile(path.join(outsideMeta, "commondir"), "../..\n");
  await writeFile(path.join(outsideMeta, "gitdir"), `${path.join(inRootWt, ".git")}\n`);

  const resolver = createClaudeProjectResolver({ env: context.env });
  assert.deepEqual(await resolver(externalNested), {
    projectId: "fixture-demo",
    projectName: "Demo",
    projectPath: context.project,
  });
  assert.equal(await resolver(forged), null);
  const inRootResolved = await resolver(inRootWt);
  assert.equal(inRootResolved?.projectName, "in_root");
  assert.notEqual(inRootResolved?.projectPath, outsideRepo);

  // Nested symlinked `.git` inside a worktree must stop ancestor walk rather than adopting outer worktree.
  const nestedSym = path.join(externalWt, "nested_sym");
  const dummyGit = path.join(context.outer, "dummy_git");
  await mkdir(nestedSym, { recursive: true });
  await writeFile(dummyGit, "gitdir: /nonexistent\n");
  await symlink(dummyGit, path.join(nestedSym, ".git"), "file");
  assert.equal(await resolver(nestedSym), null);

  // Decomposed Unicode (NFD) search roots still match NFC-normalized worktree main repos.
  const nfdRoot = path.join(context.outer, "cafe\u0301");
  const nfdRepo = path.join(nfdRoot, "repo");
  const nfdMeta = path.join(nfdRepo, ".git", "worktrees", "slug");
  const nfdWt = path.join(context.outer, "worktrees", "nfd_slug");
  for (const dir of [nfdMeta, nfdWt]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(path.join(nfdWt, ".git"), `gitdir: ${nfdMeta}\n`);
  await writeFile(path.join(nfdMeta, "commondir"), "../..\n");
  await writeFile(path.join(nfdMeta, "gitdir"), `${path.join(nfdWt, ".git")}\n`);
  const nfdResolver = createClaudeProjectResolver({
    env: { ...context.env, CODING_LIGHT_PROJECT_SEARCH_ROOTS: nfdRoot },
  });
  const nfdResolved = await nfdResolver(nfdWt);
  assert.equal(nfdResolved?.projectName, "repo");
  assert.equal(nfdResolved?.projectPath, (await realpath(nfdRepo)).normalize("NFC"));
});

test("Claude watcher does not degrade health on stale CAS 409 but degrades on real failures", async t => {
  const context = await fixture(t);
  const staleTask = {
    project_id: "fixture-demo", project_name: "Demo", agent: "claude-code",
    task_id: ORIGINAL_REVISION, status: "running", message: "Claude running",
    cwd: context.project, terminal_tty: "ttys007", source: "claude_code_watcher",
    platform: "macos", _task_updated_at_ms: START, _generation: GENERATION,
  };
  let nextOutcome = "conflict";
  const posted = [];
  const h = harness(context, {
    rows: [],
    current: rowsByTask(staleTask),
  });
  h.opts.transport.deliverEvent = async (event, { signal }) => {
    signal?.throwIfAborted();
    posted.push(event);
    return nextOutcome;
  };
  const poll = createMacosClaudePoll(h.opts);
  const conflicted = await poll({});
  assert.equal(conflicted.deliveryFailed, false);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].status, "inactive");

  nextOutcome = "failed";
  const failed = await poll({});
  assert.equal(failed.deliveryFailed, true);
});

test("Claude watcher propagates desktop read-receipt failures to deliveryFailed and disables fastPoll when metadata access is off", async t => {
  const context = await fixture(t);
  const sessionId = "local_11111111-1111-4111-8111-111111111111";
  const scopeDir = path.join(context.home, "claude-sessions", "a".repeat(24));
  await mkdir(scopeDir, { recursive: true });
  const updated = NOW - 5_000;
  await writeFile(
    path.join(scopeDir, `${sessionId}.json`),
    JSON.stringify({ sessionId, lastFocusedAt: updated + 2_000, lastTurnEdgeAt: updated }),
  );
  const desktopTask = {
    project_id: "fixture-demo", project_name: "Demo", agent: "claude-code",
    task_id: "claude-desktop-hook", status: "waiting_confirm", message: "Done",
    cwd: context.project, terminal_tty: "", source: "claude_code_stop_hook",
    platform: "macos", _client_surface: "desktop", _host_session_id: sessionId,
    _task_updated_at_ms: updated, _generation: GENERATION,
  };

  for (const [label, receiptResponse, expectedFailed] of [
    ["stale acknowledgement 409", { ok: false, status: 409, json: async () => ({ ok: false, error: "Stale acknowledgement", code: "stale_acknowledgement" }) }, false],
    ["capacity 409", { ok: false, status: 409, json: async () => ({ ok: false, error: "Current acknowledgement capacity reached", code: "acknowledgement_capacity_reached" }) }, true],
    ["bare 409", { ok: false, status: 409, json: async () => ({ ok: false }) }, true],
    ["503 server error", { ok: false, status: 503, json: async () => ({ ok: false }) }, true],
  ]) {
    const transport = createMacosClaudeTransport({
      env: { CODING_LIGHT_ACCESS_TOKEN: "x".repeat(43) },
      fetchImpl: async (_url, init) => {
        if (!init?.method || init.method === "GET") {
          return {
            ok: true, status: 200,
            json: async () => ({
              ok: true,
              data: [{
                project_id: "fixture-demo", project_name: "Demo",
                tasks: [{
                  project_id: "fixture-demo", task_id: "claude-desktop-hook", agent: "claude-code",
                  platform: "macos", source: "claude_code_stop_hook", current_status: "waiting_confirm",
                  client_surface: "desktop", claude_desktop_session_id: sessionId,
                  generation: GENERATION, updated_at: new Date(updated).toISOString(),
                }],
              }],
              acknowledged_completions: [],
            }),
          };
        }
        const event = JSON.parse(init.body);
        if (event.source === "ui_user_ack") return receiptResponse;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const publishPresentations = createClaudePresentationPublisher({
      root: path.join(context.home, "claude-sessions"),
      readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: true }),
      transport,
    });
    const h = harness(context, { rows: [desktop()], current: rowsByTask(desktopTask) });
    const poll = createMacosClaudePoll({ ...h.opts, transport, publishPresentations });
    const outcome = await poll({});
    assert.equal(outcome.deliveryFailed, expectedFailed, label);
  }

  // When metadata access is disabled, Claude must not stay in 5s fastPoll mode for unreadable pending completions.
  const hDisabled = harness(context, { rows: [desktop()], current: rowsByTask(desktopTask) });
  const publishDisabled = createClaudePresentationPublisher({
    root: path.join(context.home, "claude-sessions"),
    readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: false }),
    transport: hDisabled.opts.transport,
  });
  const pollDisabled = createMacosClaudePoll({ ...hDisabled.opts, publishPresentations: publishDisabled });
  const disabledOutcome = await pollDisabled({});
  assert.equal(disabledOutcome.deliveryFailed, false);
  assert.equal(disabledOutcome.fastPoll, undefined);
});

test("Claude watcher stays healthy across consecutive polls after real daemon ui_user_ack and keeps serving other Claude tasks", async t => {
  const { buildDaemonApp } = await import("../../daemon/dist/app.js");
  const context = await fixture(t);
  const token = "A".repeat(43);
  const daemon = await buildDaemonApp({ accessToken: token, timeDerivedSnapshotIntervalMs: 0 });
  t.after(async () => {
    await daemon.close();
  });

  const sessionA = "local_00000000-0000-4000-8000-000000000101";
  const sessionB = "local_00000000-0000-4000-8000-000000000102";
  const sessionRoot = path.join(context.home, "claude-real-daemon-sessions");
  const scopeDir = path.join(sessionRoot, "org-12345678901234567890", "workspace-12345678901234567890");
  await mkdir(scopeDir, { recursive: true });

  const postDaemon = async (body) => daemon.inject({
    method: "POST",
    url: "/event",
    headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: body,
  });
  const getProjects = async () => daemon.inject({
    method: "GET",
    url: "/projects",
    headers: { host: "127.0.0.1", authorization: `Bearer ${token}` },
  });

  const seedA = await postDaemon({
    project_id: "fixture-demo", project_name: "Demo", agent: "claude-code", platform: "macos",
    task_id: "claude-desktop-session-a", status: "completed", message: "Reply A ready",
    source: "claude_code_stop_hook", client_surface: "desktop", claude_desktop_session_id: sessionA,
  });
  assert.equal(seedA.statusCode, 200, seedA.body);
  const seedB = await postDaemon({
    project_id: "fixture-demo", project_name: "Demo", agent: "claude-code", platform: "macos",
    task_id: "claude-desktop-session-b", status: "completed", message: "Reply B ready",
    source: "claude_code_stop_hook", client_surface: "desktop", claude_desktop_session_id: sessionB,
  });
  assert.equal(seedB.statusCode, 200, seedB.body);

  const initialSnap = (await getProjects()).json();
  const taskAInit = initialSnap.data.flatMap(p => p.tasks).find(row => row.task_id === "claude-desktop-session-a");
  const taskBInit = initialSnap.data.flatMap(p => p.tasks).find(row => row.task_id === "claude-desktop-session-b");
  assert.ok(taskAInit && taskBInit);
  const updatedA = Date.parse(taskAInit.updated_at);
  const updatedB = Date.parse(taskBInit.updated_at);

  // User has viewed session A, not yet session B.
  await writeFile(
    path.join(scopeDir, `${sessionA}.json`),
    JSON.stringify({ sessionId: sessionA, title: "Session A", lastFocusedAt: updatedA + 1_000, lastTurnEdgeAt: updatedA }),
  );
  await writeFile(
    path.join(scopeDir, `${sessionB}.json`),
    JSON.stringify({ sessionId: sessionB, title: "Session B", lastFocusedAt: updatedB - 10_000, lastTurnEdgeAt: updatedB }),
  );

  const transport = createMacosClaudeTransport({
    env: { CODING_LIGHT_ACCESS_TOKEN: token },
    fetchImpl: async (url, init = {}) => {
      const parsed = new URL(url);
      const res = await daemon.inject({
        method: init.method ?? "GET",
        url: `${parsed.pathname}${parsed.search}`,
        headers: { host: "127.0.0.1", ...init.headers },
        payload: init.body,
      });
      return {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        json: async () => res.json(),
      };
    },
  });
  const publishPresentations = createClaudePresentationPublisher({
    root: sessionRoot,
    readRuntimeConfig: async () => ({ claudeConversationMetadataAccessEnabled: true }),
    transport,
  });

  let currentNow = Math.max(updatedA, updatedB) + 5_000;
  let currentRows = [desktop({ startedAtMs: Math.floor((currentNow - 20_000) / 1000) * 1000 })];
  const poll = createMacosClaudePoll({
    env: context.env,
    broker: { getSnapshot: async () => ({ rows: currentRows, collectedAtMs: currentNow }) },
    transport,
    publishPresentations,
    nowMs: () => currentNow,
  });

  // Poll 1: confirms Session A; daemon now holds Session A in BOTH data (confirmed) and acknowledged_completions.
  const first = await poll({});
  assert.equal(first.deliveryFailed, false);
  const afterFirst = (await getProjects()).json();
  assert.equal(
    afterFirst.data.flatMap(p => p.tasks).find(row => row.task_id === "claude-desktop-session-a")?.current_status,
    "confirmed",
  );
  assert.ok(
    afterFirst.acknowledged_completions.some(row => row.task_id === "claude-desktop-session-a"),
    "daemon keeps an acknowledged_completions record alongside the confirmed desktop task",
  );

  // Poll 2: user now views Session B; snapshot containing both confirmed Session A and its acknowledgement must parse cleanly and confirm Session B.
  await writeFile(
    path.join(scopeDir, `${sessionB}.json`),
    JSON.stringify({ sessionId: sessionB, title: "Session B", lastFocusedAt: updatedB + 1_000, lastTurnEdgeAt: updatedB }),
  );
  currentNow += 5_000;
  const second = await poll({});
  assert.equal(second.deliveryFailed, false);
  const afterSecond = (await getProjects()).json();
  assert.equal(
    afterSecond.data.flatMap(p => p.tasks).find(row => row.task_id === "claude-desktop-session-b")?.current_status,
    "confirmed",
  );

  // Poll 3: Claude Desktop exits; watcher cleanly retires both confirmed+acknowledged tasks against the real daemon.
  currentRows = [];
  currentNow = Date.now() + 60_000;
  const third = await poll({});
  assert.equal(third.deliveryFailed, false);
  const afterExit = (await getProjects()).json();
  assert.deepEqual(
    afterExit.data.flatMap(p => p.tasks).filter(row => row.agent === "claude-code"),
    [],
  );
  assert.deepEqual(
    afterExit.acknowledged_completions.filter(row => row.agent === "claude-code"),
    [],
  );
});

test("Claude watcher requests fresh broker headroom so shared 15s cache boundary never stalls a poll", async t => {
  const context = await fixture(t);
  let nowMs = START + 20_000;
  let psCalls = 0;
  const broker = createMacosProcessSnapshotBroker({
    env: { CODING_LIGHT_PS_BIN: "/bin/ps" },
    nowMs: () => nowMs,
    execFileImpl: (_cmd, _args, _opts, callback) => {
      psCalls += 1;
      callback(null, "  4000 12 Thu Jul 30 09:00:00 2026 S+ ttys007 /synthetic/bin/claude\n", "");
    },
  });
  // Another lane warms the shared broker at t = 0.
  await broker.getSnapshot();
  assert.equal(psCalls, 1);

  // 14 seconds later (only 1s left in the 15s TTL), Claude polls and must refresh proactively rather than failing its freshness check.
  nowMs += 14_000;
  const poll = createMacosClaudePoll({
    env: context.env,
    nowMs: () => nowMs,
    broker,
    transport: {
      async readTasks() { return new Map(); },
      async postEvent() { return true; },
    },
    publishPresentations: async () => {},
    execFileImpl(_cmd, args, _opts, callback) {
      callback(null, fakeLsof(args[2], context.nested));
    },
  });
  const outcome = await poll({});
  assert.equal(outcome.deliveryFailed, false);
  assert.equal(psCalls, 2);
});
