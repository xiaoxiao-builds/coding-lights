#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { projectIdFromPath } from "../src/shared/project-identity.mjs";
import { WindowsWatcherRunner } from "../src/windows/runner.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../..");
const fixturePath = path.join(repoRoot, "packages/platform/fixtures/windows-processes.json");
const daemonServerPath = path.join(repoRoot, "packages/daemon/dist/server.js");
const fixtureAccessToken = "w".repeat(48);

async function main() {
  assertNode24();

  if (!fs.existsSync(daemonServerPath)) {
    throw new Error("Daemon build output is missing. Run `./run pnpm --filter @coding-lights/daemon build` first.");
  }

  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  const projectIds = {
    codex: projectIdFromPath(fixture.processes[0].cwd, {
      platform: "win32",
      nativePlatform: "fixture",
    }),
    claude: projectIdFromPath(fixture.processes[2].workingDirectory, {
      platform: "win32",
      nativePlatform: "fixture",
    }),
    cursor: projectIdFromPath(fixture.processes[3].currentDirectory, {
      platform: "win32",
      nativePlatform: "fixture",
    }),
  };
  const port = await reservePort();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-windows-loop-"));
  const localProjectCwds = createLocalProjectCwds(tempRoot, [
    [projectIds.codex, "immersive_creator"],
    [projectIds.claude, "coding_lights"],
    [projectIds.cursor, "cursor_project"],
  ]);
  const daemonUrl = `http://127.0.0.1:${port}`;
  const daemonLogs = { text: "" };
  const daemon = startDaemon({ port, logs: daemonLogs });

  try {
    await waitForHealth(daemonUrl, daemonLogs);
    let processes = fixture.processes;
    const runner = new WindowsWatcherRunner({
      daemonEventUrl: `${daemonUrl}/event`,
      dryRun: false,
      env: { ...fixture.env, CODING_LIGHT_ACCESS_TOKEN: fixtureAccessToken },
      fetchImpl: localCwdFetch(localProjectCwds, fixtureAccessToken),
      collectProcesses: async () => processes,
      logger: quietLogger(),
    });

    const first = await runner.poll();
    assert.equal(first.runningEvents.length, 3, "fixture should produce three process-presence events");
    assert.equal(first.inactiveEvents.length, 0, "first poll should not produce inactive events");
    assert.equal(first.reportResults.every((row) => row.ok), true, "all presence events should POST to daemon");

    const remaining = [[projectIds.claude, "claude-code"], [projectIds.cursor, "grok-build"]];
    await assertPresence(daemonUrl, [[projectIds.codex, "codex-desktop"], ...remaining]);

    processes = [fixture.processes[2], fixture.processes[3]];
    const second = await runner.poll();
    assert.equal(second.runningEvents.length, 2, "second poll should keep the Claude and Grok Build tools present");
    assert.equal(second.inactiveEvents.length, 1, "second poll should mark the disappeared Codex process inactive");
    assert.equal(second.reportResults.every((row) => row.ok), true, "inactive event should POST to daemon");

    await assertPresence(daemonUrl, remaining);

    processes = [];
    const last = await runner.poll();
    assert.equal(last.inactiveEvents.length, 2);
    assert.ok(last.reportResults.every(row => row.ok));
    await assertPresence(daemonUrl, []);

    console.log("Windows daemon loop verified: runner events POST to daemon and appear in /projects.");
  } finally {
    daemon.kill("SIGTERM");
    await waitForExit(daemon);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function startDaemon({ port, logs }) {
  const child = spawn(process.execPath, [daemonServerPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CODING_LIGHT_PORT: String(port),
      CODING_LIGHT_ACCESS_TOKEN: fixtureAccessToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  child.stderr.on("data", (chunk) => appendDaemonLog(logs, chunk));
  child.stdout.on("data", (chunk) => appendDaemonLog(logs, chunk));
  return child;
}

function appendDaemonLog(logs, chunk) {
  logs.text = `${logs.text}${String(chunk)}`.slice(-4000);
}

function assertNode24() {
  if (process.versions.node.startsWith("24.")) return;
  throw new Error(
    `Windows daemon loop verification requires Node 24.x to match native dependencies. Current Node: ${process.version}.`,
  );
}

function createLocalProjectCwds(tempRoot, projects) {
  const entries = projects.map(([projectId, projectName]) => {
    const projectPath = path.join(tempRoot, "projects", projectName);
    fs.mkdirSync(projectPath, { recursive: true });
    return [projectId, projectPath];
  });
  return new Map(entries);
}

function localCwdFetch(localProjectCwds, accessToken) {
  return async (url, options = {}) => {
    const rewrittenOptions = rewriteEventCwd(options, localProjectCwds);
    return fetch(url, {
      ...rewrittenOptions,
      headers: {
        ...rewrittenOptions.headers,
        Authorization: `Bearer ${accessToken}`,
      },
    });
  };
}

function rewriteEventCwd(options, localProjectCwds) {
  if (!options.body) return options;

  try {
    const event = JSON.parse(String(options.body));
    const cwd = localProjectCwds.get(event.project_id);
    if (!cwd) return options;

    return {
      ...options,
      body: JSON.stringify({ ...event, cwd }),
    };
  } catch {
    return options;
  }
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") {
    throw new Error("Could not reserve a local TCP port");
  }
  return address.port;
}

async function waitForHealth(daemonUrl, daemonLogs) {
  const deadline = Date.now() + 12_000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${daemonUrl}/health`, {
        headers: { Authorization: `Bearer ${fixtureAccessToken}` },
      });
      const payload = await response.json();
      if (
        response.ok
        && payload?.ok
        && payload?.data?.status === "running"
        && payload?.data?.state_store === "memory"
      ) return;
      lastError = new Error(`health returned ${response.status}: ${JSON.stringify(payload)}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out waiting for daemon health: ${lastError?.message || "unknown error"}\n${daemonLogExcerpt(daemonLogs)}`,
  );
}

function daemonLogExcerpt(logs) {
  const text = logs.text.trim();
  return text || "No daemon output captured.";
}

// Process evidence opens a project. It must never imply a running session or a pending reply.
async function assertPresence(daemonUrl, expected) {
  const response = await fetch(`${daemonUrl}/projects`, {
    headers: { Authorization: `Bearer ${fixtureAccessToken}`, Origin: "tauri://localhost" },
  });
  assert.ok(response.ok);
  const {ok, data, global_color} = await response.json();
  assert.equal(ok, true);
  assert.equal(global_color, "green");
  assert.equal(data.length, expected.length);
  for (const [id, agent] of expected) {
    const project = data.find(item => item.project_id === id);
    assert.ok(project, "expected an open project for " + agent);
    assert.equal(project.current_status, "idle");
    assert.equal(project.current_color, "green");
    assert.deepEqual(project.tasks.map(task => [task.agent, task.row_kind, task.current_status, task.current_color]),
      [[agent, "project_presence", "idle", "green"]]);
  }
}

function quietLogger() {
  return {
    error: () => {},
    info: () => {},
    log: () => {},
    warn: () => {},
  };
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(2_000).then(() => {
      child.kill("SIGKILL");
    }),
  ]);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
