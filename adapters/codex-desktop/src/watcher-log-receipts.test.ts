import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { CodexReportTracker, markInactiveCodexTasks, runCodexPoll } from "./watcher.js";
import { codexCurrentDesktopSignals } from "./cold-boot-unread-enhancer.js";
import { parseCodexDesktopViewActivityLine, readCodexDesktopLogObservations } from "./read-receipt-enhancer.js";
import {
  processRow,
  fixtureViews,
} from "./__tests__/watcher-fixture.js";

test("accepts only an exact focused and visible Codex thread activation", () => {
  const validLine = [
    "2026-08-02T03:07:26.632Z",
    "info",
    "[electron-message-handler]",
    "thread_stream_view_activity_changed",
    "active=true",
    "conversationId=00000002-0000-7000-a000-000000000002",
    "rendererWebContentsId=1",
    "rendererWindowAppearance=primary",
    "rendererWindowFocused=true",
    "rendererWindowId=1",
    "rendererWindowVisible=true",
    "resumeState=needs_resume",
    "streamRole=null",
  ].join(" ");
  assert.deepEqual(parseCodexDesktopViewActivityLine(validLine), {
    threadId: "00000002-0000-7000-a000-000000000002",
    observedAtMs: Date.parse("2026-08-02T03:07:26.632Z"),
  });
  assert.equal(parseCodexDesktopViewActivityLine(
    validLine.replace("active=true", "active=false"),
  ), null);
  assert.equal(parseCodexDesktopViewActivityLine(
    validLine.replace("rendererWindowFocused=true", "rendererWindowFocused=false"),
  ), null);
  assert.equal(parseCodexDesktopViewActivityLine(`${validLine} summary=private`), null);
});

test("reads only current-process view events newer than the unread observation", (context) => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-view-activity-"));
  context.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const day = path.join(logRoot, "2026", "08", "02");
  fs.mkdirSync(day, { recursive: true });
  const currentLog = path.join(
    day,
    "codex-desktop-0000000c-0000-4000-9000-00000000000c-99867-t0-i1-025846-0.log",
  );
  const otherLog = path.join(
    day,
    "codex-desktop-0000000c-0000-4000-9000-00000000000c-12345-t0-i1-025846-0.log",
  );
  const validLine = "2026-08-02T03:07:26.632Z info [electron-message-handler] thread_stream_view_activity_changed active=true conversationId=00000002-0000-7000-a000-000000000002 rendererWebContentsId=1 rendererWindowAppearance=primary rendererWindowFocused=true rendererWindowId=1 rendererWindowVisible=true resumeState=resumed streamRole=null";
  fs.writeFileSync(currentLog, [
    "2026-08-02T03:07:25.000Z info content-bearing-line summary=must-not-match",
    validLine,
    "",
  ].join("\n"));
  fs.writeFileSync(otherLog, `${validLine.replace(
    "00000002-0000-7000-a000-000000000002",
    "00000004-0000-7000-b000-000000000004",
  )}\n`);

  assert.deepEqual(fixtureViews({
    desktopPids: new Set([99867]),
    unreadThreadIds: new Set(["00000002-0000-7000-a000-000000000002"]),
    nowMs: new Date(2026, 7, 2, 12).getTime(),
    logRoot,
  }), [{
    threadId: "00000002-0000-7000-a000-000000000002",
    observedAtMs: Date.parse("2026-08-02T03:07:26.632Z"),
  }]);
  assert.deepEqual(fixtureViews({
    desktopPids: new Set([12345]),
    unreadThreadIds: new Set(["00000002-0000-7000-a000-000000000002"]),
    nowMs: new Date(2026, 7, 2, 12).getTime(),
    logRoot,
  }), []);
});

function lifecycleScopeFixture(t: TestContext) {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-lifecycle-scope-"));
  t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const day = path.join(logRoot, "2026", "08", "20");
  fs.mkdirSync(day, { recursive: true });
  const logPath = path.join(
    day,
    "codex-desktop-0000000c-0000-4000-9000-00000000000c-99867-t0-i1-025846-0.log",
  );
  const firstThread = "00000002-0000-7000-a000-000000000002";
  const secondThread = "00000004-0000-7000-b000-000000000004";
  const start = (threadId: string): string => `2026-08-20T05:41:42.777Z info [electron-message-handler] thread_stream_view_activity_changed active=true conversationId=${threadId} rendererWindowFocused=true rendererWindowVisible=true resumeState=resumed\n`;
  const complete = (threadId: string): string => `2026-08-20T05:48:53.096Z info [electron-message-handler] thread_stream_view_activity_changed active=true conversationId=${threadId} rendererWindowFocused=true rendererWindowVisible=true resumeState=resumed\n`;
  const options = {
    desktopPids: new Set([99867]),
    relevantThreadIds: new Set([firstThread]),
    nowMs: new Date(2026, 7, 20, 14).getTime(),
    logRoot,
  };
  readCodexDesktopLogObservations({ ...options, relevantThreadIds: new Set() });
  fs.writeFileSync(logPath, start(firstThread));
  const growBeyondInitialTail = (): void => {
    // Each append fits the existing 256 KiB incremental read budget. Oversized
    // synthetic lines are skipped without decoding, keeping this regression fast.
    const padding = `${"x".repeat(4095)}\n`.repeat(63);
    for (let index = 0; index < 66; index += 1) {
      fs.appendFileSync(logPath, padding);
      assert.equal(readCodexDesktopLogObservations(options).authoritative, true);
    }
    assert.ok(fs.statSync(logPath).size > 16 * 1024 * 1024);
  };
  return { logPath, firstThread, secondThread, start, complete, options, growBeyondInitialTail };
}

