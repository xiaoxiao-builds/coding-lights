import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DAEMON_RESPONSE_MAX_BYTES,
  WINDOWS_CURRENT_EVENT_LIMIT,
  WINDOWS_EVENT_REQUEST_MAX_BYTES,
  WINDOWS_PROCESS_SNAPSHOT_LIMIT,
  buildWindowsWatcherEvents,
  buildWindowsWatcherSnapshot,
  classifyWindowsProcess,
  createDaemonAccessTokenCache,
  daemonAccessTokenPath,
  directLoopbackFetch,
  extractWindowsProjectPath,
  reportWindowsWatcherEvents,
  resolveDaemonAccessToken,
  windowsAppDataLocations,
} from "../src/windows/index.mjs";
import { projectIdFromPath } from "../src/shared/project-identity.mjs";
import { verifyDirectLoopbackTransport, verifyWatcherTransport } from "./loopback-transport-helper.mjs";
import {
  WindowsWatcherRunner,
  buildWindowsWatcherPollResult,
  collectDaemonWindowsInactiveEvents,
  defaultWindowsPowerShellBin,
  defaultWindowsTasklistBin,
  collectWindowsProcessIdentity,
  collectWindowsProcessSnapshot,
  parseWindowsProcessSnapshotJson,
  parseWindowsTasklistCsv,
  parseWindowsWatcherArgs,
  windowsFailureBackoffMs,
  windowsPollIntervalMs,
} from "../src/windows/runner.mjs";

const fixturePath = new URL("../fixtures/windows-processes.json", import.meta.url);
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const VALID_TOKEN = "W".repeat(43);
const TASK_GENERATION = "b".repeat(32);
const ACK_GENERATION = "d".repeat(32);
const CODEX_PROJECT_ID = projectIdFromPath("C:\\work\\immersive_creator", {
  platform: "win32",
  nativePlatform: "fixture",
});
const CLAUDE_PROJECT_ID = projectIdFromPath("C:\\work\\coding_lights", {
  platform: "win32",
  nativePlatform: "fixture",
});
const CURSOR_PROJECT_ID = projectIdFromPath("C:\\work\\cursor_project", {
  platform: "win32",
  nativePlatform: "fixture",
});
const CODEX_TASK_ID = "codex-windows-process-4100-202607020000000000000";
const REUSED_CODEX_TASK_ID = "codex-windows-process-4100-202607020005000000000";
const CLAUDE_TASK_ID = "claude-windows-process-4300-202607020000020000000";
const CURSOR_TASK_ID = "grok-build-windows-process-4350-202607020000030000000";

test("Windows watcher keeps loopback response, process, and current-event limits small", () => {
  assert.equal(DEFAULT_DAEMON_RESPONSE_MAX_BYTES, 256 * 1024);
  assert.equal(WINDOWS_PROCESS_SNAPSHOT_LIMIT, 64);
  assert.equal(WINDOWS_CURRENT_EVENT_LIMIT, 320);
  assert.equal(WINDOWS_EVENT_REQUEST_MAX_BYTES, 16 * 1024);
});

test("Windows background watcher has no persistence, history, transcript, or database path", () => {
  const sources = [
    fs.readFileSync(new URL("../src/windows/index.mjs", import.meta.url), "utf8"),
    fs.readFileSync(new URL("../src/windows/runner.mjs", import.meta.url), "utf8"),
    fs.readFileSync(new URL("../src/shared/daemon-loopback.mjs", import.meta.url), "utf8"),
    fs.readFileSync(new URL("../src/shared/process-watcher.mjs", import.meta.url), "utf8"),
    fs.readFileSync(new URL("../src/shared/grok-build-task.mjs", import.meta.url), "utf8"),
  ].join("\n");
  for (const forbidden of [
    "writeFile",
    "appendFile",
    "createWriteStream",
    "localStorage",
    "indexedDB",
    "leveldb",
    "sqlite",
    "transcript",
    "history.jsonl",
    "Get-ChildItem",
    "CommandLine",
  ]) {
    assert.equal(sources.toLowerCase().includes(forbidden.toLowerCase()), false, forbidden);
  }
});

verifyWatcherTransport("Windows", "win32", reportWindowsWatcherEvents);

test("Windows runner loopback transport ignores proxy env and refuses redirects", async () => {
  await verifyDirectLoopbackTransport(directLoopbackFetch);
});

test("Windows retains replacement decoding for malformed UTF-8 inside JSON strings", async (t) => {
  const server = http.createServer((_request, response) => {
    response.end(Buffer.concat([Buffer.from('{"data":"'), Buffer.from([255]), Buffer.from('"}')]));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await directLoopbackFetch(`http://127.0.0.1:${server.address().port}/projects`);
  assert.deepEqual(await response.json(), {data: "\uFFFD"});
});

test("Windows PowerShell helper enforces loopback, direct HTTP, and bounded token handling", () => {
  const common = fs.readFileSync(
    new URL("../scripts/windows-daemon.ps1", import.meta.url),
    "utf8",
  );
  assert.match(common, /\$Value -match '\^\[A-Za-z0-9_-\]\{43,128\}\\z'/u);
  assert.match(common, /\^http:\/\/\(127\\\.0\\\.0\\\.1\|localhost\):\(\[0-9\]\{1,5\}\)\\z/u);
  assert.match(common, /\$handler\.UseProxy = \$false/u);
  assert.match(common, /\$handler\.AllowAutoRedirect = \$false/u);
  assert.match(common, /CodingLightsDaemonResponseMaxBytes = 262144/u);
});

test("Windows diagnostics reject the retired option and omit process arguments from both exports",
  { skip: process.platform !== "win32" }, (t) => {
    const shell = process.env.CODING_LIGHT_POWERSHELL_BIN || defaultWindowsPowerShellBin(process.env);
    assert.ok(shell && path.isAbsolute(shell));
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-diag-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^CODING_LIGHT_/iu.test(key)));
    Object.assign(env, { TMP: root, TEMP: root, CODING_LIGHT_ACCESS_TOKEN_FILE: path.join(root, "absent") });
    execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", fileURLToPath(new URL("./windows-diagnostics.fixture.ps1", import.meta.url))],
      { cwd: root, env, timeout: 30_000 });
    const plain = path.join(root, "plain");
    const standard = path.join(root, "CodingLightsDiagnostics");
    const previous = "coding-lights-windows-20000101-000000";
    assert.deepEqual(fs.readdirSync(path.join(standard, previous)), ["previous.txt"]);
    const reports = fs.readdirSync(standard).filter(name => name !== previous).sort();
    const [folder] = reports;
    assert.deepEqual(reports, [folder, folder + ".zip"]);
    assert.equal(fs.readdirSync(plain).length, 1);
    for (const dir of [path.join(plain, fs.readdirSync(plain)[0]), path.join(standard, folder), path.join(root, "unpacked")]) {
      const read = name => fs.readFileSync(path.join(dir, name), "utf8").replace(/^\uFEFF/u, "");
      assert.deepEqual(fs.readdirSync(dir).sort(),
        ["README.txt", "daemon-summary.json", "processes.json", "repo.json", "system.json", "tools.json"]);
      for (const name of fs.readdirSync(dir)) assert.equal(/fixture-(?:argument|title|path|unknown)|CommandLine/iu.test(read(name)), false);
      const row = JSON.parse(read("processes.json"));
      assert.equal(row.name, "node");
      assert.equal(row.id, 42);
      const summary = JSON.parse(read("daemon-summary.json"));
      assert.equal(summary.health.ok, true);
      assert.equal(summary.health.data.status, "running");
      assert.equal(summary.projects.taskCount, 1);
    }
  });

test("resolves Windows runner daemon access tokens and fails closed without one", async () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local",
    USERPROFILE: "C:\\Users\\fixture",
    CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN,
  };
  assert.equal(resolveDaemonAccessToken({ env, platform: "win32" }), VALID_TOKEN);
  assert.equal(
    daemonAccessTokenPath({ env: { LOCALAPPDATA: env.LOCALAPPDATA }, platform: "win32" }),
    "C:\\Users\\fixture\\AppData\\Local\\CodingLightsSource\\daemon-access-token",
  );
  assert.equal(
    daemonAccessTokenPath({
      env: { APPDATA: "C:\\Users\\fixture\\AppData\\Roaming" },
      platform: "win32",
    }),
    "C:\\Users\\fixture\\AppData\\Roaming\\CodingLightsSource\\daemon-access-token",
  );

  let fetchCalled = false;
  await assert.rejects(
    reportWindowsWatcherEvents([{}], {
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "C:\\missing\\token" },
      platform: "win32",
      fetchImpl: async () => {
        fetchCalled = true;
        return { ok: true };
      },
    }),
    /access token is unavailable/,
  );
  assert.equal(fetchCalled, false);
});

test("Windows reconciliation preserves its watcher lease across a 401 retry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-windows-lease-rotation-"));
  const tokenPath = path.join(root, "daemon-access-token");
  const rotatedToken = "Z".repeat(43);
  fs.writeFileSync(tokenPath, `${VALID_TOKEN}\n`, { mode: 0o600 });
  const requests = [];
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath },
    platform: "win32",
    tokenCache: createDaemonAccessTokenCache(),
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

  assert.equal(result.deliveryFailed, false);
  assert.deepEqual(requests, [
    {
      authorization: `Bearer ${VALID_TOKEN}`,
      watcherLease: "windows",
    },
    {
      authorization: `Bearer ${rotatedToken}`,
      watcherLease: "windows",
    },
  ]);
});

