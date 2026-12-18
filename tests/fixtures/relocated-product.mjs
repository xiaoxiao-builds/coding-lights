import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createDefaultMacosMonitorSupervisor } from "../../packages/platform/src/macos/monitor-supervisor.mjs";
import { withStableReadonlySqliteSnapshot } from "../../packages/platform/src/shared/sqlite-snapshot.mjs";
import { buildGrokBuildVsixBytes } from "../../scripts/packaging/grok-build-vsix.mjs";
import { fingerprintArtifactTree } from "../../scripts/packaging/runtime-app-integrity.mjs";

const root = process.cwd();
assert.equal(typeof buildGrokBuildVsixBytes, "function");
assert.equal(typeof fingerprintArtifactTree, "function");
const helper = process.env.CODING_LIGHT_NATIVE_HELPER;
const support = path.join(root, "native-hook-fixture");
const helperDir = path.join(support, "native-hook-bin");
fs.mkdirSync(helperDir, { recursive: true, mode: 0o700 });
const installedHelper = path.join(helperDir, path.basename(helper));
fs.copyFileSync(helper, installedHelper);
fs.chmodSync(installedHelper, 0o500);
const project = path.join(root, "projects");
fs.mkdirSync(project, { mode: 0o700 });
fs.writeFileSync(path.join(support, "native-hook-roots.json"), JSON.stringify({
  schema_version: 1, project_search_roots: [project],
}), { mode: 0o600 });
const token = "relocated-fixture-" + "c".repeat(25);
const tokenPath = path.join(support, "daemon-access-token");
fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
const config = path.join(support, "runtime.json");
fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1 }), { mode: 0o600 });
const privateMarker = "relocated-private-field-canary";

const events = [];
const leases = [];
const invalid = [];
let grokBuildReceipt;
const server = http.createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) {
    invalid.push("authentication");
    response.writeHead(401).end();
  } else if (request.method === "HEAD" && request.url === "/projects") {
    grokBuildReceipt = { value: request.headers["x-coding-lights-grok-build-hook-receipt"], socket: request.socket };
    response.writeHead(204).end();
  } else if (request.method === "GET" && request.url === "/projects") {
    leases.push(request.headers["x-coding-lights-watcher-lease"]);
    response.end('{"ok":true,"data":[]}');
  } else if (request.method === "POST" && request.url === "/event") {
    let text = "";
    for await (const part of request) text += part;
    const event = JSON.parse(text);
    events.push(event);
    if (event.source === "grok_build_hook_stop") {
      const attempt = request.headers["x-coding-lights-grok-build-hook-attempt"];
      if (!/^[0-9a-f]{32}$/u.test(attempt ?? "") || grokBuildReceipt?.value !== `${attempt}:entered`
          || grokBuildReceipt.socket !== request.socket) invalid.push("Grok Build receipt");
    }
    response.writeHead(200, { "Content-Length": "11" }).end('{"ok":true}');
  } else {
    invalid.push("route");
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
fs.writeFileSync(path.join(support, "fixture-port"), `${port}\n`, { mode: 0o600 });
const checked = spawnSync(installedHelper, ["verify-fixture-hook-config"], {
  env: { HOME: root, PATH: process.env.PATH }, encoding: "utf8", timeout: 3000,
});
assert.equal(checked.status, 0, checked.stderr);

function waitForAbort(signal) {
  return signal.aborted ? Promise.resolve() : new Promise((resolve) =>
    signal.addEventListener("abort", resolve, { once: true }));
}

const executions = [];
const supervisor = await createDefaultMacosMonitorSupervisor({
  env: {
    HOME: root, CODING_LIGHT_SUPPORT_DIR: support, CODING_LIGHT_ACCESS_TOKEN_FILE: tokenPath,
    CODING_LIGHT_RUNTIME_CONFIG_FILE: config, CODING_LIGHT_PS_BIN: "/bin/ps",
    CODING_LIGHT_DAEMON_URL: `http://127.0.0.1:${port}/event`,
  },
  claudePublisherSupport: support,
  async loadCodexModule() {
    return {
      createCodexAdaptivePoller: ({ poll }) => ({ start: poll, stop() {} }),
      runCodexPoll: ({ snapshot }) => snapshot,
    };
  },
  async loadGrokBuildModule() {
    return {
      MacosGrokBuildWatcherRunner: class {
        constructor({ collectProcesses }) { this.collect = collectProcesses; }
        async start({ signal }) { await this.collect(); await waitForAbort(signal); }
        stop() {}
      },
      collectMacosProcessRows: ({ snapshot }) => snapshot.rows,
    };
  },
  execFileImpl(command, args, options, callback) {
    executions.push(command);
    assert.equal(command, "/bin/ps");
    assert.equal(args[1], "pid=,ppid=,lstart=,state=,tty=,comm=");
    assert.equal(options.env.TZ, "UTC0");
    callback(null, "220 1 Sun Nov 1 05:30:00 2026 S ?? /synthetic/Claude.app/Contents/MacOS/Claude", "");
  },
});

try {
  supervisor.start();
  const hook = spawn("/bin/sh", ["-c", 'exec "$@"', "packaging-fixture", installedHelper, "fixture-hook", "grok-build", "stop"], {
    env: { HOME: root, PATH: process.env.PATH }, timeout: 3000,
  });
  let stdout = "";
  let stderr = "";
  hook.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  hook.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  hook.stdin.end(JSON.stringify({
    hook_event_name: "stop", status: "completed", conversation_id: "fixture-grok-build-task", workspace_roots: [project], prompt: privateMarker,
  }));
  assert.deepEqual(await once(hook, "close"), [0, null]);
  assert.equal(stdout, "{}\n");
  assert.equal(stderr, "");
  const start = performance.now();
  while (events.length < 2) {
    if (performance.now() - start > 10000) throw new Error("relocated supervisor did not deliver its fixture state");
    await delay(10);
  }
  assert.deepEqual(invalid, []);
  assert.deepEqual(executions, ["/bin/ps"]);
  assert.equal(events.length, 2);
  assert.match(events.find((event) => event.task_id?.startsWith("claude-desktop-process-"))?.task_id ?? "",
    /^claude-desktop-process-220-[0-9a-f]{32}$/u);
  assert.ok(events.some((event) => event.source === "grok_build_hook_stop" && event.task_id === "grok-build-hook-fixture-grok-build-task"));
  assert.ok(!JSON.stringify(events).includes(privateMarker));
  await supervisor.cancelLane("claude");
  assert.equal(supervisor.status().claude, "stopped");
} finally {
  await supervisor.stop();
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
}

const databasePath = path.join(root, "synthetic.sqlite");
const database = new DatabaseSync(databasePath);
database.exec("CREATE TABLE fixture (value INTEGER NOT NULL); INSERT INTO fixture VALUES (47)");
database.close();
const before = fs.statSync(databasePath);
const value = withStableReadonlySqliteSnapshot(databasePath, (snapshot) =>
  snapshot.prepare("SELECT value FROM fixture").get().value);
assert.equal(value, 47);
const after = fs.statSync(databasePath);
assert.equal(before.ino, after.ino);
assert.equal(before.mtimeMs, after.mtimeMs);
console.log("Relocated monitor, native Hook and CoW verified");
