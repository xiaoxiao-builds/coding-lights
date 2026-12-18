import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  CodexReportTracker,
  type CodexAdaptivePollerOptions,
  codexCliTaskIdFromProcess,
  codexDesktopLogProcessIds,
  codexDesktopProcessIds,
  codexDesktopPresenceReports,
  codexLogDayDirectory,
  codexPollDelayMs,
  codexReportIsDue,
  createCodexAdaptivePoller,
  deliverCodexEvent,
  findCodexCliProjectSessions,
  markInactiveCodexTasks,
  resolveCodexProcessCwdWithCache,
  runCodexPoll,
} from "./watcher.js";
import {
  processRow,
} from "./__tests__/watcher-fixture.js";

test("identifies only the desktop app process used by structured view logs", () => {
  const rows = [
    processRow(99867, "??", "Sun Aug 2 02:58:46 2026", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"),
    processRow(99868, "??", "Sun Aug 2 02:58:47 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-code-mode-host"),
    processRow(99869, "ttys001", "Sun Aug 2 02:58:48 2026", "/usr/local/bin/codex"),
  ];
  assert.deepEqual([...codexDesktopProcessIds(rows)], [99867]);
  const cliRows = [
    processRow(99868, "ttys004", "Sun Aug 2 02:58:47 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex-code-mode-host"),
    processRow(99869, "ttys004", "Sun Aug 2 02:58:48 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
  ];
  assert.deepEqual([...codexDesktopProcessIds(cliRows)], []);
});

test("ChatGPT desktop creates Codex presence while headless CLI creates no independent project", async () => {
  const table = [
    processRow(4100, "??", "Sun Aug 2 02:58:46 2026", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"),
    processRow(4101, "??", "Sun Aug 2 02:58:47 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    processRow(4102, "??", "Sun Aug 2 02:58:48 2026", "/synthetic/bin/codex"),
    processRow(4103, "??", "Sun Aug 2 02:58:49 2026", "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/158.0.8127.89/Helpers/Codex (Aperitif).app/Contents/MacOS/Codex (Aperitif)"),
    processRow(4104, "??", "Sun Aug 2 02:58:50 2026", "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/158.0.8127.89/Helpers/Codex (Aperitif Renderer).app/Contents/MacOS/Codex (Aperitif Renderer)"),
    processRow(4105, "??", "Sun Aug 2 02:58:51 2026", "/Other/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/158.0.8127.89/Helpers/Codex (Aperitif).app/Contents/MacOS/Codex (Aperitif)"),
  ];
  const presence = codexDesktopPresenceReports(table);
  assert.equal(presence.length, 1);
  assert.equal(presence[0]?.projectIdOverride, "codex-desktop-presence");
  assert.equal(presence[0]?.status, "idle");
  assert.deepEqual([...codexDesktopProcessIds(table)], [4100]);
  assert.deepEqual([...codexDesktopLogProcessIds(table)], [4100, 4103]);
  assert.deepEqual(await findCodexCliProjectSessions(table, 0, async () => assert.fail("unexpected cwd read")), []);
  const delegated = await findCodexCliProjectSessions(table, 0, async proc => {
    assert.equal(proc.pid, 4102);
    return process.cwd();
  }, {}, pid => ({ orchestratorAgent: pid === 4101 ? "codex-desktop" : "claude-code", delegationOrigin: "agent_executor" }));
  assert.equal(delegated.length, 1);
  assert.equal(delegated[0].orchestratorAgent, "claude-code");
  assert.equal(delegated[0].delegationOrigin, "agent_executor");
  assert.equal(delegated[0].terminalTty, undefined);
  assert.match(delegated[0].taskId ?? "", /^codex-cli-process-4102-/u);

  const ptyRows = [
    processRow(4110, "ttys008", "Sun Aug 2 02:58:48 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/../CodexCLI.app/Contents/MacOS/codex"),
    processRow(4111, "ttys009", "Sun Aug 2 02:58:49 2026", "/synthetic/bin/codex"),
  ];
  const mixed = await findCodexCliProjectSessions(
    ptyRows,
    0,
    async () => process.cwd(),
    {},
    pid => (pid === 4110 ? { orchestratorAgent: "antigravity", delegationOrigin: "agent_executor" } : null),
  );
  const byOrigin = new Map(mixed.map(item => [item.delegationOrigin ?? "interactive", item]));
  assert.equal(byOrigin.get("agent_executor")?.terminalTty, undefined);
  assert.match(byOrigin.get("agent_executor")?.taskId ?? "", /^codex-cli-process-4110-/u);
  assert.equal(byOrigin.get("interactive")?.terminalTty, "ttys009");
  assert.match(byOrigin.get("interactive")?.taskId ?? "", /^codex-cli-tty-ttys009-/u);
});

test("filters nested child codex CLI workers so one terminal reports a single root session", async () => {
  const rows = [
    processRow(19982, "ttys004", "Thu Nov 26 17:34:39 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    processRow(83554, "ttys004", "Thu Nov 26 17:50:14 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    processRow(83555, "ttys004", "Thu Nov 26 17:50:14 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
  ];
  const probedPids: number[] = [];
  const sessions = await findCodexCliProjectSessions(
    rows,
    Date.now(),
    async (proc) => {
      probedPids.push(proc.pid);
      return "/Users/example/demo-repo";
    },
    { homeDir: "/Users/example", isDirectory: () => true },
    undefined,
    (pid) => pid === 83554 || pid === 83555,
  );
  assert.deepEqual(probedPids, [19982]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.terminalTty, "ttys004");
});

test("keeps one exact Codex desktop process as presence without inventing a project", () => {
  const row = processRow(99867, "??", "Sun Aug 2 02:58:46 2026", "/Applications/Codex.app/Contents/MacOS/Codex");
  const other = processRow(99868, "??", "Sun Aug 2 02:58:47 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-code-mode-host");
  const [presence] = codexDesktopPresenceReports([row, other]);
  assert.equal(presence.projectIdOverride, "codex-desktop-presence");
  assert.equal(presence.projectPath, "");
  assert.equal(presence.status, "idle");
  assert.match(presence.taskId, /^codex-desktop-process-99867-[0-9a-f]{16}$/u);
  assert.deepEqual(codexDesktopPresenceReports([row, other]), [presence]);
  assert.notEqual(codexDesktopPresenceReports(
    [{ ...row, startIdentity: other.startIdentity }],
  )[0]?.taskId, presence.taskId);
  assert.deepEqual(codexDesktopPresenceReports([other]), []);
});

test("fails closed for a Codex CLI process without a resolvable current cwd", async () => {
  const rows =
    [processRow(4100, "ttys004", "Thu Jul 30 09:00:00 2026", "/usr/local/bin/codex")];
  await assert.rejects(
    findCodexCliProjectSessions(rows, Date.now(), async () => null),
    /cwd is unavailable for PID 4100/u,
  );

  const homeDir = path.resolve(path.sep, "Users", "fixture");
  const projectPath = path.join(homeDir, "work", "codex-cli-fixture");
  const projectPathProbe = {
    homeDir,
    isDirectory: (candidatePath: string) => candidatePath === projectPath,
  };
  const cliProcess = {
    pid: 4100,
    terminalTty: "ttys004",
    startIdentity: "Thu Jul 30 09:00:00 2026",
    executable: "/usr/local/bin/codex",
    source: "cli" as const,
  };
  assert.deepEqual(
    await findCodexCliProjectSessions(
      rows,
      Date.now(),
      async () => projectPath,
      projectPathProbe,
    ),
    [{
      projectPath,
      projectName: path.basename(projectPath),
      taskId: codexCliTaskIdFromProcess(cliProcess),
      terminalTty: "ttys004",
    }],
  );
});

test("uses only a structured process cwd and ignores command-like launchers", async () => {
  const homeDir = path.resolve(path.sep, "Users", "fixture");
  const projectPath = path.join(homeDir, "work", "codex-cli-fixture");
  const projectPathProbe = {
    homeDir,
    isDirectory: (candidatePath: string) => candidatePath === projectPath,
  };
  let cwdReads = 0;
  const signals = await findCodexCliProjectSessions(
    [processRow(4200, "ttys005", "Thu Jul 30 09:00:01 2026", "/usr/local/bin/codex")],
    Date.now(),
    async () => {
      cwdReads += 1;
      return projectPath;
    },
    projectPathProbe,
  );
  assert.equal(cwdReads, 1);
  assert.equal(signals[0]?.projectPath, projectPath);
  assert.equal(signals[0]?.terminalTty, "ttys005");
  assert.deepEqual(
    await findCodexCliProjectSessions(
      [processRow(4201, "ttys006", "Thu Jul 30 09:00:02 2026", "/usr/local/bin/node")],
      Date.now(),
      async () => projectPath,
      projectPathProbe,
    ),
    [],
  );
});

test("rejects an overflowing Codex CLI snapshot before inactive reconciliation", async () => {
  const projectPath = process.cwd();
  const rows = Array.from({ length: 80 }, (_, index) =>
    processRow(5000 + index, `ttys${String(index).padStart(3, "0")}`, "Thu Jul 30 09:00:03 2026", "/usr/local/bin/codex")
  );
  await assert.rejects(
    findCodexCliProjectSessions(
      rows,
      Date.now(),
      async () => projectPath,
    ),
    /exceeded its bounded current-state limit/u,
  );
});

test("Codex cwd cache invalidates the same PID on an exact process start change", async () => {
  const cache = new Map();
  let reads = 0;
  const readCwd = async () => {
    reads += 1;
    return `/Users/fixture/work/project-${reads}`;
  };
  const processRow = {
    pid: 4200,
    terminalTty: "ttys005",
    startIdentity: "Thu Jul 30 09:00:01 2026",
    executable: "/usr/local/bin/codex",
    source: "cli" as const,
  };

  assert.equal(await resolveCodexProcessCwdWithCache(processRow, {
    cache,
    nowMs: 1_000,
    readCwd,
  }), "/Users/fixture/work/project-1");
  assert.equal(await resolveCodexProcessCwdWithCache(processRow, {
    cache,
    nowMs: 2_000,
    readCwd,
  }), "/Users/fixture/work/project-1");
  assert.equal(reads, 1);

  assert.equal(await resolveCodexProcessCwdWithCache({
    ...processRow,
    startIdentity: "Thu Jul 30 09:00:02 2026",
  }, {
    cache,
    nowMs: 2_001,
    readCwd,
  }), "/Users/fixture/work/project-2");
  assert.equal(reads, 2);
  assert.equal(cache.size, 1);
});

test("Codex cwd cache does not turn a transient read failure into cached absence", async () => {
  const cache = new Map();
  const processRow = {
    pid: 4200,
    terminalTty: "ttys005",
    startIdentity: "Thu Jul 30 09:00:01 2026",
    executable: "/usr/local/bin/codex",
    source: "cli" as const,
  };

  await assert.rejects(
    resolveCodexProcessCwdWithCache(processRow, {
      cache,
      readCwd: async () => {
        throw new Error("lsof unavailable");
      },
    }),
    /cwd read failed for PID 4200: lsof unavailable/u,
  );
  assert.equal(cache.size, 0);
});

test("Codex task identity distinguishes exact process starts for a reused PID and TTY", () => {
  const processRow = {
    pid: 4200,
    terminalTty: "ttys005",
    startIdentity: "Thu Jul 30 09:00:01 2026",
    executable: "/usr/local/bin/codex",
    source: "cli" as const,
  };
  const firstTaskId = codexCliTaskIdFromProcess(processRow);
  const reusedTaskId = codexCliTaskIdFromProcess({
    ...processRow,
    startIdentity: "Thu Jul 30 09:00:02 2026",
  });
  const simultaneousTaskId = codexCliTaskIdFromProcess({
    ...processRow,
    pid: 4201,
  });

  assert.match(firstTaskId, /^codex-cli-tty-ttys005-[0-9a-f]{16}$/u);
  assert.notEqual(reusedTaskId, firstTaskId);
  assert.notEqual(simultaneousTaskId, firstTaskId);
});

test("Codex polling fails closed without a structured process snapshot", async () => {
  await assert.rejects(
    runCodexPoll(undefined as never),
    /requires a structured process snapshot/u,
  );
  await assert.rejects(
    runCodexPoll({} as never),
    /requires a structured process snapshot/u,
  );
});

test("Codex brokered polling fails closed when a CLI workspace cannot be resolved", async () => {
  await assert.rejects(
    runCodexPoll({
      snapshot: { collectedAtMs: Date.now(), rows: [processRow(4100, "ttys004", "Thu Jul 30 09:00:00 2026", "/usr/local/bin/codex")] },
      resolveProcessCwd: async () => null,
    }),
    /cwd is unavailable for PID 4100/u,
  );
});

test("uses adaptive Codex polling delays and caps failure backoff", () => {
  assert.equal(codexPollDelayMs("active", 0), 5_000);
  assert.equal(codexPollDelayMs("present_idle", 0), 15_000);
  assert.equal(codexPollDelayMs("absent", 0), 60_000);
  assert.equal(codexPollDelayMs("active", 1), 15_000);
  assert.equal(codexPollDelayMs("active", 2), 30_000);
  assert.equal(codexPollDelayMs("active", 4), 120_000);
  assert.equal(codexPollDelayMs("absent", 1), 60_000);
  assert.equal(codexPollDelayMs("absent", 2), 120_000);
  assert.equal(codexPollDelayMs("absent", 20), 120_000);
});

test("schedules the next Codex poll only after the previous adaptive poll settles", async (t) => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const outcomes = ["active", "present_idle", "absent"] as const;
  let calls = 0;
  const fixture = codexPollerFixture(t, async () => {
    const activity = outcomes[calls++];
    await pending;
    return { activity, healthy: true };
  });
  const started = fixture.poller.start();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.deepEqual(fixture.scheduledDelays(), []);
  } finally {
    finish();
  }
  await started;
  assert.deepEqual(fixture.scheduledDelays(), [5_000]);
  await fixture.fireNext();
  assert.deepEqual(fixture.scheduledDelays(), [15_000]);
  await fixture.fireNext();
  assert.deepEqual(fixture.scheduledDelays(), [60_000]);
});

function codexPollerFixture(
  t: TestContext,
  poll: CodexAdaptivePollerOptions["poll"],
  isWatchEnabled = () => true,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-poller-"));
  let now = Date.UTC(2026, 10, 30, 12);
  fs.mkdirSync(codexLogDayDirectory(root, now), { recursive: true });

  const timers = new Map<() => void, number>();
  let emitLog: (() => void) | undefined;
  let watchCount = 0;
  let logWakes = 0;
  const healthReports: boolean[] = [];
  t.mock.method(fs, "watch", (
    _dir: string, _options: object, listener: (type: string, name: string) => void,
  ) => {
    watchCount += 1;
    emitLog = () => listener("change", "codex-desktop-00000010-0000-4000-8000-000000000010-62952-t0-i1-005807-0.log");
    return Object.assign(new EventEmitter(), { close: () => { emitLog = undefined; } });
  });
  const poller = createCodexAdaptivePoller({
    poll,
    now: () => now,
    isWatchEnabled,
    watchLogRoot: root,
    onHealth: (healthy) => { healthReports.push(healthy); },
    onLogWake: () => { logWakes += 1; },
    schedule: (callback, delayMs) => {
      timers.set(callback, now + delayMs);
      return callback;
    },
    cancel: (timer) => { timers.delete(timer as () => void); },
  });
  t.after(async () => {
    await poller.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    poller,
    watchCount: () => watchCount,
    logWakes: () => logWakes,
    healthReports: () => [...healthReports],
    log: () => { emitLog?.(); },
    scheduledDelays: () => [...timers.values()].map(at => at - now).sort((a, b) => a - b),
    async fireNext() {
      const next = [...timers].sort((a, b) => a[1] - b[1])[0];
      assert.ok(next, "expected a scheduled poll");
      const [callback, at] = next;
      now = at;
      timers.delete(callback);
      callback();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

for (const firstPoll of ["throws", "returns unhealthy"] as const) {
  test(`startup Codex poll that ${firstPoll} arms log watch and retries before absent backoff`, async (t) => {
    let polls = 0;
    const fixture = codexPollerFixture(t, async () => {
      polls += 1;
      if (polls === 1 && firstPoll === "throws") throw new Error("transient process snapshot failure");
      return { activity: "absent", healthy: false };
    });
    await fixture.poller.start();
    assert.equal(fixture.watchCount(), 1);
    assert.deepEqual(fixture.scheduledDelays(), [2_000]);
    await fixture.fireNext();
    assert.equal(polls, 2);
    assert.deepEqual(fixture.scheduledDelays(), [5_000]);
    await fixture.fireNext();
    assert.deepEqual(fixture.scheduledDelays(), [15_000]);
  });
}

test("Codex polling errors keep an explicitly disabled log watch closed", async (t) => {
  let polls = 0;
  const fixture = codexPollerFixture(t, async () => {
    polls += 1;
    if (polls === 2) throw new Error("transient process snapshot failure");
    return { activity: "absent", healthy: false, watchActive: false };
  });
  await fixture.poller.start();
  await fixture.fireNext();
  assert.equal(fixture.watchCount(), 0);
  assert.deepEqual(fixture.scheduledDelays(), [5_000]);
});

test("failed Codex poll keeps an explicit wake queued during a running retry", async (t) => {
  let polls = 0;
  let finishRetry!: () => void;
  const retry = new Promise<void>(resolve => { finishRetry = resolve; });
  const fixture = codexPollerFixture(t, async () => {
    polls += 1;
    if (polls === 2) await retry;
    return { activity: "present_idle", healthy: false };
  });
  try {
    await fixture.poller.start();
    assert.deepEqual(fixture.scheduledDelays(), [2_000]);
    assert.deepEqual(fixture.healthReports(), []);
    fixture.poller.wake();
    assert.deepEqual(fixture.scheduledDelays(), [1_000, 2_000]);
    await fixture.fireNext();
    fixture.poller.wake();
    assert.deepEqual(fixture.scheduledDelays(), []);
    finishRetry();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.scheduledDelays(), [1_000, 15_000]);
    assert.deepEqual(fixture.healthReports(), [false]);
    await fixture.fireNext();
    assert.equal(polls, 3);
    assert.deepEqual(fixture.scheduledDelays(), [30_000]);
  } finally {
    finishRetry();
  }
});

test("explicit Codex wake upgrades a queued log wake even if watch is disabled before it fires", async (t) => {
  let polls = 0;
  let watchEnabled = true;
  const fixture = codexPollerFixture(t, async () => {
    polls += 1;
    return { activity: "absent", healthy: false };
  }, () => watchEnabled);
  await fixture.poller.start();
  fixture.log();
  fixture.poller.wake();
  watchEnabled = false;
  assert.deepEqual(fixture.scheduledDelays(), [1_000, 2_000]);
  await fixture.fireNext();
  assert.equal(polls, 2);
  assert.equal(fixture.logWakes(), 0);
});

test("failed absent Codex poll accepts one log wake per normal backoff and clears the broker only on dispatch", async (t) => {
  let recovered = false;
  const logWakesAtPoll: number[] = [];
  const fixture = codexPollerFixture(t, async () => {
    logWakesAtPoll.push(fixture.logWakes());
    return { activity: "absent", healthy: recovered || logWakesAtPoll.length === 1 };
  });
  await fixture.poller.start();
  await fixture.fireNext(); // First transient failure retries quickly at 2s without degrading health.
  assert.deepEqual(fixture.scheduledDelays(), [2_000]);
  assert.deepEqual(fixture.healthReports(), [true]);
  await fixture.fireNext(); // Second consecutive failure enters 60s absent backoff and degrades health.
  assert.deepEqual(fixture.scheduledDelays(), [60_000]);
  assert.deepEqual(fixture.healthReports(), [true, false]);
  fixture.log();
  fixture.log();
  assert.equal(fixture.logWakes(), 0);
  assert.deepEqual(fixture.scheduledDelays(), [1_000, 60_000]);
  await fixture.fireNext(); // First fast wake fails.
  assert.equal(fixture.logWakes(), 1);
  for (let i = 0; i < 10; i += 1) fixture.log();
  assert.deepEqual(fixture.scheduledDelays(), [120_000]);
  assert.equal(fixture.logWakes(), 1);
  await fixture.fireNext(); // The normal fallback replenishes the log wake.
  fixture.log();
  recovered = true;
  await fixture.fireNext();
  assert.equal(fixture.logWakes(), 2);
  fixture.log();
  assert.deepEqual(fixture.scheduledDelays(), [1_000, 60_000]);
  await fixture.fireNext();
  assert.equal(fixture.logWakes(), 3);
  assert.deepEqual(logWakesAtPoll, [0, 0, 0, 1, 1, 2, 3]);
});

test("reports Codex current state only when its signature changes", () => {
  const signature = "current-snapshot";
  assert.equal(codexReportIsDue(undefined, signature), true);
  assert.equal(codexReportIsDue(signature, signature), false);
  assert.equal(codexReportIsDue(signature, "inactive"), true);
  assert.equal(codexReportIsDue("inactive", "inactive"), false);
});

test("keeps Codex report tracking bounded with least-recently-used eviction", () => {
  const tracker = new CodexReportTracker(2);
  tracker.remember("task-a", "a");
  tracker.remember("task-b", "b");
  assert.equal(tracker.previous("task-a")?.signature, "a");

  tracker.remember("task-c", "c");

  assert.equal(tracker.size, 2);
  assert.equal(tracker.has("task-a"), true);
  assert.equal(tracker.has("task-b"), false);
  assert.equal(tracker.has("task-c"), true);

  tracker.forget("task-a");
  assert.equal(tracker.has("task-a"), false);
  assert.equal(tracker.size, 1);
  tracker.clear();
  assert.equal(tracker.size, 0);
});

test("returns explicit delivery failure for daemon HTTP and network errors", async (t) => {
  t.mock.method(console, "error", () => {});
  const payload = { project_id: "project", task_id: "task" };

  assert.equal(await deliverCodexEvent(payload, async () => ({
    ok: true,
    status: 200,
    data: { ok: true },
  })), "delivered");
  assert.equal(await deliverCodexEvent(payload, async () => ({
    ok: false,
    status: 409,
    data: { ok: false, error: "Stale watcher reconciliation", code: "stale_generation" },
  })), "conflict");
  assert.equal(await deliverCodexEvent(payload, async () => ({
    ok: false,
    status: 409,
    data: { ok: false, error: "Stale acknowledgement", code: "stale_acknowledgement" },
  })), "conflict");
  assert.equal(await deliverCodexEvent(payload, async () => ({
    ok: false,
    status: 409,
    data: { ok: false, error: "Current task capacity reached", code: "task_capacity_reached" },
  })), "failed");
  assert.equal(await deliverCodexEvent(payload, async () => ({
    ok: false,
    status: 409,
    data: { ok: false, error: "Current acknowledgement capacity reached", code: "acknowledgement_capacity_reached" },
  })), "failed");
  assert.equal(await deliverCodexEvent(payload, async () => ({
    ok: false,
    status: 409,
    data: { ok: false },
  })), "failed");
  assert.equal(await deliverCodexEvent(payload, async () => ({
    ok: false,
    status: 503,
    data: { ok: false },
  })), "failed");
  assert.equal(await deliverCodexEvent(payload, async () => {
    throw new Error("daemon unavailable");
  }), "failed");
});

test("backs off consecutive daemon delivery failures and resets only after delivery succeeds", async (t) => {
  t.mock.method(console, "error", () => {});
  const responses = [503, 503, 503, 200];
  const fixture = codexPollerFixture(t, async () => {
    const status = responses.shift()!;
    const delivery = await deliverCodexEvent({}, async () => ({
      ok: status === 200, status, data: { ok: status === 200 },
    }));
    return { activity: "present_idle", healthy: delivery === "delivered" };
  });
  await fixture.poller.start();
  assert.deepEqual(fixture.scheduledDelays(), [2_000]);
  assert.deepEqual(fixture.healthReports(), []);
  await fixture.fireNext();
  assert.deepEqual(fixture.scheduledDelays(), [15_000]);
  assert.deepEqual(fixture.healthReports(), [false]);
  await fixture.fireNext();
  assert.deepEqual(fixture.scheduledDelays(), [30_000]);
  assert.deepEqual(fixture.healthReports(), [false, false]);
  await fixture.fireNext();
  assert.deepEqual(fixture.scheduledDelays(), [15_000]);
  assert.deepEqual(fixture.healthReports(), [false, false, true]);
  assert.equal(responses.length, 0);
});

test("single transient Codex poll failure recovers on quick retry without degrading health", async (t) => {
  let attempt = 0;
  const fixture = codexPollerFixture(t, async () => {
    attempt += 1;
    if (attempt === 2) throw new Error("transient ps glitch");
    return { activity: "present_idle", healthy: true };
  });
  await fixture.poller.start();
  assert.deepEqual(fixture.healthReports(), [true]);
  await fixture.fireNext();
  assert.deepEqual(fixture.scheduledDelays(), [2_000]);
  assert.deepEqual(fixture.healthReports(), [true]);
  await fixture.fireNext();
  assert.deepEqual(fixture.scheduledDelays(), [15_000]);
  assert.deepEqual(fixture.healthReports(), [true, true]);
});

test("repeated background polling and delivery failures stay silent", async (t) => {
  let consoleErrors = 0;
  t.mock.method(console, "error", () => {
    consoleErrors += 1;
  });
  const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
  const outcomes: Array<Error | { activity: "present_idle"; healthy: true }> = [
    new Error("first"),
    new Error("second"),
    new Error("third"),
    { activity: "present_idle", healthy: true },
  ];
  const poller = createCodexAdaptivePoller({
    poll: async () => {
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome ?? { activity: "present_idle", healthy: true };
    },
    schedule: (callback, delayMs) => {
      scheduled.push({ callback, delayMs });
      return callback;
    },
    cancel: () => {},
  });

  await poller.start();
  for (let index = 0; index < 3; index += 1) {
    scheduled.shift()?.callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(scheduled.map(({ delayMs }) => delayMs), [15_000]);

  for (let index = 0; index < 3; index += 1) {
    assert.equal(await deliverCodexEvent({}, async () => {
      throw new Error("daemon unavailable");
    }), "failed");
  }
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => ({ ok: false, status: 503, data: { ok: false } }),
  ), false);
  assert.equal(consoleErrors, 0);
  poller.stop();
});

test("adaptive Codex poller wakes quickly on matching today log writes and closes watch on stop", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-watch-wake-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixedNow = Date.now();
  const todayDir = codexLogDayDirectory(root, fixedNow, 0);
  fs.mkdirSync(todayDir, { recursive: true });
  const logFile = path.join(
    todayDir,
    "codex-desktop-00000010-0000-4000-8000-000000000010-62952-t0-i1-005807-0.log",
  );
  fs.writeFileSync(logFile, "init\n", "utf8");

  let polls = 0;
  let resolveSecondPoll!: () => void;
  const secondPoll = new Promise<void>((resolve) => { resolveSecondPoll = resolve; });
  const poller = createCodexAdaptivePoller({
    poll: async () => {
      polls += 1;
      if (polls === 2) resolveSecondPoll();
      return { activity: "present_idle", healthy: true, watchActive: true };
    },
    watchLogRoot: root,
    watchDebounceMs: 25,
    watchMinIntervalMs: 50,
    isWatchEnabled: () => true,
  });
  t.after(async () => { await poller.stop(); });
  await poller.start();
  assert.equal(polls, 1);

  // Give macOS FSEvents a brief tick to attach before appending to the watched log file.
  await new Promise((resolve) => setTimeout(resolve, 60));
  fs.appendFileSync(logFile, "2026-11-30T03:00:00.000Z line\n", "utf8");
  const woke = await Promise.race([
    secondPoll.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
  ]);
  assert.equal(woke, true, "fs.watch should wake present_idle poller before the 15s fallback timer");
  await poller.stop();
  const pollsAtStop = polls;
  fs.appendFileSync(logFile, "2026-11-30T03:00:01.000Z after-stop\n", "utf8");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(polls, pollsAtStop, "fs.watch must not wake poller after stop()");
});

test("adaptive Codex poller wakes from absent on explicit wake() and on today log creation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-absent-wake-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixedNow = Date.now();
  const todayDir = codexLogDayDirectory(root, fixedNow, 0);
  fs.mkdirSync(todayDir, { recursive: true });
  const logFile = path.join(
    todayDir,
    "codex-desktop-00000010-0000-4000-8000-000000000010-62953-t0-i1-005807-0.log",
  );

  let polls = 0;
  let logWakes = 0;
  let resolveSecond!: () => void;
  let resolveThird!: () => void;
  const secondPoll = new Promise<void>((resolve) => { resolveSecond = resolve; });
  const thirdPoll = new Promise<void>((resolve) => { resolveThird = resolve; });
  const poller = createCodexAdaptivePoller({
    poll: async () => {
      polls += 1;
      if (polls === 2) resolveSecond();
      if (polls === 3) resolveThird();
      return { activity: "absent", healthy: true, watchActive: true };
    },
    onLogWake: () => { logWakes += 1; },
    watchLogRoot: root,
    watchDebounceMs: 25,
    watchMinIntervalMs: 50,
    isWatchEnabled: () => true,
  });
  t.after(async () => { await poller.stop(); });
  await poller.start();
  assert.equal(polls, 1);

  await new Promise((resolve) => setTimeout(resolve, 60));
  fs.writeFileSync(logFile, "2026-11-30T03:00:00.000Z launch\n", "utf8");
  const wokeByLog = await Promise.race([
    secondPoll.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
  ]);
  assert.equal(wokeByLog, true, "log file creation must wake an absent Codex poller");
  assert.ok(logWakes >= 1, "absent log wake should notify broker cache invalidation");

  await new Promise((resolve) => setTimeout(resolve, 60));
  poller.wake();
  const wokeByExplicit = await Promise.race([
    thirdPoll.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
  ]);
  assert.equal(wokeByExplicit, true, "explicit wake() must wake an absent Codex poller");
});