test("Windows source watcher defaults only to the isolated source daemon and token", async () => {
  let tokenFileRead = false;
  const requests = [];
  const results = await reportWindowsWatcherEvents([{ task_id: "source-default" }], {
    env: {
      LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local",
      USERPROFILE: "C:\\Users\\fixture",
      CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN,
    },
    platform: "win32",
    onTokenRead: () => {
      tokenFileRead = true;
    },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  assert.equal(daemonAccessTokenPath({
    env: { LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local" },
    platform: "win32",
  }), "C:\\Users\\fixture\\AppData\\Local\\CodingLightsSource\\daemon-access-token");
  assert.equal(tokenFileRead, false);
  assert.equal(requests[0].url, "http://127.0.0.1:18765/event");
  assert.equal(results[0].ok, true);
});


test("derives Windows application data locations without touching product logic", () => {
  const locations = windowsAppDataLocations({
    APPDATA: "C:\\Users\\fixture\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local",
    USERPROFILE: "C:\\Users\\fixture",
  });

  assert.equal(locations.codingLights[0], "C:\\Users\\fixture\\AppData\\Roaming\\CodingLights");
  assert.equal(locations.claude[0], "C:\\Users\\fixture\\.claude");
  assert.equal(locations.codex[0], "C:\\Users\\fixture\\.codex");
  assert.equal(locations.grokBuild[0], "C:\\Users\\fixture\\.cursor");
});

test("classifies Windows Claude, Codex, and Cursor process candidates", () => {
  assert.equal(
    classifyWindowsProcess({
      name: "node.exe",
      commandLine: "node C:\\Users\\fixture\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js --cd C:\\work\\demo",
    }),
    null,
  );

  assert.deepEqual(
    classifyWindowsProcess({
      name: "claude.exe",
      path: "C:\\Users\\fixture\\AppData\\Local\\Programs\\Claude\\claude.exe",
    }),
    { agent: "claude-code", family: "claude-cli-or-desktop", confidence: "candidate" },
  );

  assert.deepEqual(
    classifyWindowsProcess({
      name: "cursor-agent.exe",
      path: "C:\\Users\\fixture\\AppData\\Local\\Programs\\Cursor\\cursor-agent.exe",
    }),
    { agent: "grok-build", family: "grok-build-agent", confidence: "candidate" },
  );

  assert.equal(classifyWindowsProcess({ name: "notepad.exe" }), null);
});

test("builds a safe watcher snapshot from fixture process rows", () => {
  const snapshot = buildWindowsWatcherSnapshot({
    processes: fixture.processes,
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  });

  assert.equal(snapshot.platform, "windows");
  assert.equal(snapshot.classifiedProcesses.length, 4);
  assert.equal(snapshot.processSummary.find((row) => row.agent === "codex")?.count, 1);
  assert.equal(snapshot.processSummary.find((row) => row.agent === "claude-code")?.count, 2);
  assert.equal(snapshot.processSummary.find((row) => row.agent === "grok-build")?.count, 1);

  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("prompt"), false);
  assert.equal(serialized.includes("transcript"), false);
  assert.equal(serialized.includes("token"), false);
  assert.equal(serialized.includes("@openai"), false);
  assert.equal(serialized.includes("@anthropic-ai"), false);
});

test("bounds Windows snapshots and event batches before retaining current state", async () => {
  const processes = Array.from({ length: 100 }, (_, index) => ({
    pid: index + 1,
    name: "codex.exe",
    creationIdentity: `2026-07-02T00:00:${String(index % 60).padStart(2, "0")}.0000000Z`,
    cwd: `C:\\work\\project-${index}`,
  }));
  const snapshot = buildWindowsWatcherSnapshot({
    processes,
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  });
  assert.equal(snapshot.classifiedProcesses.length, WINDOWS_PROCESS_SNAPSHOT_LIMIT);
  assert.equal(buildWindowsWatcherEvents(snapshot).length, WINDOWS_PROCESS_SNAPSHOT_LIMIT);

  let tokenRead = false;
  let fetchCalled = false;
  await assert.rejects(
    reportWindowsWatcherEvents(
      Array.from({ length: WINDOWS_CURRENT_EVENT_LIMIT + 1 }, () => ({})),
      {
        env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "C:\\must-not-be-read" },
        platform: "win32",
        onTokenRead: () => {
          tokenRead = true;
        },
        fetchImpl: async () => {
          fetchCalled = true;
          return { ok: true };
        },
      },
    ),
    /event batch exceeds/u,
  );
  assert.equal(tokenRead, false);
  assert.equal(fetchCalled, false);

  await assert.rejects(
    reportWindowsWatcherEvents([{
      task_id: "oversized",
      message: "x".repeat(WINDOWS_EVENT_REQUEST_MAX_BYTES),
    }], {
      env: { CODING_LIGHT_ACCESS_TOKEN_FILE: "C:\\must-not-be-read" },
      platform: "win32",
      onTokenRead: () => {
        tokenRead = true;
      },
      fetchImpl: async () => {
        fetchCalled = true;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    }),
    /event exceeds 16384 bytes/u,
  );
  assert.equal(tokenRead, false);
  assert.equal(fetchCalled, false);
});

test("extracts only structured Windows project paths and ignores process arguments", () => {
  const env = fixture.env;

  assert.equal(
    extractWindowsProjectPath(
      {
        name: "codex.exe",
        workingDirectory: "C:\\work\\space project",
      },
      env,
    ),
    "C:\\work\\space project",
  );

  assert.equal(
    extractWindowsProjectPath(
      {
        name: "claude.exe",
        path: "C:\\Users\\fixture\\AppData\\Local\\Programs\\Claude\\claude.exe",
        cwd: "C:\\Users\\fixture",
        commandLine: "claude.exe --cwd C:\\work\\must-not-be-read",
      },
      env,
    ),
    null,
  );
});

test("maps Windows watcher snapshots to minimal daemon event payloads", () => {
  const snapshot = buildWindowsWatcherSnapshot({
    processes: fixture.processes,
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  });

  const events = buildWindowsWatcherEvents(snapshot);

  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((event) => [event.agent, event.project_id, event.task_id, event.cwd]),
    [
      ["codex-desktop", CODEX_PROJECT_ID, CODEX_TASK_ID, "C:\\work\\immersive_creator"],
      ["claude-code", CLAUDE_PROJECT_ID, CLAUDE_TASK_ID, "C:\\work\\coding_lights"],
      ["grok-build", CURSOR_PROJECT_ID, CURSOR_TASK_ID, "C:\\work\\cursor_project"],
    ],
  );

  for (const event of events) {
    assert.equal(event.status, "idle");
    assert.match(event.message, /已打开/u);
    assert.equal(event.platform, "windows");
    assert.equal(event.source, "windows_platform_watcher");
    assert.equal(event.timestamp, "2026-07-02T00:00:00.000Z");
    assert.equal(Object.hasOwn(event, "raw"), false);
  }

  assert.deepEqual(
    buildWindowsWatcherEvents({
      processes: [{
        pid: 9999,
        name: "codex.exe",
        cwd: "C:\\work\\missing-start-identity",
      }],
      env: fixture.env,
    }),
    [],
  );
});

test("Windows project ids normalize case but keep same basenames in different paths separate", () => {
  const events = buildWindowsWatcherEvents(buildWindowsWatcherSnapshot({
    processes: [
      {
        pid: 8100,
        name: "cursor-agent.exe",
        creationIdentity: "2026-07-02T00:00:10.0000000Z",
        cwd: "C:\\Company\\demo",
      },
      {
        pid: 8200,
        name: "cursor-agent.exe",
        creationIdentity: "2026-07-02T00:00:11.0000000Z",
        cwd: "c:/personal/DEMO",
      },
    ],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  }));
  assert.equal(events.length, 2);
  assert.notEqual(events[0].project_id, events[1].project_id);
  assert.equal(
    projectIdFromPath("C:\\Company\\demo", { platform: "win32", nativePlatform: "fixture" }),
    projectIdFromPath("c:/company/DEMO", { platform: "win32", nativePlatform: "fixture" }),
  );
});

test("reports Windows watcher events through an injectable fetch implementation", async () => {
  const event = buildWindowsWatcherEvents(
    buildWindowsWatcherSnapshot({
      processes: fixture.processes,
      env: fixture.env,
      nowIso: "2026-07-02T00:00:00.000Z",
    }),
  )[0];
  const calls = [];
  const controller = new AbortController();

  const results = await reportWindowsWatcherEvents([event], {
    daemonEventUrl: "http://127.0.0.1:8765/event",
    env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    signal: controller.signal,
    requestTimeoutMs: 1_234,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: { event_id: "evt-test" } }),
      };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8765/event");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${VALID_TOKEN}`);
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(calls[0].init.timeoutMs, 1_234);
  assert.equal(JSON.parse(calls[0].init.body).platform, "windows");
  assert.deepEqual(results.map((result) => result.ok), [true]);
  assert.equal("data" in results[0], false);
});