test("retains current Codex lifecycle across scope expansion beyond the bounded initial tail", (t) => {
  const fixture = lifecycleScopeFixture(t);
  const { logPath, firstThread, secondThread, start, options } = fixture;
  assert.equal(readCodexDesktopLogObservations(options).viewActivities.length, 1);
  fixture.growBeyondInitialTail();
  fs.appendFileSync(logPath, start(secondThread));
  // Observe the append under the original scope first: expansion must discover
  // the newly relevant thread even when the file has not changed again.
  readCodexDesktopLogObservations(options);
  const both = { ...options, relevantThreadIds: new Set([firstThread, secondThread]) };
  const expanded = readCodexDesktopLogObservations(both);
  assert.equal(expanded.authoritative, true);
  assert.deepEqual(new Set(expanded.viewActivities.map((activity) => activity.threadId)), both.relevantThreadIds);

  const remaining = readCodexDesktopLogObservations({
    ...options, relevantThreadIds: new Set([secondThread]),
  });
  assert.deepEqual(remaining.viewActivities.map((activity) => activity.threadId), [secondThread]);
  // Once removed from the current scope, the old observation is released; a
  // later re-add must not recover it from retained metadata outside that scope.
  assert.deepEqual(readCodexDesktopLogObservations(both).viewActivities.map(
    (activity) => activity.threadId,
  ), [secondThread]);
});

test("retries a failed Codex scope expansion without losing the current intersection", (t) => {
  const fixture = lifecycleScopeFixture(t);
  const { logPath, firstThread, secondThread, start, options } = fixture;
  readCodexDesktopLogObservations(options);
  fixture.growBeyondInitialTail();
  fs.appendFileSync(logPath, start(secondThread));
  const both = { ...options, relevantThreadIds: new Set([firstThread, secondThread]) };
  const originalOpen = fs.openSync;
  const mock = t.mock.method(fs, "openSync", ((...args: unknown[]) => {
    if (args[0] === logPath) throw new Error("synthetic read failure");
    return Reflect.apply(originalOpen, fs, args) as number;
  }) as typeof fs.openSync);
  assert.equal(readCodexDesktopLogObservations(both).authoritative, false);
  mock.mock.restore();
  const recovered = readCodexDesktopLogObservations(both);
  assert.equal(recovered.authoritative, true);
  assert.deepEqual(new Set(recovered.viewActivities.map((activity) => activity.threadId)), both.relevantThreadIds);
});

test("honors completion and file replacement while retaining a Codex scope intersection", (t) => {
  const fixture = lifecycleScopeFixture(t);
  const { logPath, firstThread, secondThread, start, complete, options } = fixture;
  readCodexDesktopLogObservations(options);
  fixture.growBeyondInitialTail();
  fs.appendFileSync(logPath, complete(firstThread) + start(secondThread));
  const both = { ...options, relevantThreadIds: new Set([firstThread, secondThread]) };
  const expanded = readCodexDesktopLogObservations(both);
  assert.equal(expanded.viewActivities.find((activity) => activity.threadId === firstThread)?.observedAtMs, Date.parse("2026-08-20T05:48:53.096Z"));
  const replacement = `${logPath}.replacement`;
  fs.writeFileSync(replacement, start(secondThread));
  fs.renameSync(replacement, logPath);
  assert.deepEqual(readCodexDesktopLogObservations(both).viewActivities.map(
    (activity) => activity.threadId,
  ), [secondThread]);
});

test("bounds Codex allowlist prefix search work to the bytes of each line", (t) => {
  const { logPath, options } = lifecycleScopeFixture(t);
  const padding = "ordinary synthetic metadata\n".repeat(400);
  fs.appendFileSync(logPath, padding);
  const originalIndexOf = Buffer.prototype.indexOf;
  let searchedBytes = 0;
  let largestSearch = 0;
  t.mock.method(Buffer.prototype, "indexOf", function (
    this: Buffer, ...args: Parameters<Buffer["indexOf"]>
  ): number {
    if (Buffer.isBuffer(args[0])) {
      const byteOffset = typeof args[1] === "number" ? args[1] : 0;
      const searchBytes = this.length - byteOffset;
      searchedBytes += searchBytes;
      largestSearch = Math.max(largestSearch, searchBytes);
    }
    return Reflect.apply(originalIndexOf, this, args) as number;
  });
  assert.equal(readCodexDesktopLogObservations(options).viewActivities.length, 1);
  assert.ok(largestSearch <= 2048, `prefix search escaped its line: ${largestSearch} bytes`);
  assert.ok(searchedBytes <= fs.statSync(logPath).size * 6, `nonlinear prefix search: ${searchedBytes} bytes`);
});

