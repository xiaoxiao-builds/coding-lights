import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  MACOS_PROCESS_SNAPSHOT_MAX_BYTES,
  MACOS_PROCESS_SNAPSHOT_ROW_LIMIT,
  MACOS_PROCESS_SNAPSHOT_TIMEOUT_MS,
  MACOS_PROCESS_SNAPSHOT_TTL_MS,
  createMacosProcessSnapshotBroker,
  isNestedMacosCliProcess,
  parseMacosProcessSnapshot,
  resolveMacosProcessOrchestration,
} from "../src/macos/process-snapshot-broker.mjs";

const PROCESS_TABLE = [
  "  110 1 Thu Jul 30 09:00:00 2026 S ?? /Applications/Codex.app/Contents/MacOS/Codex",
  "  220 110 Thu Jul 30 09:01:00 2026 R+ ttys001 /usr/local/bin/cursor-agent",
].join("\n");

const ENV = {
  CODING_LIGHT_PS_BIN: "/bin/ps",
  PATH: "/must/not/be-used",
  TZ: "America/New_York",
};

test("macOS process broker shares one bounded ps snapshot across Codex and Cursor", async () => {
  const calls = [];
  const broker = createMacosProcessSnapshotBroker({
    env: ENV,
    nowMs: () => 1_000,
    execFileImpl: (command, args, options, callback) => {
      calls.push({ command, args, options });
      callback(null, PROCESS_TABLE, "");
    },
  });

  const [codexTable, cursorTable, snapshot] = await Promise.all([
    broker.getSnapshot(),
    broker.getSnapshot(),
    broker.getSnapshot(),
  ]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/bin/ps");
  assert.deepEqual(calls[0].args, [
    "-axo",
    "pid=,ppid=,lstart=,state=,tty=,comm=",
  ]);
  assert.equal(calls[0].options.timeout, MACOS_PROCESS_SNAPSHOT_TIMEOUT_MS);
  assert.equal(calls[0].options.maxBuffer, MACOS_PROCESS_SNAPSHOT_MAX_BYTES);
  assert.equal(calls[0].options.env.LANG, "en_US.UTF-8");
  assert.equal(calls[0].options.env.LC_ALL, "en_US.UTF-8");
  assert.equal(calls[0].options.env.TZ, "UTC0");
  assert.equal(ENV.TZ, "America/New_York");
  assert.equal(snapshot.rows[0].startedAtMs, Date.UTC(2026, 6, 30, 9));
  assert.equal(snapshot.rows[1].startedAtMs, Date.UTC(2026, 6, 30, 9, 1));
  assert.equal(snapshot.rows[1].parentPid, 110);
  assert.equal(snapshot.rows[1].state, "R+");
  assert.strictEqual(codexTable, snapshot);
  assert.strictEqual(cursorTable, snapshot);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.rows), true);
  assert.equal(Object.isFrozen(snapshot.rows[0]), true);
});

test("macOS process broker refreshes only after its exact 15-second memory TTL", async () => {
  let nowMs = 10_000;
  let calls = 0;
  const broker = createMacosProcessSnapshotBroker({
    env: ENV,
    nowMs: () => nowMs,
    execFileImpl: (_command, _args, _options, callback) => {
      calls += 1;
      callback(null, PROCESS_TABLE, "");
    },
  });

  await broker.getSnapshot();
  nowMs += MACOS_PROCESS_SNAPSHOT_TTL_MS - 1;
  await broker.getSnapshot();
  await broker.getSnapshot();
  assert.equal(calls, 1);

  nowMs += 1;
  await broker.getSnapshot();
  assert.equal(calls, 2);
});