test("parses an explicitly complete or overflowed PowerShell process snapshot", () => {
  assert.deepEqual(
    parseWindowsProcessSnapshotJson(JSON.stringify({
      overflow: false,
      rows: [{
        pid: 4100,
        name: "codex.exe",
        path: "C:\\Program Files\\Codex\\codex.exe",
        creation_identity: "2026-07-02T00:00:00.0000000Z",
        CommandLine: "codex.exe --cd C:\\work\\must-not-be-read",
      }],
    })),
    {
      processes: [{
        pid: 4100,
        name: "codex.exe",
        path: "C:\\Program Files\\Codex\\codex.exe",
        creationIdentity: "2026-07-02T00:00:00.0000000Z",
      }],
      overflow: false,
    },
  );

  assert.throws(
    () => parseWindowsProcessSnapshotJson(""),
    /no structured result/u,
  );
  for (const row of [{}, { pid: 4100, name: "codex.exe" }]) {
    assert.throws(
      () => parseWindowsProcessSnapshotJson(JSON.stringify({ overflow: false, rows: [row] })),
      /PID plus creation identity/u,
    );
  }
  const bounded = parseWindowsProcessSnapshotJson(JSON.stringify({
    overflow: false,
    rows: Array.from(
      { length: 65 },
      (_, index) => ({
        pid: index + 1,
        name: "codex.exe",
        creation_identity: "2026-07-02T00:00:00.0000000Z",
      }),
    ),
  }));
  assert.equal(bounded.processes.length, 64);
  assert.equal(bounded.overflow, true);
  assert.equal(
    parseWindowsProcessSnapshotJson(JSON.stringify({
      overflow: false,
      rows: [{
        pid: 1,
        name: "codex.exe",
        path: `C:\\${"p".repeat(2_000)}`,
        creation_identity: "2026-07-02T00:00:00.0000000Z",
      }],
    })).processes[0].path.length,
    1024,
  );
});

test("collects a bounded Windows process snapshot through PowerShell", async () => {
  const calls = [];
  const controller = new AbortController();
  const snapshot = await collectWindowsProcessSnapshot({
    allowNonWindows: true,
    env: {
      CODING_LIGHT_POWERSHELL_BIN:
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    },
    signal: controller.signal,
    execFileImpl: (command, args, options, callback) => {
      calls.push({ command, args, options });
      callback(null, JSON.stringify({
        overflow: false,
        rows: [{
          pid: 4100,
          name: "codex.exe",
          path: "C:\\Program Files\\Codex\\codex.exe",
          creation_identity: "2026-07-02T00:00:00.0000000Z",
        }],
      }), "");
    },
  });

  assert.equal(
    calls[0].command,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.equal(calls[0].args.includes("-NoProfile"), true);
  assert.equal(calls[0].args.includes("Get-CimInstance Win32_Process"), false);
  assert.match(calls[0].args.at(-1), /Get-CimInstance -ClassName Win32_Process -Filter/u);
  assert.match(calls[0].args.at(-1), /Name = 'codex\.exe'/u);
  assert.match(calls[0].args.at(-1), /Select-Object -First 65/u);
  assert.match(calls[0].args.at(-1), /\$Rows\.Count -gt 64/u);
  assert.match(calls[0].args.at(-1), /Select-Object -First 64/u);
  assert.match(calls[0].args.at(-1), /CreationDate/u);
  assert.match(calls[0].args.at(-1), /creation_identity/u);
  assert.doesNotMatch(calls[0].args.at(-1), /\$Candidates\s*=/u);
  assert.doesNotMatch(calls[0].args.at(-1), /CommandLine/u);
  assert.doesNotMatch(calls[0].args.at(-1), /node\.exe/u);
  assert.match(calls[0].args.at(-1), /ExecutablePath/u);
  assert.equal(calls[0].options.timeout, 10_000);
  assert.equal(calls[0].options.maxBuffer, 1024 * 1024);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.deepEqual(snapshot, {
    processes: [{
      pid: 4100,
      name: "codex.exe",
      path: "C:\\Program Files\\Codex\\codex.exe",
      creationIdentity: "2026-07-02T00:00:00.0000000Z",
    }],
    overflow: false,
  });
});

test("collects only a bounded native tasklist identity between full Windows snapshots", async () => {
  const calls = [];
  const controller = new AbortController();
  const identity = await collectWindowsProcessIdentity({
    allowNonWindows: true,
    env: {
      CODING_LIGHT_TASKLIST_BIN: "C:\\Windows\\System32\\tasklist.exe",
    },
    signal: controller.signal,
    execFileImpl: (command, args, options, callback) => {
      calls.push({ command, args, options });
      callback(null, [
        '"System Idle Process","0","Services","0","8 K"',
        '"Claude.exe","4101","Console","1","12,344 K"',
        '"Codex.exe","4100","Console","1","9,876 K"',
      ].join("\r\n"), "");
    },
  });

  assert.equal(calls[0].command, "C:\\Windows\\System32\\tasklist.exe");
  assert.deepEqual(calls[0].args, ["/FO", "CSV", "/NH"]);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.timeout, 10_000);
  assert.equal(calls[0].options.maxBuffer, 1024 * 1024);
  assert.deepEqual(identity, {
    signature: JSON.stringify([
      { pid: 4100, name: "codex" },
      { pid: 4101, name: "claude" },
    ]),
    overflow: false,
  });

  assert.throws(() => parseWindowsTasklistCsv(" \r\n"), /empty/u);
  assert.deepEqual(parseWindowsTasklistCsv('"explorer.exe","101"'), {
    signature: "[]",
    overflow: false,
  });
  const overflowRows = Array.from(
    { length: 257 },
    (_, index) => `"cursor.exe","${index + 1}","Console","1","1,024 K"`,
  ).join("\r\n");
  assert.equal(
    parseWindowsTasklistCsv(overflowRows).overflow,
    true,
  );
  assert.throws(
    () => parseWindowsTasklistCsv('"codex.exe","not-a-pid"'),
    /invalid process identifier/u,
  );
});

test("Windows process collection defaults to absolute System32 paths and rejects relative overrides", async () => {
  assert.equal(
    defaultWindowsPowerShellBin({ SystemRoot: "D:\\Windows" }),
    "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.equal(
    defaultWindowsTasklistBin({ SystemRoot: "D:\\Windows" }),
    "D:\\Windows\\System32\\tasklist.exe",
  );
  assert.equal(
    defaultWindowsPowerShellBin({ SystemRoot: "\\\\server\\Windows" }),
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  for (const invalid of ["", "powershell.exe", "\\tools\\powershell.exe", "\\\\server\\share\\powershell.exe"]) {
    await assert.rejects(
      collectWindowsProcessSnapshot({
        allowNonWindows: true,
        env: { CODING_LIGHT_POWERSHELL_BIN: invalid },
        execFileImpl: () => {
          throw new Error("must not execute");
        },
      }),
      /requires CODING_LIGHT_POWERSHELL_BIN/u,
    );
  }
  await assert.rejects(
    collectWindowsProcessIdentity({
      allowNonWindows: true,
      env: { CODING_LIGHT_TASKLIST_BIN: "" },
      execFileImpl: () => {
        throw new Error("must not execute");
      },
    }),
    /requires CODING_LIGHT_TASKLIST_BIN/u,
  );
  await assert.rejects(
    collectWindowsProcessIdentity({
      allowNonWindows: true,
      env: { CODING_LIGHT_TASKLIST_BIN: "tasklist.exe" },
      execFileImpl: () => {
        throw new Error("must not execute");
      },
    }),
    /requires CODING_LIGHT_TASKLIST_BIN/u,
  );
});

test("builds inactive events when a previously running Windows process disappears", () => {
  const first = buildWindowsWatcherPollResult({
    processes: fixture.processes,
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  });
  const second = buildWindowsWatcherPollResult({
    processes: [fixture.processes[2]],
    previousRunningEvents: first.runningEvents,
    env: fixture.env,
    nowIso: "2026-07-02T00:00:05.000Z",
  });

  assert.equal(first.runningEvents.length, 3);
  assert.equal(second.runningEvents.length, 1);
  assert.equal(second.inactiveEvents.length, 2);
  assert.equal(second.inactiveEvents[0].status, "inactive");
  assert.equal(second.inactiveEvents[0].agent, "codex-desktop");
  assert.equal(Object.hasOwn(second.inactiveEvents[0], "raw"), false);
  assert.equal(second.inactiveEvents[1].agent, "grok-build");
});

test("reconciles Windows process and owned hook tasks from daemon state", async () => {
  const currentSnapshot = buildWindowsWatcherSnapshot({
    processes: [fixture.processes[0]],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:05.000Z",
  });
  const currentEvents = buildWindowsWatcherEvents(currentSnapshot);
  const controller = new AbortController();
  const calls = [];
  const result = await collectDaemonWindowsInactiveEvents(currentEvents, {
    daemonEventUrl: "http://127.0.0.1:8765/event",
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    nowIso: "2026-07-02T00:00:05.000Z",
    signal: controller.signal,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [
            {
              project_id: currentEvents[0].project_id,
              project_name: currentEvents[0].project_name,
              tasks: [{ ...currentEvents[0], generation: TASK_GENERATION }],
            },
            {
              project_id: "project",
              project_name: "Project",
              tasks: [
              {
                project_id: "project",
                task_id: "claude-windows-process-999-202607020000000000000",
                agent: "claude-code",
                platform: "windows",
                source: "windows_platform_watcher",
                generation: TASK_GENERATION,
                current_status: "idle",
                cwd: "C:\\work\\project",
              },
              {
                project_id: "project",
                task_id: "grok-build-hook-session",
                agent: "grok-build",
                platform: "windows",
                source: "grok_build_hook_activity",
                generation: TASK_GENERATION,
                current_status: "running",
              },
              {
                project_id: "project",
                task_id: "claude-hook-session",
                agent: "claude-code",
                platform: "windows",
                source: "claude_code_stop_hook",
                generation: TASK_GENERATION,
                current_status: "completed",
              },
              {
                project_id: "project",
                task_id: "grok-build-hook-macos-session",
                agent: "grok-build",
                platform: "macos",
                source: "grok_build_hook_activity",
                current_status: "running",
              },
              ],
            },
          ],
        }),
      };
    },
    rawProcesses: currentSnapshot.classifiedProcesses,
  });

  assert.equal(result.deliveryFailed, false);
  assert.equal(result.activeTaskKeys.has(
    `windows:codex-desktop:${CODEX_PROJECT_ID}:${CODEX_TASK_ID}`,
  ), true);
  assert.deepEqual(result.events.map((event) => [event.task_id, event.status, Object.hasOwn(event, "raw")]), [
    ["claude-windows-process-999-202607020000000000000", "inactive", false],
    ["grok-build-hook-session", "inactive", false],
    ["claude-hook-session", "inactive", false],
  ]);
  assert.equal(result.events[0].expected_generation, TASK_GENERATION);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:8765/projects");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${VALID_TOKEN}`);
  assert.equal(
    calls[0].init.headers["X-Coding-Lights-Watcher-Lease"],
    "windows",
  );
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(calls[0].init.timeoutMs, 2_000);
});