test("treats missing current-process logs as non-authoritative", (t) => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-missing-current-log-"));
  t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const threadId = "00000002-0000-7000-a000-000000000002";

  assert.equal(readCodexDesktopLogObservations({
    desktopPids: new Set([99867]),
    relevantThreadIds: new Set([threadId]),
    nowMs: new Date(2026, 7, 20, 14).getTime(),
    logRoot,
  }).authoritative, false);
  assert.equal(readCodexDesktopLogObservations({
    desktopPids: new Set([99867]),
    relevantThreadIds: new Set(),
    nowMs: new Date(2026, 7, 20, 14).getTime(),
    logRoot,
  }).authoritative, true);
});

test("ignores older bounded Codex log rotations instead of failing the signal source", (t) => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rotated-current-log-"));
  t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const previousDay = path.join(logRoot, "2026", "08", "19");
  const currentDay = path.join(logRoot, "2026", "08", "20");
  fs.mkdirSync(previousDay, { recursive: true });
  fs.mkdirSync(currentDay, { recursive: true });
  const desktopPid = 99867;
  const threadId = "00000002-0000-7000-a000-000000000002";
  const logPaths = [
    path.join(previousDay, `codex-desktop-0000000c-0000-4000-9000-00000000000c-${desktopPid}-t0-i1-010101-0.log`),
    path.join(previousDay, `codex-desktop-0000000c-0000-4000-9000-00000000000c-${desktopPid}-t1-i1-010102-0.log`),
    path.join(currentDay, `codex-desktop-0000000c-0000-4000-9000-00000000000c-${desktopPid}-t0-i1-010103-0.log`),
    path.join(currentDay, `codex-desktop-0000000c-0000-4000-9000-00000000000c-${desktopPid}-t1-i1-010104-0.log`),
    path.join(currentDay, `codex-desktop-0000000c-0000-4000-9000-00000000000c-${desktopPid}-t2-i1-010105-0.log`),
  ];
  const startLine = `2026-08-20T05:41:42.777Z info [electron-message-handler] thread_stream_view_activity_changed active=true conversationId=${threadId} rendererWindowFocused=true rendererWindowVisible=true resumeState=resumed`;
  const baseTimeMs = Date.parse("2026-08-20T05:30:00.000Z");
  logPaths.forEach((logPath, index) => {
    fs.writeFileSync(logPath, index === logPaths.length - 1 ? `${startLine}\n` : "old rotation\n");
    const modifiedAt = new Date(baseTimeMs + index * 1_000);
    fs.utimesSync(logPath, modifiedAt, modifiedAt);
  });
  for (let index = 0; index < 136; index += 1) {
    fs.writeFileSync(path.join(currentDay, `unrelated-${index}.log`), "ignored\n");
  }

  const observations = readCodexDesktopLogObservations({
    desktopPids: new Set([desktopPid]),
    relevantThreadIds: new Set([threadId]),
    nowMs: new Date(2026, 7, 20, 14).getTime(),
    logRoot,
  });

  assert.equal(observations.authoritative, true);
  assert.deepEqual(observations.viewActivities, [{
    threadId,
    observedAtMs: Date.parse("2026-08-20T05:41:42.777Z"),
  }]);
});

function boundedLogFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bounded-enumeration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const days = [path.join(root, "2026", "08", "20"), path.join(root, "2026", "08", "19")];
  for (const day of days) fs.mkdirSync(day, { recursive: true });
  const threadId = "00000002-0000-7000-a000-000000000002";
  const names: string[][] = [[], []];
  const counts = { directories: [0, 0], reads: [0, 0], closes: [0, 0], stats: 0, opens: [] as string[] };
  const failure = { readAt: -1, close: false };
  const io: {
    stat?: (file: string, value: fs.Stats) => fs.Stats;
    beforeOpen?: (args: unknown[]) => void;
    directoryError?: string;
  } = {};
  const realStat = fs.lstatSync;
  const realOpen = fs.openSync;
  t.mock.method(fs, "lstatSync", ((...args: unknown[]) => {
    counts.stats += 1;
    const value = Reflect.apply(realStat, fs, args) as fs.Stats;
    return io.stat?.(String(args[0]), value) ?? value;
  }) as typeof fs.lstatSync);
  t.mock.method(fs, "openSync", ((...args: unknown[]) => {
    counts.opens.push(String(args[0]));
    io.beforeOpen?.(args);
    return Reflect.apply(realOpen, fs, args);
  }) as typeof fs.openSync);
  t.mock.method(fs, "opendirSync", ((directory: fs.PathLike, options: fs.OpenDirOptions) => {
    assert.deepEqual(options, { bufferSize: 32 });
    const day = days.indexOf(String(directory));
    assert.ok(day >= 0, "only the two declared days may be enumerated");
    counts.directories[day] += 1;
    if (day === 0 && io.directoryError) throw Object.assign(new Error("synthetic open failure"), { code: io.directoryError });
    let cursor = 0;
    return {
      readSync() {
        counts.reads[day] += 1;
        if (cursor === failure.readAt) throw new Error("synthetic directory read failure");
        const name = names[day][cursor++];
        return name === undefined ? null : { name, isFile: () => true, isSymbolicLink: () => false };
      },
      closeSync() {
        counts.closes[day] += 1;
        if (failure.close) throw new Error("synthetic close failure");
      },
    } as fs.Dir;
  }) as typeof fs.opendirSync);
  function add(index: number, day = 0) {
    const name = `codex-desktop-0000000c-0000-4000-9000-00000000000c-99867-t0-i1-010101-${index}.log`;
    const file = path.join(days[day], name);
    fs.writeFileSync(file, `2026-08-20T05:41:42.777Z info [electron-message-handler] thread_stream_view_activity_changed active=true conversationId=${threadId} rendererWindowFocused=true rendererWindowVisible=true resumeState=resumed\n`);
    names[day].push(name);
    return file;
  }
  function resetCounts() {
    counts.directories.fill(0); counts.reads.fill(0); counts.closes.fill(0); counts.stats = 0; counts.opens.length = 0;
  }
  const options = {
    desktopPids: new Set([99867]), relevantThreadIds: new Set([threadId]),
    nowMs: new Date(2026, 7, 20, 14).getTime(), logRoot: root,
  };
  return { root, days, names, counts, failure, io, add, resetCounts, options };
}

for (const entries of [137, 256, 257]) {
  for (const targetFirst of [false, true]) {
    test(`bounded directory ${entries}, target first=${targetFirst}`, async (t) => {
      const fixture = boundedLogFixture(t);
      fixture.add(0);
      const unrelated = Array.from({ length: entries - 1 }, (_, index) => `unrelated-${index}`);
      fixture.names[0] = targetFirst ? [...fixture.names[0], ...unrelated] : [...unrelated, ...fixture.names[0]];
      fixture.resetCounts();
      const result = readCodexDesktopLogObservations(fixture.options);
      assert.equal(result.authoritative, entries <= 256);
      assert.equal(fixture.counts.reads[0], Math.min(entries + 1, 257));
      assert.equal(fixture.counts.closes[0], 1);
      if (entries === 257) {
        assert.equal(result.failureReason, "directory_enumeration_overflow");
        assert.equal(fixture.counts.stats, 0);
        assert.equal(fixture.counts.opens.length, 0);
        assert.deepEqual(result.viewActivities, []);
        assert.deepEqual(result.viewActivities, []);
        let deliveries = 0;
        await markInactiveCodexTasks(new Set(), undefined, async () => {
          deliveries += 1; throw new Error("must not reconcile an incomplete scan");
        }, async () => { deliveries += 1; return "delivered"; }, [], new CodexReportTracker(), result.authoritative ? "complete" : "none");
        assert.equal(deliveries, 0);
        fixture.names[0] = fixture.names[0].filter((name) => name.startsWith("codex-desktop-"));
        fixture.resetCounts();
        const recovered = readCodexDesktopLogObservations(fixture.options);
        assert.equal(recovered.authoritative, true);
        assert.equal(recovered.failureReason, undefined);
        assert.equal(recovered.viewActivities.length, 1);
      } else {
        assert.equal(fixture.counts.closes[1], 1);
        assert.equal(result.viewActivities.length, 1);
        assert.equal(fixture.counts.opens.length, 1);
      }
    });
  }
}

for (const matching of [64, 65]) {
  test(`bounded current-PID matching ${matching} across two days`, (t) => {
    const fixture = boundedLogFixture(t);
    for (let index = 0; index < matching; index += 1) fixture.add(index, index < 32 ? 0 : 1);
    fixture.resetCounts();
    let descriptorStats = 0;
    const fstat = fs.fstatSync;
    t.mock.method(fs, "fstatSync", ((...args: unknown[]) => {
      descriptorStats += 1;
      return Reflect.apply(fstat, fs, args);
    }) as typeof fs.fstatSync);
    const result = readCodexDesktopLogObservations(fixture.options);
    assert.equal(result.authoritative, matching === 64);
    assert.deepEqual(fixture.counts.closes, [1, 1]);
    if (matching === 65) {
      assert.equal(result.failureReason, "current_pid_candidate_overflow");
      assert.equal(fixture.counts.stats, 0);
      assert.equal(fixture.counts.opens.length, 0);
      assert.equal(descriptorStats, 0);
    } else {
      assert.equal(fixture.counts.stats, 68); // 64 selection stats + four post-read identity stats.
      assert.equal(fixture.counts.opens.length, 4);
      assert.equal(descriptorStats, 8);
    }
  });
}

