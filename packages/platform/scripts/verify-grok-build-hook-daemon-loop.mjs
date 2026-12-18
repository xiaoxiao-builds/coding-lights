#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { viewedReply } from "../../shared/dist/status.js";
import { resolveProjectIdentity } from "../src/shared/project-identity.mjs";
import { installNativeHookFixture } from "../test/native-hook-fixture.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../..");
const daemonServerPath = path.join(repoRoot, "packages/daemon/dist/server.js");
const privateSentinel = "grok-build-e2e-private-prompt-must-not-persist";
const fixtureAccessToken = "c".repeat(48);

async function main() {
  assertNode24();
  assert.equal(fs.existsSync(daemonServerPath), true, "daemon build output is required");

  const port = await reservePort();
  const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-grok-build-hook-loop-")));
  const projectPath = path.join(tempRoot, "projects", "grok_build_e2e_project");
  fs.mkdirSync(projectPath, { recursive: true });
  const projectIdentity = resolveProjectIdentity(projectPath);
  assert.ok(projectIdentity, "fixture project identity is required");
  const daemonUrl = `http://127.0.0.1:${port}`;
  const hook = installNativeHookFixture(tempRoot, [path.dirname(projectPath)], port);
  assert.equal(hook.token, fixtureAccessToken);
  const daemonLogs = [];
  const daemon = startDaemon({ port, logs: daemonLogs, fixtureRoot: tempRoot });

  try {
    await waitForHealth(daemonUrl, daemonLogs);
    const common = { workspace_roots: [projectPath], cursor_version: "e2e" };

    runHook(hook, { ...common, hook_event_name: "beforeSubmitPrompt", conversation_id: "thread-a", prompt: privateSentinel });
    runHook(hook, { ...common, hook_event_name: "beforeSubmitPrompt", conversation_id: "thread-b" });
    await assertTask(daemonUrl, "grok-build-hook-thread-a", "running", "green");
    await assertTask(daemonUrl, "grok-build-hook-thread-b", "running", "green");

    runHook(hook, { ...common, hook_event_name: "preToolUse", conversation_id: "thread-a", tool_name: "AskQuestion" });
    runHook(hook, { ...common, hook_event_name: "afterAgentThought", conversation_id: "thread-a" });
    await assertTask(daemonUrl, "grok-build-hook-thread-a", "waiting_input", "yellow");

    runHook(hook, { ...common, hook_event_name: "stop", conversation_id: "thread-b", status: "completed" });
    await assertTask(daemonUrl, "grok-build-hook-thread-b", "waiting_confirm", "yellow");

    await postEvent(
      daemonUrl,
      await acknowledgement(daemonUrl, projectIdentity, "thread-a"),
      409,
    );
    await assertTask(daemonUrl, "grok-build-hook-thread-a", "waiting_input", "yellow");
    await assertTask(daemonUrl, "grok-build-hook-thread-b", "waiting_confirm", "yellow");

    runHook(hook, { ...common, hook_event_name: "sessionEnd", conversation_id: "thread-a" });
    await assertTaskMissing(daemonUrl, "grok-build-hook-thread-a");
    await assertTask(daemonUrl, "grok-build-hook-thread-b", "waiting_confirm", "yellow");

    await postEvent(
      daemonUrl,
      await acknowledgement(daemonUrl, projectIdentity, "thread-b"),
    );
    await assertTask(daemonUrl, "grok-build-hook-thread-b", "confirmed", "green");
    runHook(hook, { ...common, hook_event_name: "sessionEnd", conversation_id: "thread-b" });
    await assertTask(daemonUrl, "grok-build-hook-thread-b", "confirmed", "green");
    runHook(hook, { ...common, hook_event_name: "beforeSubmitPrompt", conversation_id: "thread-b" });
    await assertTask(daemonUrl, "grok-build-hook-thread-b", "running", "green");
    runHook(hook, { ...common, hook_event_name: "sessionEnd", conversation_id: "thread-b" });
    await assertProjectMissing(daemonUrl, projectIdentity.projectId);

    runHook(hook, { ...common, hook_event_name: "beforeSubmitPrompt", conversation_id: "thread-error" });
    runHook(hook, { ...common, hook_event_name: "stop", conversation_id: "thread-error", status: "error" });
    await assertTask(daemonUrl, "grok-build-hook-thread-error", "failed", "red");
    runHook(hook, { ...common, hook_event_name: "sessionEnd", conversation_id: "thread-error" });
    await assertProjectMissing(daemonUrl, projectIdentity.projectId);

    const claudeInput = {
      hook_event_name: "PermissionRequest", session_id: "claude-hook-approval",
      cwd: projectPath, tool_name: "Bash", tool_input: { command: privateSentinel },
    };
    runHook(hook, claudeInput, "claude");
    await assertTask(daemonUrl, "claude-hook-approval", "waiting_approval", "yellow");
    runHook(hook, { ...claudeInput, hook_event_name: "SessionEnd" }, "claude");
    await assertTaskMissing(daemonUrl, "claude-hook-approval");

    const retiredEvents = await fetch(`${daemonUrl}/events?limit=100`, {
      headers: { Authorization: `Bearer ${fixtureAccessToken}` },
    });
    assert.equal(retiredEvents.status, 410, "retired event history endpoint must stay unavailable");
    console.log("Managed native Grok Build hook daemon loop verified: concurrent reminders, per-thread ack, failure, cleanup, and privacy.");
  } finally {
    daemon.kill("SIGTERM");
    await waitForExit(daemon);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function runHook(hook, payload, host = "grok-build") {
  const result = spawnSync(hook.binary, ["fixture-hook", host, payload.hook_event_name], {
    cwd: repoRoot,
    env: hook.env,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 0, "managed native Hook did not return success");
  assert.equal(result.stderr, "", "Grok Build Hook must not write input or diagnostics to stderr");
  assert.equal(result.stdout.trim(), host === "grok-build" ? "{}" : "", "Hook must keep its quiet output contract");
}

async function acknowledgement(daemonUrl, projectIdentity, conversationId) {
  const taskId = `grok-build-hook-${conversationId}`;
  const task = await findTask(daemonUrl, taskId);
  assert.ok(task, `task ${taskId} is required before acknowledgement`);
  assert.match(
    task.generation ?? "",
    /^[0-9a-f]{32}$/u,
    `task ${taskId} must expose a valid generation`,
  );
  return {
    project_id: projectIdentity.projectId,
    project_name: projectIdentity.projectName,
    agent: "grok-build",
    task_id: taskId,
    ...viewedReply(task.generation, task.completion_id),
    message: "Grok Build reminder acknowledged by E2E",
    cwd: projectIdentity.projectPath,
    platform: "macos",
    timestamp: new Date().toISOString(),
  };
}

function startDaemon({ port, logs, fixtureRoot }) {
  const child = spawn(process.execPath, [daemonServerPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: fixtureRoot,
      TMPDIR: fixtureRoot,
      TMP: fixtureRoot,
      TEMP: fixtureRoot,
      CODING_LIGHT_SUPPORT_DIR: fixtureRoot,
      CODING_LIGHT_PORT: String(port),
      CODING_LIGHT_ACCESS_TOKEN: fixtureAccessToken,
      CODING_LIGHT_ALERT_STALE_MINUTES: "120",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => logs.push(chunk));
  child.stderr.on("data", (chunk) => logs.push(chunk));
  return child;
}

async function postEvent(daemonUrl, event, expectedStatus = 200) {
  const response = await fetch(`${daemonUrl}/event`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${fixtureAccessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(event),
  });
  const payload = await response.json();
  assert.equal(response.status, expectedStatus, `event POST failed: ${JSON.stringify(payload)}`);
  if (expectedStatus === 409) {
    assert.deepEqual(payload, {ok: false, error: "Stale acknowledgement", code: "stale_acknowledgement"});
    return;
  }
  assert.equal(payload.ok, true, "event POST must return ok=true");
}

async function assertTask(daemonUrl, taskId, status, color) {
  const task = await findTask(daemonUrl, taskId);
  assert.ok(
    task,
    `expected task ${taskId}; current fixture snapshot=${JSON.stringify(await fetchProjects(daemonUrl))}`,
  );
  assert.equal(task.current_status, status, `${taskId} status`);
  assert.equal(task.current_color, color, `${taskId} color`);
}

async function assertTaskMissing(daemonUrl, taskId) {
  assert.equal(await findTask(daemonUrl, taskId), null, `task ${taskId} should be hidden`);
}

async function assertProjectMissing(daemonUrl, projectId) {
  const projects = await fetchProjects(daemonUrl);
  assert.equal(projects.some((project) => project.project_id === projectId), false, `project ${projectId} should be hidden`);
}

async function findTask(daemonUrl, taskId) {
  const projects = await fetchProjects(daemonUrl);
  for (const project of projects) {
    const task = project.tasks.find((item) => item.task_id === taskId);
    if (task) return task;
  }
  return null;
}

async function fetchProjects(daemonUrl) {
  const payload = await fetchJson(`${daemonUrl}/projects`);
  assert.equal(payload.ok, true, "/projects must return ok=true");
  assert.equal(Array.isArray(payload.data), true, "/projects data must be an array");
  return payload.data;
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${fixtureAccessToken}` },
  });
  const payload = await response.json();
  assert.equal(response.ok, true, `${url} must return HTTP ok`);
  return payload;
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  assert.ok(address && typeof address !== "string", "temporary daemon port is required");
  return address.port;
}

async function waitForHealth(daemonUrl, logs) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    try {
      const payload = await fetchJson(`${daemonUrl}/health`);
      if (
        payload.ok
        && payload.data?.status === "running"
        && payload.data?.state_store === "memory"
      ) return;
    } catch {
      // The daemon may still be starting.
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for temporary daemon:\n${logs.join("").slice(-4000)}`);
}

function assertNode24() {
  assert.equal(process.versions.node.startsWith("24."), true, `Node 24 required, got ${process.version}`);
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(2000).then(() => child.kill("SIGKILL")),
  ]);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
});