test("rejects an overflowed daemon Windows task snapshot before reconciliation", async () => {
  const tasks = Array.from({ length: 300 }, (_, index) => ({
    project_id: "project",
    task_id: `grok-build-windows-process-${index}`,
    agent: "grok-build",
    platform: "windows",
    generation: TASK_GENERATION,
    current_status: "idle",
    cwd: `C:\\work\\project-${index}`,
  }));
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    logger: { warn: () => {} },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: [{ project_id: "project", project_name: "Project", tasks }],
      }),
    }),
  });

  assert.deepEqual(result, { events: [], deliveryFailed: true, activeTaskKeys: null });
});

test("Windows reconciliation fails closed without a valid task generation", async () => {
  const warnings = [];
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    logger: { warn: (...args) => warnings.push(args) },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: [{
          project_id: "project",
          project_name: "Project",
          tasks: [{
            project_id: "project",
            task_id: "grok-build-windows-process-stale",
            agent: "grok-build",
            platform: "windows",
            generation: "B".repeat(32),
            current_status: "idle",
          }],
        }],
      }),
    }),
  });

  assert.deepEqual(result, { events: [], deliveryFailed: true, activeTaskKeys: null });
  assert.equal(warnings.length, 1);
});

async function assertRejectedSnapshot(snapshot) {
  let reads = 0;
  let posts = 0;
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => [],
    fetchImpl: async (_url, options = {}) => {
      if (options.method === "GET") {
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

test("Windows runner fails closed for mismatched or non-canonical owned task metadata", async () => {
  const baseTask = {
    project_id: "windows-project",
    task_id: "grok-build-hook-owned",
    agent: "grok-build",
    platform: "windows",
    source: "grok_build_hook_activity",
    generation: TASK_GENERATION,
    current_status: "completed",
  };
  const cases = [
    { ...baseTask, project_id: "other-project" },
    { ...baseTask, source: "cursor_hook_evil" },
    ...["agent", "platform", "source", "task_id", "project_id", "generation"].map(key =>
      ({ ...baseTask, [key]: [baseTask[key]] })),
    { ...baseTask, task_id: CURSOR_TASK_ID },
    {
      ...baseTask,
      task_id: CODEX_TASK_ID,
      agent: "codex",
      source: "windows_platform_watcher",
    },
    {
      ...baseTask,
      task_id: "grok-build-hook-cross-owner",
      agent: "claude-code",
      source: "claude_code_stop_hook",
    },
  ];

  for (const task of cases) {
    await assertRejectedSnapshot({
      data: [{ project_id: "windows-project", project_name: "Windows Project", tasks: [task] }],
    });
  }
});

test("Windows runner fails closed for missing or cross-owner acknowledgement sources", async () => {
  const baseAcknowledgement = {
    project_id: "windows-project",
    project_name: "Windows Project",
    task_id: "grok-build-hook-acknowledged",
    agent: "grok-build",
    platform: "windows",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
  };
  const cases = [
    { ...baseAcknowledgement, source: undefined },
    { ...baseAcknowledgement, source: "claude_code_visible_ack_hook" },
    {
      ...baseAcknowledgement,
      task_id: "codex-acknowledged",
      agent: "codex-desktop",
      source: "codex_desktop_view_ack",
    },
  ];

  for (const acknowledgement of cases) {
    await assertRejectedSnapshot({ data: [], acknowledged_completions: [acknowledgement] });
  }
});

test("Windows reconciliation retires only a Cursor acknowledgement whose exact source disappeared", async () => {
  const cursorSnapshot = buildWindowsWatcherSnapshot({
    processes: [fixture.processes.find((row) => row.name === "cursor-agent.exe")],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:05.000Z",
  });
  const cursorCurrentEvent = buildWindowsWatcherEvents(cursorSnapshot)[0];
  assert.equal(cursorCurrentEvent.agent, "grok-build");
  const acknowledgement = {
    project_id: cursorCurrentEvent.project_id,
    task_id: "grok-build-hook-acknowledged",
    agent: "grok-build",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
    platform: "windows",
  };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      data: [],
      acknowledged_completions: [acknowledgement],
    }),
  });

  const preserved = await collectDaemonWindowsInactiveEvents([cursorCurrentEvent], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl,
    rawProcesses: cursorSnapshot.classifiedProcesses,
  });
  assert.equal(preserved.deliveryFailed, false);
  assert.deepEqual(preserved.events, []);

  const retired = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl,
  });
  assert.equal(retired.deliveryFailed, false);
  assert.equal(retired.events.length, 1);
  assert.equal(retired.events[0].task_id, acknowledgement.task_id);
  assert.equal(retired.events[0].status, "inactive");
  assert.equal(retired.events[0].project_name, acknowledgement.project_id);
  assert.equal(retired.events[0].cwd, "");
  assert.equal(retired.events[0].expected_generation, ACK_GENERATION);
  assert.equal(Object.hasOwn(retired.events[0], "raw"), false);
});

test("Windows reconciliation preserves an empty-cwd acknowledgement until all raw Windows Cursor sources disappear", async () => {
  const cursorSnapshot = buildWindowsWatcherSnapshot({
    processes: [fixture.processes.find((row) => row.name === "cursor-agent.exe")],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:05.000Z",
  });
  const cursorCurrentEvent = buildWindowsWatcherEvents(cursorSnapshot)[0];
  assert.equal(cursorCurrentEvent.agent, "grok-build");
  const acknowledgement = {
    project_id: "cursor-unlinked",
    project_name: "Unlinked Cursor",
    task_id: "grok-build-hook-unlinked-ack",
    agent: "grok-build",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
    cwd: "",
    platform: "windows",
  };
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      data: [],
      acknowledged_completions: [acknowledgement],
    }),
  });

  const ambiguous = await collectDaemonWindowsInactiveEvents([cursorCurrentEvent], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl,
    rawProcesses: cursorSnapshot.classifiedProcesses,
  });
  assert.equal(ambiguous.deliveryFailed, false);
  assert.deepEqual(ambiguous.events, []);

  const fullyAbsent = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl,
  });
  assert.equal(fullyAbsent.deliveryFailed, false);
  assert.equal(fullyAbsent.events.length, 1);
  assert.equal(fullyAbsent.events[0].task_id, acknowledgement.task_id);
  assert.equal(fullyAbsent.events[0].status, "inactive");
  assert.equal(fullyAbsent.events[0].expected_generation, ACK_GENERATION);
  assert.equal(Object.hasOwn(fullyAbsent.events[0], "raw"), false);
});

test("Windows reconciliation fails closed instead of clearing a Cursor acknowledgement without generation", async () => {
  const warnings = [];
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    logger: { warn: (...args) => warnings.push(args) },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: [],
        acknowledged_completions: [{
          project_id: CURSOR_PROJECT_ID,
          project_name: "cursor_project",
          task_id: "grok-build-hook-invalid-ack",
          agent: "grok-build",
          source: "ui_user_ack",
          cwd: "C:\\work\\cursor_project",
          platform: "windows",
        }],
      }),
    }),
  });

  assert.deepEqual(result, { events: [], deliveryFailed: true, activeTaskKeys: null });
  assert.equal(warnings.length, 1);
});