for (const fault of ["read", "close"] as const) {
  test(`directory ${fault} failure closes and recovers without reading candidate content`, (t) => {
    const fixture = boundedLogFixture(t);
    fixture.add(0);
    fixture.failure.readAt = fault === "read" ? 1 : -1;
    fixture.failure.close = fault === "close";
    fixture.resetCounts();
    assert.equal(readCodexDesktopLogObservations(fixture.options).authoritative, false);
    assert.equal(fixture.counts.closes[0], 1);
    assert.equal(fixture.counts.stats, 0);
    assert.equal(fixture.counts.opens.length, 0);
    fixture.failure.readAt = -1; fixture.failure.close = false;
    assert.equal(readCodexDesktopLogObservations(fixture.options).authoritative, true);
  });
}

for (const fault of ["EACCES", "ENOENT"] as const) {
  test(`directory open ${fault} differs from candidate disappearance`, (t) => {
    const fixture = boundedLogFixture(t);
    fixture.add(0, 1);
    fixture.io.directoryError = fault;
    fixture.resetCounts();
    const result = readCodexDesktopLogObservations(fixture.options);
    assert.equal(result.authoritative, fault === "ENOENT");
    assert.equal(fixture.counts.closes[0], 0);
    if (fault === "EACCES") {
      assert.equal(fixture.counts.stats, 0);
      assert.equal(result.failureReason, "candidate_read_failure");
    }
  });
}

test("new directory seam has zero reads and closes for empty PID or thread scope", (t) => {
  const fixture = boundedLogFixture(t);
  fixture.io.directoryError = "EACCES";
  assert.equal(readCodexDesktopLogObservations({ ...fixture.options, desktopPids: new Set() }).authoritative, false);
  assert.equal(readCodexDesktopLogObservations({ ...fixture.options, relevantThreadIds: new Set() }).authoritative, true);
  assert.deepEqual(fixture.counts, { directories: [0, 0], reads: [0, 0], closes: [0, 0], stats: 0, opens: [] });
});

test("enumerates calendar yesterday once on a 25-hour DST day", (t) => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.after(() => {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  });
  const root = path.join(os.tmpdir(), "codex-calendar-fixture-no-files");
  const opened: string[] = [];
  let closes = 0;
  t.mock.method(fs, "opendirSync", ((directory: fs.PathLike, options: fs.OpenDirOptions) => {
    assert.deepEqual(options, { bufferSize: 32 });
    opened.push(path.relative(root, String(directory)));
    return { readSync: () => null, closeSync: () => { closes += 1; } } as fs.Dir;
  }) as typeof fs.opendirSync);
  readCodexDesktopLogObservations({
    desktopPids: new Set([99867]), relevantThreadIds: new Set(["00000002-0000-7000-a000-000000000002"]),
    nowMs: Date.parse("2026-11-02T07:30:00Z"), logRoot: root,
  });
  assert.deepEqual(opened, [path.join("2026", "11", "01"), path.join("2026", "10", "31")]);
  assert.equal(closes, 2);
});

test("production poll with public permission disabled never touches private state or directory seam", async (t) => {
  let privateAccess = 0;
  let directoryAccess = 0;
  t.mock.method(fs, "lstatSync", ((candidate: fs.PathLike) => {
    if (String(candidate).includes(".codex-global-state.json") || String(candidate).includes("com.openai.codex")) privateAccess += 1;
    throw Object.assign(new Error("synthetic unavailable file; no real filesystem access"), { code: "ENOENT" });
  }) as typeof fs.lstatSync);
  t.mock.method(fs, "opendirSync", () => { directoryAccess += 1; throw new Error("must not enumerate"); });
  t.mock.method(fs, "openSync", () => { throw new Error("no real files may be opened"); });
  t.mock.method(http, "request", () => { throw new Error("no transport in permission fixture"); });
  const outcome = await runCodexPoll({
    snapshot: { collectedAtMs: Date.now(), rows: [
      processRow(99867, "??", "Sun Aug 2 02:58:46 2026", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"),
      processRow(99868, "??", "Sun Aug 2 02:58:47 2026", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    ] },
  });
  assert.equal(outcome.activity, "present_idle");
  assert.equal(privateAccess, 0);
  assert.equal(directoryAccess, 0); // No handle exists, so Dir.read/close are also unreachable.
});

test("equal-time candidates use bytewise path order regardless of enumeration order", (t) => {
  const fixture = boundedLogFixture(t);
  const files = [fixture.add(5), fixture.add(4), fixture.add(3), fixture.add(2), fixture.add(1)];
  const realFstat = fs.fstatSync;
  const stable = (value: fs.Stats) => Object.assign(value, { mtimeMs: 10, ctimeMs: 20 });
  fixture.io.stat = (_file, value) => stable(value);
  t.mock.method(fs, "fstatSync", ((...args: unknown[]) => stable(Reflect.apply(realFstat, fs, args))) as typeof fs.fstatSync);
  const expected = files.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))).slice(0, 4);
  for (const reverse of [false, true]) {
    if (reverse) fixture.names[0].reverse();
    readCodexDesktopLogObservations({ ...fixture.options, relevantThreadIds: new Set() });
    fixture.resetCounts();
    assert.equal(readCodexDesktopLogObservations(fixture.options).authoritative, true);
    assert.deepEqual(fixture.counts.opens, expected);
  }
});