test("macOS process broker coalesces in-flight failures without caching them across later polls", async () => {
  let nowMs = 20_000;
  let calls = 0;
  const failure = new Error("ps unavailable");
  const broker = createMacosProcessSnapshotBroker({
    env: ENV,
    nowMs: () => nowMs,
    execFileImpl: (_command, _args, _options, callback) => {
      calls += 1;
      if (calls === 1) {
        setImmediate(() => callback(failure, "", ""));
        return;
      }
      callback(null, PROCESS_TABLE, "");
    },
  });

  const simultaneous = await Promise.allSettled([
    broker.getSnapshot(),
    broker.getSnapshot(),
    broker.getSnapshot(),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(simultaneous.map((result) => result.status), [
    "rejected",
    "rejected",
    "rejected",
  ]);
  assert.equal(simultaneous.every((result) => result.reason === failure), true);

  // A subsequent call after the failure settles must retry immediately instead of poisoning other lanes for 15s.
  nowMs += 100;
  assert.match((await broker.getSnapshot()).rows[0].commandName, /Codex\.app/u);
  assert.equal(calls, 2);
});

test("macOS process broker clear() isolates stale in-flight fetches by generation", async () => {
  let nowMs = 30_000;
  const callbacks = [];
  const broker = createMacosProcessSnapshotBroker({
    env: ENV,
    nowMs: () => nowMs,
    execFileImpl: (_command, _args, _options, callback) => {
      callbacks.push(callback);
    },
  });

  const stalePromise = broker.getSnapshot();
  assert.equal(callbacks.length, 1);

  broker.clear();
  nowMs += 500;
  const freshPromise = broker.getSnapshot();
  assert.equal(callbacks.length, 2, "clear() must not let a post-wake caller coalesce onto a pre-wake fetch");

  // Stale fetch completes first — it must not populate cache or answer the fresh caller.
  callbacks[0](null, PROCESS_TABLE, "");
  const staleResult = await stalePromise;
  assert.equal(staleResult.collectedAtMs, 30_000);

  // Fresh fetch completes second with newer collectedAtMs and populates the cache.
  const freshTable = "  210 1 Thu Jul 30 09:05:00 2026 S+ ttys009 /usr/local/bin/claude";
  callbacks[1](null, freshTable, "");
  const freshResult = await freshPromise;
  assert.equal(freshResult.collectedAtMs, 30_500);
  assert.equal(freshResult.rows[0].pid, 210);

  // Cached snapshot must be the fresh post-wake snapshot, not the stale one.
  const cached = await broker.getSnapshot();
  assert.equal(cached.collectedAtMs, 30_500);
  assert.equal(cached.rows[0].pid, 210);
});

test("macOS process broker refreshes near-expiring cache for minRemainingTtlMs and coalesces callers", async () => {
  let nowMs = 50_000;
  const callbacks = [];
  const broker = createMacosProcessSnapshotBroker({
    env: ENV,
    nowMs: () => nowMs,
    execFileImpl: (_command, _args, _options, callback) => {
      callbacks.push(callback);
    },
  });

  // Initial fetch populates cache at t = 50_000 (expires at 65_000).
  const initialPromise = broker.getSnapshot();
  assert.equal(callbacks.length, 1);
  callbacks[0](null, PROCESS_TABLE, "");
  const initial = await initialPromise;
  assert.equal(initial.collectedAtMs, 50_000);

  // At t = 56_000 (9s remaining >= 8s minRemainingTtlMs), cached snapshot is reused without re-running ps.
  nowMs = 56_000;
  const reused = await broker.getSnapshot({ minRemainingTtlMs: 8_000 });
  assert.strictEqual(reused, initial);
  assert.equal(callbacks.length, 1);

  // At t = 58_000 (7s remaining < 8s minRemainingTtlMs), caller triggers one fresh fetch and concurrent callers coalesce.
  nowMs = 58_000;
  const refreshA = broker.getSnapshot({ minRemainingTtlMs: 8_000 });
  const refreshB = broker.getSnapshot({ minRemainingTtlMs: 8_000 });
  assert.equal(callbacks.length, 2);
  callbacks[1](null, PROCESS_TABLE, "");
  const [freshA, freshB] = await Promise.all([refreshA, refreshB]);
  assert.strictEqual(freshA, freshB);
  assert.equal(freshA.collectedAtMs, 58_000);
});

test("macOS process broker fails closed on ambient commands or malformed snapshots", async () => {
  let executed = false;
  const ambientBroker = createMacosProcessSnapshotBroker({
    env: { CODING_LIGHT_PS_BIN: "ps" },
    execFileImpl: () => {
      executed = true;
    },
  });
  await assert.rejects(
    ambientBroker.getSnapshot(),
    /platform command is unavailable/u,
  );
  assert.equal(executed, false);

  for (const [label, input, pattern] of [
    [
      "malformed",
      "not-a-process-row",
      /row 1 is malformed/u,
    ],
    [
      "empty",
      "",
      /returned no structured rows/u,
    ],
    [
      "duplicate PID",
      `${PROCESS_TABLE}\n  110 1 Thu Jul 30 09:00:00 2026 Z ?? /bin/other`,
      /repeats PID 110/u,
    ],
    [
      "invalid TTY",
      "  110 1 Thu Jul 30 09:00:00 2026 S tty@invalid /bin/tool",
      /invalid TTY/u,
    ],
    [
      "invalid date",
      "  110 1 Thu Feb 30 09:00:00 2026 S ?? /bin/tool",
      /invalid start identity/u,
    ],
    [
      "oversized command",
      `  110 1 Thu Jul 30 09:00:00 2026 S ?? /${"x".repeat(1_024)}`,
      /invalid command/u,
    ],
    [
      "invalid PPID",
      "  110 110 Thu Jul 30 09:00:00 2026 S ?? /bin/tool",
      /invalid parent or state/u,
    ],
    [
      "missing state",
      "  110 1 Thu Jul 30 09:00:00 2026 ?? /bin/tool",
      /malformed/u,
    ],
  ]) {
    assert.throws(
      () => parseMacosProcessSnapshot(input),
      pattern,
      label,
    );
  }

  const overflow = Array.from(
    { length: MACOS_PROCESS_SNAPSHOT_ROW_LIMIT + 1 },
    (_, index) => (
      `  ${index + 1} 0 Thu Jul 30 09:00:00 2026 S ?? /bin/tool-${index}`
    ),
  ).join("\n");
  assert.throws(
    () => parseMacosProcessSnapshot(overflow),
    /exceeded its bounded row limit/u,
  );
});

test("macOS process broker has no persistence or database dependency", () => {
  const source = fs.readFileSync(
    new URL("../src/macos/process-snapshot-broker.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /node:fs|writeFile|appendFile|createWriteStream/u);
  assert.doesNotMatch(source, /sqlite|database|leveldb/iu);
});

test("snapshot UTC start seconds remain distinct across the local DST fall-back", () => {
  const first = "  110 1 Sun Nov 1 05:30:00 2026 S+ ttys001 /synthetic/bin/claude";
  const second = "  110 1 Sun Nov 1 06:30:00 2026 S+ ttys001 /synthetic/bin/claude";
  const [before] = parseMacosProcessSnapshot(first);
  const [after] = parseMacosProcessSnapshot(second);
  assert.equal(before.startedAtMs, 1_793_511_000_000);
  assert.equal(after.startedAtMs, 1_793_514_600_000);
  assert.equal(before.terminalTty, after.terminalTty);
  assert.equal(before.pid, after.pid);
});

test("cancelling Claude's snapshot wait leaves the same in-flight scan for Codex and Cursor", async () => {
  let completePs;
  const broker = createMacosProcessSnapshotBroker({
    env: ENV,
    execFileImpl(_command, _args, options, callback) {
      assert.equal(completePs, undefined);
      assert.equal(options.signal, undefined, "a waiter cannot cancel the shared ps command");
      completePs = callback;
    },
  });
  const claude = new AbortController();
  const cancelled = broker.getSnapshot({ signal: claude.signal });
  const peer = broker.getSnapshot();
  const cursor = broker.getSnapshot();
  claude.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  completePs(null, PROCESS_TABLE, "");
  assert.equal((await peer).rows[1].parentPid, 110);
  assert.match((await cursor).rows[1].commandName, /cursor-agent/u);
  assert.equal(await broker.getSnapshot(), await peer);
});

test("a slow ps snapshot retains the start cut for authority and TTL", async () => {
  let now = 2_000;
  let calls = 0;
  const broker = createMacosProcessSnapshotBroker({
    env: ENV,
    nowMs: () => now,
    execFileImpl(_command, _args, _options, callback) {
      calls += 1;
      now += 2_000;
      callback(null, PROCESS_TABLE, "");
    },
  });
  assert.equal((await broker.getSnapshot()).collectedAtMs, 2_000);
  now = 16_999;
  await broker.getSnapshot();
  assert.equal(calls, 1);
  now = 17_000;
  assert.equal((await broker.getSnapshot()).collectedAtMs, 17_000);
  assert.equal(calls, 2);
});

test("process orchestration resolves outermost AI executor and stops at interactive terminals", () => {
  const rows = [
    { pid: 10, parentPid: 1, commandName: "/Applications/Antigravity.app/Contents/Resources/bin/language_server" },
    { pid: 11, parentPid: 10, commandName: "/bin/zsh" },
    { pid: 12, parentPid: 11, commandName: "/usr/local/bin/codex" },
    { pid: 13, parentPid: 12, commandName: "/bin/sh" },
    { pid: 14, parentPid: 13, commandName: "/usr/local/bin/claude" },
    { pid: 20, parentPid: 1, commandName: "/Applications/Cursor.app/Contents/MacOS/Cursor" },
    { pid: 21, parentPid: 20, commandName: "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)" },
    { pid: 22, parentPid: 21, commandName: "/bin/zsh" },
    { pid: 23, parentPid: 22, commandName: "/usr/local/bin/codex" },
    { pid: 25, parentPid: 1, commandName: "/Applications/Antigravity.app/Contents/MacOS/Antigravity" },
    { pid: 26, parentPid: 25, commandName: "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper" },
    { pid: 27, parentPid: 26, commandName: "/bin/zsh" },
    { pid: 28, parentPid: 27, commandName: "/usr/local/bin/codex" },
    { pid: 30, parentPid: 1, commandName: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" },
    { pid: 31, parentPid: 30, commandName: "/usr/local/bin/claude" },
    { pid: 32, parentPid: 31, commandName: "/usr/local/bin/codex" },
    { pid: 40, parentPid: 1, commandName: "/usr/local/bin/language_server" },
    { pid: 41, parentPid: 40, commandName: "/usr/local/bin/codex" },
    { pid: 42, parentPid: 1, commandName: "/Applications/Codex.app/Contents/Resources/node" },
    { pid: 43, parentPid: 42, commandName: "/usr/local/bin/claude" },
    { pid: 44, parentPid: 1, commandName: "/Applications/Codex.app/Contents/Resources/codex-tools/node" },
    { pid: 45, parentPid: 44, commandName: "/usr/local/bin/claude" },
  ];
  assert.deepEqual(
    resolveMacosProcessOrchestration(rows, 14, { selfAgent: "claude-code" }),
    { orchestratorAgent: "antigravity", delegationOrigin: "agent_executor" },
  );
  assert.deepEqual(
    resolveMacosProcessOrchestration(rows, 12, { selfAgent: "codex-desktop" }),
    { orchestratorAgent: "antigravity", delegationOrigin: "agent_executor" },
  );
  assert.equal(resolveMacosProcessOrchestration(rows, 23, { selfAgent: "codex-desktop" }), null);
  assert.equal(resolveMacosProcessOrchestration(rows, 28, { selfAgent: "codex-desktop" }), null);
  assert.deepEqual(
    resolveMacosProcessOrchestration(rows, 32, { selfAgent: "codex-desktop" }),
    { orchestratorAgent: "claude-code", delegationOrigin: "agent_executor" },
  );
  assert.equal(resolveMacosProcessOrchestration(rows, 41, { selfAgent: "codex-desktop" }), null);
  assert.equal(resolveMacosProcessOrchestration(rows, 43, { selfAgent: "claude-code" }), null);
  assert.equal(resolveMacosProcessOrchestration(rows, 45, { selfAgent: "claude-code" }), null);
});

test("nested CLI deduplication applies uniformly across Codex, Claude, Cursor, and Antigravity", () => {
  const rows = [
    { pid: 100, parentPid: 1, commandName: "/Applications/Antigravity.app/Contents/Resources/bin/language_server" },
    { pid: 101, parentPid: 100, commandName: "/bin/zsh" },
    { pid: 102, parentPid: 101, commandName: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex" },
    { pid: 103, parentPid: 102, commandName: "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl" },
    { pid: 104, parentPid: 103, commandName: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex" },
    { pid: 200, parentPid: 1, commandName: "/usr/local/bin/claude" },
    { pid: 201, parentPid: 200, commandName: "/bin/sh" },
    { pid: 202, parentPid: 201, commandName: "/Users/example/.local/share/claude/versions/2.1.0" },
    { pid: 300, parentPid: 1, commandName: "/usr/local/bin/cursor-agent" },
    { pid: 301, parentPid: 300, commandName: "/usr/local/bin/cursor-agent" },
    { pid: 400, parentPid: 1, commandName: "/usr/local/bin/agy" },
    { pid: 401, parentPid: 400, commandName: "/usr/local/bin/agy" },
    // Interactive terminal barrier breaks nesting
    { pid: 500, parentPid: 102, commandName: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" },
    { pid: 501, parentPid: 500, commandName: "/usr/local/bin/codex" },
  ];
  assert.equal(isNestedMacosCliProcess(rows, 102, "codex-desktop"), false);
  assert.equal(isNestedMacosCliProcess(rows, 104, "codex-desktop"), true);
  assert.equal(isNestedMacosCliProcess(rows, 200, "claude-code"), false);
  assert.equal(isNestedMacosCliProcess(rows, 202, "claude-code"), true);
  assert.equal(isNestedMacosCliProcess(rows, 300, "grok-build"), false);
  assert.equal(isNestedMacosCliProcess(rows, 301, "grok-build"), true);
  assert.equal(isNestedMacosCliProcess(rows, 400, "antigravity"), false);
  assert.equal(isNestedMacosCliProcess(rows, 401, "antigravity"), true);
  assert.equal(isNestedMacosCliProcess(rows, 501, "codex-desktop"), false);
  // Candidate-scoped dedupe never drops a child when its ancestor isn't tracked as a candidate
  const versionedTree = [
    { pid: 600, parentPid: 1, commandName: "/Users/example/.local/share/claude/versions/2.1.0" },
    { pid: 601, parentPid: 600, commandName: "/usr/local/bin/claude" },
  ];
  assert.equal(
    isNestedMacosCliProcess(versionedTree, 601, "claude-code", { candidatePids: new Set([601]) }),
    false,
  );
  assert.equal(
    isNestedMacosCliProcess(versionedTree, 601, "claude-code", { candidatePids: new Set([600, 601]) }),
    true,
  );
});