test("Windows reconciliation separates raw tool presence from cwd-classified events for tasks and acknowledgements", async () => {
  const rawSnapshot = buildWindowsWatcherSnapshot({
    processes: [
      { ...fixture.processes[0], cwd: "" },
      { ...fixture.processes[2], workingDirectory: "" },
      { ...fixture.processes[3], currentDirectory: "" },
    ],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:05.000Z",
  });
  assert.deepEqual(buildWindowsWatcherEvents(rawSnapshot), []);

  const tasks = [
    {
      project_id: CODEX_PROJECT_ID,
      task_id: CODEX_TASK_ID,
      agent: "codex-desktop",
      platform: "windows",
      source: "windows_platform_watcher",
      generation: TASK_GENERATION,
      current_status: "idle",
    },
    {
      project_id: CLAUDE_PROJECT_ID,
      task_id: CLAUDE_TASK_ID,
      agent: "claude-code",
      platform: "windows",
      source: "windows_platform_watcher",
      generation: TASK_GENERATION,
      current_status: "idle",
    },
    {
      project_id: CURSOR_PROJECT_ID,
      task_id: CURSOR_TASK_ID,
      agent: "grok-build",
      platform: "windows",
      source: "windows_platform_watcher",
      generation: TASK_GENERATION,
      current_status: "idle",
    },
    {
      project_id: CLAUDE_PROJECT_ID,
      task_id: "claude-hook-session",
      agent: "claude-code",
      platform: "windows",
      source: "claude_code_stop_hook",
      generation: TASK_GENERATION,
      current_status: "completed",
    },
    {
      project_id: CURSOR_PROJECT_ID,
      task_id: "grok-build-hook-session",
      agent: "grok-build",
      platform: "windows",
      source: "grok_build_hook_attention",
      generation: TASK_GENERATION,
      current_status: "waiting_input",
    },
  ];
  const acknowledgements = [
    [CODEX_PROJECT_ID, "codex-ack", "codex-desktop"],
    [CLAUDE_PROJECT_ID, "claude-ack", "claude-code"],
    [CURSOR_PROJECT_ID, "cursor-ack", "grok-build"],
  ].map(([projectId, taskId, agent]) => ({
    project_id: projectId,
    project_name: projectId,
    task_id: taskId,
    agent,
    platform: "windows",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
    cwd: "",
  }));
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      data: [...new Set(tasks.map((task) => task.project_id))].map((projectId) => ({
        project_id: projectId,
        project_name: projectId,
        tasks: tasks.filter((task) => task.project_id === projectId),
      })),
      acknowledged_completions: acknowledgements,
    }),
  });

  const ambiguous = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl,
    rawProcesses: rawSnapshot.classifiedProcesses,
  });
  assert.equal(ambiguous.deliveryFailed, false);
  assert.deepEqual(ambiguous.events, []);

  const absent = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl,
    rawProcesses: [],
  });
  assert.equal(absent.deliveryFailed, false);
  assert.deepEqual(
    new Set(absent.events.map((event) => event.task_id)),
    new Set([...tasks.map((task) => task.task_id), ...acknowledgements.map((ack) => ack.task_id)]),
  );
  assert.equal(absent.events.every((event) => event.status === "inactive"), true);
});

test("Windows reconciliation preserves exact process tasks for ambiguous identity-only raw presence", async () => {
  const rawSnapshot = buildWindowsWatcherSnapshot({
    processes: [{
      ...fixture.processes[3],
      creationIdentity: "",
      currentDirectory: "",
    }],
    env: fixture.env,
  });
  assert.deepEqual(buildWindowsWatcherEvents(rawSnapshot), []);
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    rawProcesses: rawSnapshot.classifiedProcesses,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: [{
          project_id: CURSOR_PROJECT_ID,
          tasks: [{
            project_id: CURSOR_PROJECT_ID,
            task_id: CURSOR_TASK_ID,
            agent: "grok-build",
            platform: "windows",
            source: "windows_platform_watcher",
            generation: TASK_GENERATION,
            current_status: "idle",
          }],
        }],
      }),
    }),
  });
  assert.equal(result.deliveryFailed, false);
  assert.deepEqual(result.events, []);
});

test("Windows reconciliation validates 256 task and 256 acknowledgement rows before bounded output", async () => {
  const tasks = Array.from({ length: 256 }, (_, index) => ({
    project_id: "project",
    task_id: `grok-build-hook-task-${index}`,
    agent: "grok-build",
    platform: "windows",
    source: "grok_build_hook_activity",
    generation: TASK_GENERATION,
    current_status: "running",
  }));
  const acknowledgements = Array.from({ length: 256 }, (_, index) => ({
    project_id: "project",
    project_name: "Project",
    task_id: `cursor-ack-${index}`,
    agent: "grok-build",
    platform: "windows",
    source: "ui_user_ack",
    updated_at: "2025-01-01T00:00:00Z",
    generation: ACK_GENERATION,
    cwd: "",
  }));
  const response = (acks = acknowledgements) => async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      data: [{ project_id: "project", project_name: "Project", tasks }],
      acknowledged_completions: acks,
    }),
  });
  const bounded = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: response(),
  });
  assert.equal(bounded.deliveryFailed, false);
  assert.equal(bounded.events.length, 256);
  assert.equal(bounded.events.every((event) => event.task_id.startsWith("grok-build-hook-task-")), true);
  assert.equal(bounded.activeTaskKeys.size, 512);

  const invalidAfterOutputCap = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: response([
      ...acknowledgements.slice(0, 255),
      { ...acknowledgements[255], generation: "invalid" },
    ]),
  });
  assert.deepEqual(
    invalidAfterOutputCap,
    { events: [], deliveryFailed: true, activeTaskKeys: null },
  );

  const acknowledgementOverflow = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: response([...acknowledgements, { ...acknowledgements[0], task_id: "overflow" }]),
  });
  assert.deepEqual(
    acknowledgementOverflow,
    { events: [], deliveryFailed: true, activeTaskKeys: null },
  );
});

test("Windows runner never falls back to an unconditional inactive when reconciliation fails", async () => {
  const previous = buildWindowsWatcherPollResult({
    processes: [fixture.processes.find((row) => row.name === "cursor-agent.exe")],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  }).runningEvents[0];
  let postCount = 0;
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => [],
    reconcileDaemonTasks: async () => ({
      events: [],
      deliveryFailed: true,
      activeTaskKeys: null,
    }),
    fetchImpl: async () => {
      postCount += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  runner.previousRunningEvents = [previous];
  runner.rememberReportedEvent(previous);

  const result = await runner.poll();

  assert.equal(result.deliveryFailed, true);
  assert.deepEqual(result.reportResults, []);
  assert.equal(postCount, 0);
  assert.deepEqual(runner.previousRunningEvents, [previous]);
});

test("treats malformed daemon reconciliation responses as retryable delivery failures", async () => {
  const warnings = [];
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    logger: { warn: (...args) => warnings.push(args) },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
  });

  assert.deepEqual(result, { events: [], deliveryFailed: true, activeTaskKeys: null });
  assert.equal(warnings.length, 1);
});

test("default Windows reconciliation stays silent across repeated failures", async (t) => {
  let consoleErrors = 0;
  let consoleWarnings = 0;
  t.mock.method(console, "error", () => {
    consoleErrors += 1;
  });
  t.mock.method(console, "warn", () => {
    consoleWarnings += 1;
  });

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = await collectDaemonWindowsInactiveEvents([], {
      env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
      fetchImpl: async () => {
        throw new Error("daemon unavailable");
      },
    });
    assert.equal(result.deliveryFailed, true);
  }

  assert.equal(consoleErrors, 0);
  assert.equal(consoleWarnings, 0);
});

test("runner dry-run polls processes without posting to the daemon", async () => {
  const dryRuns = [];
  const runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    nowIso: () => "2026-07-02T00:00:00.000Z",
    collectProcesses: async () => fixture.processes,
    fetchImpl: async () => {
      throw new Error("fetch should not be called during dry-run");
    },
    onDryRun: (result) => dryRuns.push(result),
  });

  const result = await runner.poll();

  assert.equal(result.runningEvents.length, 3);
  assert.equal(result.runningEvents.every((event) => event.status === "idle"), true);
  assert.equal(result.reportResults.length, 0);
  assert.equal(result.activeSession, false);
  assert.equal(result.toolPresent, true);
  assert.equal(result.nextIntervalMs, 15_000);
  assert.equal(dryRuns.length, 1);
});

test("Windows process fallback posts only transitions or daemon current-state recovery", async () => {
  const baseMs = Date.parse("2026-07-02T00:00:00.000Z");
  let nowMs = baseMs;
  let postCount = 0;
  let daemonHasCurrentTask = false;
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    nowIso: () => new Date(nowMs).toISOString(),
    nowMs: () => nowMs,
    collectProcesses: async () => [fixture.processes[0]],
    reconcileDaemonTasks: async () => ({
      events: [],
      deliveryFailed: false,
      activeTaskKeys: new Set(daemonHasCurrentTask
        ? [`windows:codex-desktop:${CODEX_PROJECT_ID}:${CODEX_TASK_ID}`]
        : []),
    }),
    fetchImpl: async () => {
      postCount += 1;
      daemonHasCurrentTask = true;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const first = await runner.poll();
  nowMs += 5_000;
  const duplicate = await runner.poll();
  nowMs = baseMs + 300_000;
  const unchanged = await runner.poll();
  daemonHasCurrentTask = false;
  nowMs += 5_000;
  const recovered = await runner.poll();

  assert.equal(first.reportResults.length, 1);
  assert.equal(duplicate.reportResults.length, 0);
  assert.equal(unchanged.reportResults.length, 0);
  assert.equal(recovered.reportResults.length, 1);
  assert.equal(postCount, 2);
});

test("Windows watcher restart adopts daemon current state without POST and still retires it on exit", async () => {
  const taskKey = `windows:codex-desktop:${CODEX_PROJECT_ID}:${CODEX_TASK_ID}`;
  const processSnapshots = [[fixture.processes[0]], []];
  const posts = [];
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => processSnapshots.shift() ?? [],
    reconcileDaemonTasks: async (currentEvents) => ({
      events: currentEvents.length > 0
        ? []
        : [{
          project_id: CODEX_PROJECT_ID,
          project_name: "immersive_creator",
          agent: "codex-desktop",
          task_id: CODEX_TASK_ID,
          status: "inactive",
          expected_generation: TASK_GENERATION,
          message: "Codex Windows 会话已结束",
          cwd: "C:\\Users\\Fixture\\work\\immersive_creator",
          source: "windows_platform_watcher",
          platform: "windows",
          timestamp: "2026-07-02T00:00:15.000Z",
        }],
      deliveryFailed: false,
      activeTaskKeys: new Set([taskKey]),
    }),
    fetchImpl: async (_url, init) => {
      posts.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const adopted = await runner.poll();
  assert.equal(adopted.reportResults.length, 0);
  assert.equal(runner.previousRunningEvents.length, 1);

  const retired = await runner.poll();
  assert.equal(retired.reportResults.length, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].status, "inactive");
  assert.equal(posts[0].task_id, CODEX_TASK_ID);
});

test("Windows runner reuses a stable process snapshot and refreshes it on identity change or health window", async () => {
  const baseMs = Date.parse("2026-07-02T00:00:00.000Z");
  let nowMs = baseMs;
  let identity = { signature: "codex:4100", overflow: false };
  let fullSnapshots = 0;
  const runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    nowMs: () => nowMs,
    fullProcessRefreshMs: 300_000,
    collectProcessIdentity: async () => identity,
    collectProcesses: async () => {
      fullSnapshots += 1;
      return [fixture.processes[0]];
    },
    onDryRun: () => {},
  });

  await runner.poll();
  nowMs += 15_000;
  await runner.poll();
  assert.equal(fullSnapshots, 1);

  identity = { signature: "codex:4101", overflow: false };
  nowMs += 15_000;
  await runner.poll();
  assert.equal(fullSnapshots, 2);

  nowMs += 300_000;
  await runner.poll();
  assert.equal(fullSnapshots, 3);

  identity = { signature: "overflow", overflow: true };
  nowMs += 15_000;
  await runner.poll();
  assert.equal(fullSnapshots, 4);

  nowMs += 15_000;
  await runner.poll();
  assert.equal(fullSnapshots, 4);
});