for (const fault of ["missing", "symlink", "hardlink", "owner", "oversize"] as const) {
  test(
    `unsafe candidate ${fault} fails closed before content and recovers`,
    { skip: fault === "owner" && typeof process.getuid !== "function" },
    (t) => {
    const fixture = boundedLogFixture(t);
    const file = fixture.add(0);
    let failing = true;
    fixture.io.stat = (candidate, value) => {
      if (!failing || candidate !== file) return value;
      if (fault === "missing") throw Object.assign(new Error("synthetic race"), { code: "ENOENT" });
      if (fault === "symlink") value.isSymbolicLink = () => true;
      if (fault === "hardlink") value.nlink = 2;
      if (fault === "owner") value.uid = (process.getuid?.() ?? 0) + 1;
      if (fault === "oversize") value.size = 128 * 1024 * 1024 + 1;
      return value;
    };
    fixture.resetCounts();
    const result = readCodexDesktopLogObservations(fixture.options);
    assert.equal(result.authoritative, false);
    assert.equal(result.failureReason, "candidate_identity_race");
    assert.equal(fixture.counts.opens.length, 0);
    assert.deepEqual(fixture.counts.closes, [1, 1]);
    failing = false;
    assert.equal(readCodexDesktopLogObservations(fixture.options).authoritative, true);
  });
}

for (const fault of ["unlink", "rename", "append", "symlink"] as const) {
  test(`candidate ${fault} between stat and open cannot create a lifecycle`, (t) => {
    const fixture = boundedLogFixture(t);
    const file = fixture.add(0);
    let mutate = true;
    let mutated = false;
    let observedFlags: number | undefined;
    fixture.io.beforeOpen = (args) => {
      if (args[0] === file && mutate) {
        mutate = false;
        mutated = true;
        observedFlags = Number(args[1]);
        if (fault === "unlink") fs.unlinkSync(file);
        if (fault === "append") fs.appendFileSync(file, "ignored\n");
        if (fault === "rename" || fault === "symlink") {
          fs.renameSync(file, `${file}.old`);
          if (fault === "rename") fs.copyFileSync(`${file}.old`, file);
          else fs.symlinkSync(`${file}.old`, file);
        }
      }
    };
    const result = readCodexDesktopLogObservations(fixture.options);
    assert.equal(mutated, true);
    if (typeof fs.constants.O_NOFOLLOW === "number") {
      assert.ok(((observedFlags ?? 0) & fs.constants.O_NOFOLLOW) !== 0);
    }
    assert.equal(result.authoritative, false);
    assert.deepEqual(result.viewActivities, []);
  });
}

test("append during content read rejects the snapshot and recovers next round", (t) => {
  const fixture = boundedLogFixture(t);
  const file = fixture.add(0);
  const reader = fs.readSync;
  let mutate = true;
  t.mock.method(fs, "readSync", ((...args: unknown[]) => {
    const result = Reflect.apply(reader, fs, args);
    if (mutate) { mutate = false; fs.appendFileSync(file, "ignored\n"); }
    return result;
  }) as typeof fs.readSync);
  const result = readCodexDesktopLogObservations(fixture.options);
  assert.equal(result.authoritative, false);
  assert.deepEqual(result.viewActivities, []);
  assert.equal(readCodexDesktopLogObservations(fixture.options).authoritative, true);
});

test("content descriptor close failure rejects decoded lifecycle and permits retry", (t) => {
  const fixture = boundedLogFixture(t);
  fixture.add(0);
  const closer = fs.closeSync;
  let fail = true;
  let closes = 0;
  t.mock.method(fs, "closeSync", ((fd: number) => {
    closer(fd); // Release the synthetic descriptor even when simulating cleanup failure.
    closes += 1;
    if (fail) { fail = false; throw new Error("synthetic descriptor close failure"); }
  }) as typeof fs.closeSync);
  const result = readCodexDesktopLogObservations(fixture.options);
  assert.equal(result.authoritative, false);
  assert.equal(result.failureReason, "candidate_read_failure");
  assert.deepEqual(result.viewActivities, []);
  assert.equal(closes, 1);
  assert.equal(readCodexDesktopLogObservations(fixture.options).authoritative, true);
  assert.equal(closes, 2);
});