test("Windows cannot infer an exit from a stale negative cache when tasklist fails", async () => {
  let fails = false;
  const posts = [];
  const runner = new WindowsWatcherRunner({
    env: {CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN}, nowMs: () => 100,
    collectProcessIdentity: async () => {
      return parseWindowsTasklistCsv(fails ? "" : '"explorer.exe","101"');
    },
    collectProcesses: async () => [],
    fetchImpl: async (_url, { method, body }) => {
      if (method === "POST") posts.push(JSON.parse(body));
      const task = {project_id: "p", agent: "grok-build", platform: "windows", task_id: "grok-build-hook-new",
        current_status: "waiting_input", source: "grok_build_hook_attention", generation: TASK_GENERATION};
      return {ok: true, json: async () => ({ok: true, data: [{project_id: "p", tasks: fails ? [task] : []}]})};
    },
  });
  await runner.poll();
  fails = true;
  const attempt = await runner.poll();
  assert.deepEqual(posts, []);
  assert.equal(attempt.deliveryFailed, true);
  assert.equal(attempt.collectionComplete, false);
});

test("Windows does not retire tasks or acknowledgements newer than its observation", async () => {
  const task = {project_id: "p", task_id: "grok-build-hook-new", agent: "grok-build", platform: "windows",
    source: "grok_build_hook_stop", current_status: "completed", generation: TASK_GENERATION};
  const nowIso = "2026-11-18T00:00:00Z";
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: {CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN}, nowIso,
    fetchImpl: async () => ({ok: true, json: async () => ({
      ok: true, data: [{ project_id: "p", tasks: [{...task, updated_at: nowIso}] }],
      acknowledged_completions: [
        { ...task, task_id: "grok-build-hook-reply", source: "ui_user_ack", updated_at: nowIso },
        { ...task, task_id: "grok-build-hook-unknown", source: "ui_user_ack" },
        { ...task, task_id: "grok-build-hook-late", source: "ui_user_ack",
          updated_at: "2026-11-17T23:59:59Z", completion_observed_at_ms: Date.parse(nowIso) + 1 },
      ],
    })}),
  });
  assert.equal(result.deliveryFailed, false);
  assert.deepEqual(result.events, []);
});

test("Windows preserves an independently reported workspace while retiring an older hook", async () => {
  const task = {project_id: "p", agent: "grok-build", platform: "windows", current_status: "idle", generation: TASK_GENERATION};
  const result = await collectDaemonWindowsInactiveEvents([], {
    env: {CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN},
    fetchImpl: async () => ({ok: true, json: async () => ({
      ok: true, data: [{project_id: "p", tasks: [
        {...task, task_id: "grok-build-workspace-" + "a".repeat(32), source: "grok_build_workspace_watcher"},
        {...task, task_id: "grok-build-hook-old", source: "grok_build_hook_activity"},
      ]}],
    })}),
  });
  assert.equal(result.deliveryFailed, false);
  assert.deepEqual(result.events.map(event => event.task_id), ["grok-build-hook-old"]);
  assert.equal(result.events[0].expected_generation, TASK_GENERATION);
});

test("Windows runner does not turn a native identity fault into frequent PowerShell snapshots", async () => {
  const baseMs = Date.parse("2026-07-02T00:00:00.000Z");
  let nowMs = baseMs;
  let identityFails = false;
  let fullSnapshots = 0;
  const runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    nowMs: () => nowMs,
    fullProcessRefreshMs: 300_000,
    collectProcessIdentity: async () => {
      if (identityFails) throw new Error("tasklist temporarily unavailable");
      return { signature: "codex:4100", overflow: false };
    },
    collectProcesses: async () => {
      fullSnapshots += 1;
      return [fixture.processes[0]];
    },
    onDryRun: () => {},
  });

  await runner.poll();
  identityFails = true;
  nowMs += 15_000;
  await runner.poll();
  assert.equal(fullSnapshots, 1);

  nowMs = baseMs + 300_000;
  await runner.poll();
  assert.equal(fullSnapshots, 2);
});