for (const fault of ["open", "close", "rename", "unlink"] as const) {
  test(`warm-cache ${fault} failure validates identity without rereading or losing safe metadata`, (t) => {
    const fixture = boundedLogFixture(t);
    const file = fixture.add(0);
    assert.equal(readCodexDesktopLogObservations(fixture.options).authoritative, true);
    let contentReads = 0;
    const reader = fs.readSync;
    t.mock.method(fs, "readSync", ((...args: unknown[]) => {
      contentReads += 1;
      return Reflect.apply(reader, fs, args);
    }) as typeof fs.readSync);
    let failing = true;
    if (fault === "close") {
      const closer = fs.closeSync;
      t.mock.method(fs, "closeSync", ((fd: number) => {
        closer(fd);
        if (failing) { failing = false; throw new Error("synthetic warm close failure"); }
      }) as typeof fs.closeSync);
    } else {
      fixture.io.beforeOpen = (args) => {
        if (args[0] !== file || !failing) return;
        failing = false;
        if (fault === "open") throw new Error("synthetic warm open failure");
        fs.renameSync(file, `${file}.saved`);
        if (fault === "rename") fs.copyFileSync(`${file}.saved`, file);
      };
    }
    fixture.resetCounts();
    const result = readCodexDesktopLogObservations(fixture.options);
    assert.equal(result.authoritative, false);
    assert.deepEqual(result.viewActivities, []);
    assert.deepEqual(result.viewActivities, []);
    assert.equal(contentReads, 0);
    if (fault === "rename" || fault === "unlink") {
      if (fault === "rename") fs.unlinkSync(file);
      fs.renameSync(`${file}.saved`, file);
    }
    const recovered = readCodexDesktopLogObservations(fixture.options);
    assert.equal(recovered.authoritative, true);
    assert.equal(recovered.viewActivities.length, 1);
    if (fault === "open" || fault === "close") assert.equal(contentReads, 0);
  });
}

test("finds a current turn beyond the incremental tail in a latest task-index log", (t) => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-current-turn-startup-"));
  t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const day = path.join(logRoot, "2026", "08", "20");
  fs.mkdirSync(day, { recursive: true });
  const logPath = path.join(
    day,
    "codex-desktop-0000000c-0000-4000-9000-00000000000c-99867-t11-i1-025846-0.log",
  );
  const threadId = "00000002-0000-7000-a000-000000000002";
  const startLine = `2026-08-20T05:41:42.777Z info [electron-message-handler] thread_stream_view_activity_changed active=true conversationId=${threadId} rendererWindowFocused=true rendererWindowVisible=true resumeState=resumed`;
  fs.writeFileSync(logPath, `${startLine}\n${"ignored-current-log-line\n".repeat(16_000)}`);

  const observations = readCodexDesktopLogObservations({
    desktopPids: new Set([99867]),
    relevantThreadIds: new Set([threadId]),
    nowMs: new Date(2026, 7, 20, 14).getTime(),
    logRoot,
  });

  assert.equal(observations.authoritative, true);
  assert.deepEqual(observations.viewActivities, [{
    threadId,
    observedAtMs: Date.parse("2026-08-20T05:41:42.777Z"),
  }]);
  assert.ok(fs.statSync(logPath).size > 256 * 1024);
});

test("does not enumerate or read Codex logs when there are no unread threads", (t) => {
  const originalOpendirSync = fs.opendirSync;
  const originalReadSync = fs.readSync;
  let directoryScans = 0;
  let fileReads = 0;
  t.mock.method(fs, "opendirSync", ((...args: unknown[]) => {
    directoryScans += 1;
    return Reflect.apply(originalOpendirSync, fs, args) as fs.Dir;
  }) as typeof fs.opendirSync);
  t.mock.method(fs, "readSync", ((...args: unknown[]) => {
    fileReads += 1;
    return Reflect.apply(originalReadSync, fs, args) as number;
  }) as typeof fs.readSync);

  assert.deepEqual(fixtureViews({
    desktopPids: new Set([99867]),
    unreadThreadIds: new Set(),
    nowMs: new Date(2026, 7, 2, 12).getTime(),
    logRoot: path.join(os.tmpdir(), "codex-view-log-must-not-be-read"),
  }), []);
  assert.equal(directoryScans, 0);
  assert.equal(fileReads, 0);
});

test("reuses an unchanged Codex view log and rereads it only after identity changes", (t) => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-view-cache-"));
  t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const day = path.join(logRoot, "2026", "08", "02");
  fs.mkdirSync(day, { recursive: true });
  const logPath = path.join(
    day,
    "codex-desktop-0000000c-0000-4000-9000-00000000000c-99867-t0-i1-025846-0.log",
  );
  const threadId = "00000002-0000-7000-a000-000000000002";
  const viewLine = (observedAt: string): string => [
    observedAt,
    "info [electron-message-handler] thread_stream_view_activity_changed",
    `active=true conversationId=${threadId}`,
    "rendererWebContentsId=1 rendererWindowAppearance=primary",
    "rendererWindowFocused=true rendererWindowId=1 rendererWindowVisible=true",
    "resumeState=resumed streamRole=null",
  ].join(" ");
  fs.writeFileSync(logPath, `${viewLine("2026-08-02T03:07:26.632Z")}\n`);
  fixtureViews({
    desktopPids: new Set(),
    unreadThreadIds: new Set(),
    nowMs: 0,
    logRoot,
  });

  const originalReadSync = fs.readSync;
  let fileReads = 0;
  t.mock.method(fs, "readSync", ((...args: unknown[]) => {
    fileReads += 1;
    return Reflect.apply(originalReadSync, fs, args) as number;
  }) as typeof fs.readSync);
  const options = {
    desktopPids: new Set([99867]),
    unreadThreadIds: new Set([threadId]),
    nowMs: new Date(2026, 7, 2, 12).getTime(),
    logRoot,
  };

  assert.deepEqual(fixtureViews(options), [{
    threadId,
    observedAtMs: Date.parse("2026-08-02T03:07:26.632Z"),
  }]);
  const readsAfterFirstLoad = fileReads;
  assert.ok(readsAfterFirstLoad > 0);
  assert.deepEqual(fixtureViews(options), [{
    threadId,
    observedAtMs: Date.parse("2026-08-02T03:07:26.632Z"),
  }]);
  assert.equal(fileReads, readsAfterFirstLoad);

  fs.appendFileSync(logPath, `${viewLine("2026-08-02T03:08:26.632Z")}\n`);
  assert.deepEqual(fixtureViews(options), [{
    threadId,
    observedAtMs: Date.parse("2026-08-02T03:08:26.632Z"),
  }]);
  assert.ok(fileReads > readsAfterFirstLoad);
});