test("Windows runner quarantines an overflowed full snapshot without inactive or local commit", async () => {
  const previous = buildWindowsWatcherPollResult({
    processes: [fixture.processes[0]],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  }).runningEvents[0];
  let reconciliations = 0;
  let posts = 0;
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => ({
      processes: [fixture.processes[3]],
      overflow: true,
    }),
    reconcileDaemonTasks: async () => {
      reconciliations += 1;
      return { events: [], deliveryFailed: false, activeTaskKeys: new Set() };
    },
    fetchImpl: async () => {
      posts += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  runner.previousRunningEvents = [previous];
  runner.rememberReportedEvent(previous);

  const result = await runner.poll();

  assert.equal(result.collectionComplete, false);
  assert.equal(result.snapshot.processOverflow, true);
  assert.equal(result.inactiveEvents.length, 0);
  assert.equal(result.reportResults.length, 0);
  assert.equal(result.deliveryFailed, true);
  assert.equal(reconciliations, 0);
  assert.equal(posts, 0);
  assert.deepEqual(runner.previousRunningEvents, [previous]);
  assert.equal(runner.reportedEventStates.size, 1);
});

test("Windows transport binds PID and creation identity without generic raw metadata", async () => {
  const processRow = fixture.processes[0];
  const build = (overrides = {}) => buildWindowsWatcherEvents({
    processes: [{ ...processRow, ...overrides }],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  });
  const original = build();
  const reusedPid = build({ creationIdentity: "2026-07-02T00:05:00.0000000Z" });
  const changedPid = build({ pid: Number(processRow.pid) + 1 });
  assert.equal(original.length, 1);
  assert.equal(reusedPid.length, 1);
  assert.equal(changedPid.length, 1);
  assert.equal(original[0].task_id, CODEX_TASK_ID);
  assert.notEqual(reusedPid[0].task_id, original[0].task_id);
  assert.notEqual(changedPid[0].task_id, original[0].task_id);
  for (const creationIdentity of [undefined, "", "invalid-creation-identity"]) {
    assert.deepEqual(build({ creationIdentity }), []);
  }
  const bodies = [];
  const results = await reportWindowsWatcherEvents([...original, ...reusedPid, ...changedPid], {
    env: { CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body).sort(), [
        "agent", "cwd", "message", "platform", "project_id", "project_name",
        "source", "status", "task_id", "timestamp",
      ]);
      bodies.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  assert.equal(bodies.length, 3);
  assert.equal(results.every((result) => result.ok), true);
  assert.deepEqual(bodies.map((body) => body.task_id), [
    original[0].task_id, reusedPid[0].task_id, changedPid[0].task_id,
  ]);
});

test("Windows health refresh retires a reused PID and adopts its new creation identity", async () => {
  const baseMs = Date.parse("2026-07-02T00:00:00.000Z");
  let nowMs = baseMs;
  let fullSnapshots = 0;
  const replacement = {
    ...fixture.processes[0],
    creationIdentity: "2026-07-02T00:05:00.0000000Z",
  };
  const daemonActiveTaskKeys = new Set();
  const posted = [];
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    nowMs: () => nowMs,
    nowIso: () => new Date(nowMs).toISOString(),
    fullProcessRefreshMs: 300_000,
    collectProcessIdentity: async () => ({
      signature: "codex.exe:4100",
      overflow: false,
    }),
    collectProcesses: async () => {
      fullSnapshots += 1;
      return [fullSnapshots === 1 ? fixture.processes[0] : replacement];
    },
    reconcileDaemonTasks: async current => ({
      events: current[0]?.task_id === REUSED_CODEX_TASK_ID
        ? [{ ...current[0], status: "inactive", task_id: CODEX_TASK_ID, expected_generation: TASK_GENERATION }]
        : [],
      deliveryFailed: false,
      activeTaskKeys: new Set(daemonActiveTaskKeys),
    }),
    fetchImpl: async (_url, init) => {
      const event = JSON.parse(init.body);
      posted.push(event);
      const key = `windows:${event.agent}:${event.project_id}:${event.task_id}`;
      if (event.status === "inactive") daemonActiveTaskKeys.delete(key);
      else daemonActiveTaskKeys.add(key);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  await runner.poll();
  assert.equal(fullSnapshots, 1);
  assert.deepEqual(posted.map((event) => event.task_id), [CODEX_TASK_ID]);
  posted.length = 0;

  nowMs += 15_000;
  await runner.poll();
  assert.equal(fullSnapshots, 1);
  assert.equal(posted.length, 0);

  nowMs = baseMs + 300_000;
  const refreshed = await runner.poll();
  assert.equal(fullSnapshots, 2);
  assert.deepEqual(
    posted.map((event) => [event.task_id, event.status]),
    [
      [REUSED_CODEX_TASK_ID, "idle"],
      [CODEX_TASK_ID, "inactive"],
    ],
  );
  assert.deepEqual(
    refreshed.events.map((event) => [event.task_id, event.status]),
    [
      [REUSED_CODEX_TASK_ID, "idle"],
      [CODEX_TASK_ID, "inactive"],
    ],
  );
  assert.deepEqual(
    runner.previousRunningEvents.map((event) => event.task_id),
    [REUSED_CODEX_TASK_ID],
  );
  assert.equal(
    runner.reportedEventStates.has(
      `windows:codex-desktop:${CODEX_PROJECT_ID}:${CODEX_TASK_ID}`,
    ),
    false,
  );
  assert.equal(
    runner.reportedEventStates.has(
      `windows:codex-desktop:${CODEX_PROJECT_ID}:${REUSED_CODEX_TASK_ID}`,
    ),
    true,
  );
});

test("Windows PID lifecycle replacement does not commit after a partial daemon rejection", async () => {
  const previous = buildWindowsWatcherPollResult({
    processes: [fixture.processes[0]],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  }).runningEvents[0];
  const replacement = {
    ...fixture.processes[0],
    creationIdentity: "2026-07-02T00:05:00.0000000Z",
  };
  const previousKey =
    `windows:codex-desktop:${CODEX_PROJECT_ID}:${CODEX_TASK_ID}`;
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => [replacement],
    reconcileDaemonTasks: async () => ({
      events: [{ ...previous, status: "inactive", expected_generation: TASK_GENERATION }],
      deliveryFailed: false,
      activeTaskKeys: new Set([previousKey]),
    }),
    fetchImpl: async (_url, init) => {
      const event = JSON.parse(init.body);
      const accepted = event.status !== "inactive";
      return {
        ok: accepted,
        status: accepted ? 200 : 503,
        json: async () => ({ ok: accepted }),
      };
    },
    logger: { error() {}, warn() {} },
  });
  runner.previousRunningEvents = [previous];
  runner.rememberReportedEvent(previous);

  const result = await runner.poll();

  assert.equal(result.deliveryFailed, true);
  assert.deepEqual(
    result.reportResults.map(({ event, ok }) => [event.task_id, event.status, ok]),
    [
      [REUSED_CODEX_TASK_ID, "idle", true],
      [CODEX_TASK_ID, "inactive", false],
    ],
  );
  assert.deepEqual(runner.previousRunningEvents, [previous]);
  assert.equal(runner.reportedEventStates.has(previousKey), true);
  assert.equal(
    runner.reportedEventStates.has(
      `windows:codex-desktop:${CODEX_PROJECT_ID}:${REUSED_CODEX_TASK_ID}`,
    ),
    false,
  );
});

test("Windows process fallback bounds its in-memory report cache", () => {
  const runner = new WindowsWatcherRunner({ env: fixture.env });
  for (let index = 0; index < 300; index += 1) {
    runner.rememberReportedEvent({
      project_id: `project-${index}`,
      project_name: `Project ${index}`,
      agent: "grok-build",
      task_id: `task-${index}`,
      status: "idle",
      message: "present",
      cwd: `C:\\work\\project-${index}`,
      source: "windows_process_watcher",
      platform: "windows",
    });
  }

  assert.equal(runner.reportedEventStates.size, 256);
  assert.equal(runner.reportedEventStates.has("windows:grok-build:project-0:task-0"), false);
  assert.equal(runner.reportedEventStates.has("windows:grok-build:project-299:task-299"), true);
});

test("Windows never posts a local exit without a confirmed generation and only forgets absent tasks", async () => {
  const previous = buildWindowsWatcherPollResult({
    processes: [fixture.processes[0]],
    env: fixture.env,
    nowIso: "2026-07-02T00:00:00.000Z",
  }).runningEvents[0];
  const key = `windows:codex-desktop:${CODEX_PROJECT_ID}:${CODEX_TASK_ID}`;
  const activeTaskKeys = new Set([key]);
  let posts = 0;
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => [],
    reconcileDaemonTasks: async () => ({
      events: [],
      deliveryFailed: false,
      activeTaskKeys,
    }),
    fetchImpl: async () => {
      posts += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  runner.previousRunningEvents = [previous];
  runner.rememberReportedEvent(previous);
  assert.equal(runner.reportedEventStates.size, 1);

  await runner.poll();
  assert.equal(posts, 0);
  assert.equal(runner.reportedEventStates.has(key), true);

  activeTaskKeys.clear();
  runner.previousRunningEvents = [previous];
  const result = await runner.poll();

  assert.equal(result.inactiveEvents.length, 1);
  assert.equal(result.reportResults.length, 0);
  assert.equal(posts, 0);
  assert.equal(runner.reportedEventStates.size, 0);
});

test("Windows runner reserves active polling for structured evidence and treats process paths as present-idle", async () => {
  assert.equal(windowsPollIntervalMs({ activeSession: true, toolPresent: true }), 5_000);
  assert.equal(windowsPollIntervalMs({ activeSession: false, toolPresent: true }), 15_000);
  assert.equal(windowsPollIntervalMs({ activeSession: false, toolPresent: false }), 60_000);
  assert.equal(
    windowsPollIntervalMs({ activeSession: false, toolPresent: false, intervalOverrideMs: 2_500 }),
    60_000,
  );
  assert.equal(
    windowsPollIntervalMs({ activeSession: true, toolPresent: true, intervalOverrideMs: 2_500 }),
    5_000,
  );
  assert.equal(
    windowsPollIntervalMs({ activeSession: false, toolPresent: true, intervalOverrideMs: 2_500 }),
    15_000,
  );

  const processSnapshots = [
    fixture.processes,
    [fixture.processes[1]],
    [fixture.processes[4]],
  ];
  const delays = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let runner;
  runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      const processes = processSnapshots.shift();
      inFlight -= 1;
      if (!processes) throw new Error("unexpected extra Windows poll");
      return processes;
    },
    onDryRun: () => {},
    sleepImpl: async (delay) => {
      delays.push(delay);
      if (delays.length === 3) runner.stop();
    },
  });

  await runner.start();

  assert.deepEqual(delays, [15_000, 15_000, 60_000]);
  assert.equal(maxInFlight, 1);
});

test("Windows runner silently backs off failed delivery and resets after recovery", async (t) => {
  let consoleErrors = 0;
  let consoleWarnings = 0;
  t.mock.method(console, "error", () => {
    consoleErrors += 1;
  });
  t.mock.method(console, "warn", () => {
    consoleWarnings += 1;
  });
  assert.deepEqual(
    [1, 2, 3, 4, 99].map((failureCount) => windowsFailureBackoffMs(failureCount)),
    [15_000, 30_000, 60_000, 120_000, 120_000],
  );

  const responses = [
    { ok: false, status: 503 },
    { ok: false, status: 503 },
    { ok: true, status: 200 },
  ];
  const delays = [];
  const previousCounts = [];
  let runner;
  runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => [fixture.processes[0]],
    reconcileDaemonTasks: async () => ({ events: [], deliveryFailed: false }),
    fetchImpl: async () => {
      const response = responses.shift();
      if (!response) throw new Error("unexpected extra Windows delivery");
      return {
        ...response,
        json: async () => ({ ok: response.ok }),
      };
    },
    sleepImpl: async (delay) => {
      delays.push(delay);
      previousCounts.push(runner.previousRunningEvents.length);
      if (delays.length === 3) runner.stop();
    },
  });

  await runner.start();

  assert.deepEqual(delays, [15_000, 30_000, 15_000]);
  assert.deepEqual(previousCounts, [0, 0, 1]);
  assert.equal(consoleErrors, 0);
  assert.equal(consoleWarnings, 0);
});

test("recovers inactive after an accepted POST loses its acknowledgement", async () => {
  const processSnapshots = [[fixture.processes[0]], []];
  const daemonTasks = [];
  let loseFirstAcknowledgement = true;
  const fetchImpl = async (url, init = {}) => {
    if (new URL(url).pathname === "/projects") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: daemonTasks.length > 0 ? [{
            project_id: CODEX_PROJECT_ID,
            project_name: "immersive_creator",
            tasks: daemonTasks.map((task) => ({ ...task })),
          }] : [],
        }),
      };
    }

    const event = JSON.parse(init.body);
    const existingIndex = daemonTasks.findIndex((task) => task.task_id === event.task_id);
    const task = {
      ...event,
      generation: TASK_GENERATION,
      current_status: event.status,
    };
    if (existingIndex >= 0) daemonTasks[existingIndex] = task;
    else daemonTasks.push(task);
    if (loseFirstAcknowledgement) {
      loseFirstAcknowledgement = false;
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => processSnapshots.shift() ?? [],
    fetchImpl,
    logger: { error: () => {}, warn: () => {} },
  });

  const ambiguous = await runner.poll();
  assert.equal(ambiguous.deliveryFailed, true);
  assert.equal(runner.previousRunningEvents.length, 0);
  assert.equal(daemonTasks[0].current_status, "idle");

  const recovered = await runner.poll();
  assert.equal(recovered.deliveryFailed, false);
  assert.deepEqual(recovered.inactiveEvents.map((event) => event.task_id), [
    CODEX_TASK_ID,
  ]);
  assert.equal(daemonTasks[0].current_status, "inactive");
});