test("keeps at most four parsed Codex view log entries in process memory", (t) => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-view-cache-limit-"));
  t.after(() => fs.rmSync(logRoot, { recursive: true, force: true }));
  const day = path.join(logRoot, "2026", "08", "02");
  fs.mkdirSync(day, { recursive: true });
  const threadId = "00000002-0000-7000-a000-000000000002";
  const line = `2026-08-02T03:07:26.632Z info [electron-message-handler] thread_stream_view_activity_changed active=true conversationId=${threadId} rendererWebContentsId=1 rendererWindowAppearance=primary rendererWindowFocused=true rendererWindowId=1 rendererWindowVisible=true resumeState=resumed streamRole=null\n`;
  const createLog = (pid: number, suffix: number, mtime: string): string => {
    const filePath = path.join(
      day,
      `codex-desktop-0000000c-0000-4000-9000-00000000000c-${pid}-t0-i1-025846-${suffix}.log`,
    );
    fs.writeFileSync(filePath, line);
    fs.utimesSync(filePath, new Date(mtime), new Date(mtime));
    return filePath;
  };
  createLog(71001, 1, "2026-08-02T03:00:05.000Z");
  createLog(71002, 2, "2026-08-02T03:00:04.000Z");
  createLog(71003, 3, "2026-08-02T03:00:03.000Z");
  createLog(71004, 4, "2026-08-02T03:00:02.000Z");
  createLog(71005, 5, "2026-08-02T03:00:01.000Z");
  fixtureViews({
    desktopPids: new Set(),
    unreadThreadIds: new Set(),
    nowMs: 0,
    logRoot,
  });

  const originalReadSync = fs.readSync;
  let fileReads = 0;
  t.mock.method(fs, "readSync", ((...args: unknown[]) => {
    fileReads += 1;
    return Reflect.apply(originalReadSync, fs, args) as number;
  }) as typeof fs.readSync);
  const options = {
    unreadThreadIds: new Set([threadId]),
    nowMs: new Date(2026, 7, 2, 12).getTime(),
    logRoot,
  };

  fixtureViews({ ...options, desktopPids: new Set([71001, 71002, 71003, 71004]) });
  const readsAfterFourFiles = fileReads;
  assert.ok(readsAfterFourFiles >= 4);
  fixtureViews({ ...options, desktopPids: new Set([71001, 71002, 71003, 71004]) });
  assert.equal(fileReads, readsAfterFourFiles);
  fixtureViews({ ...options, desktopPids: new Set([71005]) });
  const readsAfterFifthFile = fileReads;
  assert.ok(readsAfterFifthFile > readsAfterFourFiles);
  fixtureViews({ ...options, desktopPids: new Set([71001]) });
  assert.ok(fileReads > readsAfterFifthFile);
});

test("uses a restart-stable opaque identity only while a Codex thread is unread", () => {
  const projectPath = "/Users/fixture/work/project-a";
  const threadId = "0000000d-0000-4000-9000-00000000000d";
  const unreadState = {
    projectNamesByPath: new Map([[projectPath, "Project A"]]),
    threadProjectPathsById: new Map([[threadId, projectPath]]),
    unreadThreadIds: new Set([threadId]),
    unreadStateLoaded: true,
    localProjectsLoaded: true,
    threadProjectAssignmentsLoaded: true,
    threadProjectMappingsComplete: true,
    loaded: true,
  };

  const first = codexCurrentDesktopSignals(unreadState)[0];
  const afterWatcherRestart = codexCurrentDesktopSignals({
    ...unreadState,
  })[0];
  const read = codexCurrentDesktopSignals({
    ...unreadState,
    unreadThreadIds: new Set<string>(),
  })[0];

  assert.match(first.completionId ?? "", /^[0-9a-f]{64}$/u);
  assert.equal(afterWatcherRestart.completionId, first.completionId);
  assert.equal(read, undefined);
  assert.doesNotMatch(first.completionId ?? "", new RegExp(threadId, "iu"));
});