test("does not advance local state after a partially delivered event batch", async () => {
  const processSnapshots = [[fixture.processes[0], fixture.processes[3]], []];
  const daemonTasks = [];
  let initialPostCount = 0;
  let failSecondInitialPost = true;
  const fetchImpl = async (url, init = {}) => {
    if (new URL(url).pathname === "/projects") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: daemonTasks.length > 0 ? [{
            project_id: CODEX_PROJECT_ID,
            project_name: "immersive_creator",
            tasks: daemonTasks.map((task) => ({ ...task })),
          }] : [],
        }),
      };
    }

    initialPostCount += 1;
    if (failSecondInitialPost && initialPostCount === 2) {
      failSecondInitialPost = false;
      throw new Error("connection reset after the first event");
    }
    const event = JSON.parse(init.body);
    const existingIndex = daemonTasks.findIndex((task) => task.task_id === event.task_id);
    const task = {
      ...event,
      generation: TASK_GENERATION,
      current_status: event.status,
    };
    if (existingIndex >= 0) daemonTasks[existingIndex] = task;
    else daemonTasks.push(task);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const runner = new WindowsWatcherRunner({
    env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
    collectProcesses: async () => processSnapshots.shift() ?? [],
    fetchImpl,
    logger: { error: () => {}, warn: () => {} },
  });

  await assert.rejects(runner.poll(), /connection reset/);
  assert.equal(runner.previousRunningEvents.length, 0);
  assert.equal(runner.reportedEventStates.size, 0);
  assert.deepEqual(daemonTasks.map((task) => task.task_id), [CODEX_TASK_ID]);

  const recovered = await runner.poll();
  assert.equal(recovered.deliveryFailed, false);
  assert.deepEqual(recovered.inactiveEvents.map((event) => event.task_id), [
    CODEX_TASK_ID,
  ]);
  assert.equal(daemonTasks[0].current_status, "inactive");
});

test("Windows runner applies bounded backoff silently to repeated collection errors", async (t) => {
  let consoleErrors = 0;
  let consoleWarnings = 0;
  t.mock.method(console, "error", () => {
    consoleErrors += 1;
  });
  t.mock.method(console, "warn", () => {
    consoleWarnings += 1;
  });
  const delays = [];
  let attempts = 0;
  let runner;
  runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("PowerShell unavailable");
      return [fixture.processes[1]];
    },
    onDryRun: () => {},
    sleepImpl: async (delay) => {
      delays.push(delay);
      if (delays.length === 3) runner.stop();
    },
  });

  await runner.start();

  assert.deepEqual(delays, [15_000, 30_000, 15_000]);
  assert.equal(consoleErrors, 0);
  assert.equal(consoleWarnings, 0);
});

test("Windows one-shot and dry-run reject collection failure or overflow", async () => {
  const failedCollection = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => {
      throw new Error("PowerShell snapshot failed");
    },
    onDryRun: () => {},
  });
  await assert.rejects(
    failedCollection.start({ once: true }),
    /PowerShell snapshot failed/u,
  );

  const overflowedCollection = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => ({
      processes: [fixture.processes[0]],
      overflow: true,
    }),
    onDryRun: () => {},
  });
  await assert.rejects(
    overflowedCollection.start({ once: true }),
    /exceeded its safety bound/u,
  );
});

test("Windows runner diagnostic override cannot bypass production state tiers", async () => {
  const processSnapshots = [fixture.processes, [fixture.processes[1]], [fixture.processes[4]]];
  const delays = [];
  let runner;
  runner = new WindowsWatcherRunner({
    intervalMs: 2_500,
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => processSnapshots.shift() ?? [],
    onDryRun: () => {},
    sleepImpl: async (delay) => {
      delays.push(delay);
      if (delays.length === 3) runner.stop();
    },
  });

  await runner.start();

  assert.deepEqual(delays, [15_000, 15_000, 60_000]);
});

test("Windows runner interval override never disables bounded failure backoff", async () => {
  const delays = [];
  let attempts = 0;
  let runner;
  runner = new WindowsWatcherRunner({
    intervalMs: 2_500,
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("PowerShell unavailable");
      return [];
    },
    logger: { error: () => {} },
    onDryRun: () => {},
    sleepImpl: async (delay) => {
      delays.push(delay);
      if (delays.length === 3) runner.stop();
    },
  });

  await runner.start();

  assert.deepEqual(delays, [15_000, 30_000, 60_000]);
});

test("Windows runner coalesces concurrent polls", async () => {
  let collectCount = 0;
  let releaseCollection;
  const collectionGate = new Promise((resolve) => {
    releaseCollection = resolve;
  });
  const runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => {
      collectCount += 1;
      await collectionGate;
      return [fixture.processes[0]];
    },
    onDryRun: () => {},
  });

  const first = runner.poll();
  const second = runner.poll();
  assert.equal(collectCount, 1);
  releaseCollection();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult, secondResult);
  assert.equal(collectCount, 1);
});

test("Windows runner start is single-flight and stop cancels its pending sleep", async () => {
  let collectCount = 0;
  let sleepStartedResolve;
  const sleepStarted = new Promise((resolve) => {
    sleepStartedResolve = resolve;
  });
  const runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => {
      collectCount += 1;
      return [];
    },
    onDryRun: () => {},
    sleepImpl: (_delay, signal) => new Promise((_resolve, reject) => {
      sleepStartedResolve();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });

  const first = runner.start();
  const second = runner.start();
  assert.equal(first, second);
  await sleepStarted;
  runner.stop();
  await first;

  assert.equal(collectCount, 1);
});

test("Windows runner performs no work for a pre-aborted start and cancels an in-flight collection", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let preAbortedCollectCount = 0;
  const preAbortedRunner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: async () => {
      preAbortedCollectCount += 1;
      return [];
    },
    onDryRun: () => {},
  });
  await preAbortedRunner.start({ signal: preAborted.signal });
  assert.equal(preAbortedCollectCount, 0);

  const controller = new AbortController();
  let collectionStartedResolve;
  const collectionStarted = new Promise((resolve) => {
    collectionStartedResolve = resolve;
  });
  const runner = new WindowsWatcherRunner({
    dryRun: true,
    env: fixture.env,
    collectProcesses: ({ signal }) => new Promise((_resolve, reject) => {
      collectionStartedResolve();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
    onDryRun: () => {},
  });
  const running = runner.start({ signal: controller.signal });
  await collectionStarted;
  controller.abort(new Error("test abort"));
  await running;
});

test("parses Windows watcher CLI arguments", () => {
  assert.deepEqual(parseWindowsWatcherArgs([]), {
    once: false,
    dryRun: false,
    json: false,
    intervalMs: undefined,
  });
  assert.deepEqual(parseWindowsWatcherArgs(["--once", "--dry-run", "--json", "--interval-ms", "2500"]), {
    once: true,
    dryRun: true,
    json: true,
    intervalMs: 2500,
  });

  for (const invalid of ["0", "2499", "2500.5", "not-a-number"]) {
    assert.throws(
      () => parseWindowsWatcherArgs(["--interval-ms", invalid]),
      /integer of at least 2500ms/,
    );
  }
  assert.throws(
    () => new WindowsWatcherRunner({
      dryRun: true,
      env: { ...fixture.env, CODING_LIGHT_WINDOWS_WATCHER_INTERVAL_MS: "1" },
    }),
    /integer of at least 2500ms/,
  );
});

test("fixture path remains relative to the platform package", () => {
  assert.equal(path.basename(path.dirname(fixturePath.pathname)), "fixtures");
});

test("Windows runner treats explicit stale CAS 409 as non-degrading while failing capacity and bare 409s", async () => {
  const generation = "a".repeat(32);
  const deadTask = {
    project_id: "win-stale-project",
    project_name: "Win Stale",
    task_id: "claude-windows-process-4321-202607020000000000000",
    agent: "claude-code",
    platform: "windows",
    source: "windows_platform_watcher",
    current_status: "idle",
    generation,
    updated_at: "2026-07-02T00:00:00.000Z",
  };
  for (const [label, postBody, expectedFailed] of [
    ["stale_generation 409", { ok: false, error: "Stale watcher reconciliation", code: "stale_generation" }, false],
    ["capacity 409", { ok: false, error: "Current task capacity reached", code: "task_capacity_reached" }, true],
    ["bare 409", { ok: false }, true],
  ]) {
    const posts = [];
    const runner = new WindowsWatcherRunner({
      env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: VALID_TOKEN },
      collectProcesses: async () => [],
      fetchImpl: async (_url, options = {}) => {
        if (!options.method || options.method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: [{ project_id: deadTask.project_id, project_name: deadTask.project_name, tasks: [deadTask] }],
              acknowledged_completions: [],
            }),
          };
        }
        posts.push(JSON.parse(options.body));
        return { ok: false, status: 409, json: async () => postBody };
      },
    });
    const outcome = await runner.poll();
    assert.equal(posts.length, 1, `${label}: expected one inactive POST`);
    assert.equal(outcome.deliveryFailed, expectedFailed, label);
  }
});
