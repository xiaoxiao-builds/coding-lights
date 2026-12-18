import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildDaemonApp } from "../packages/daemon/dist/app.js";
import { installNativeHookFixture } from "../packages/platform/test/native-hook-fixture.mjs";
import * as macos from "../packages/platform/src/macos/grok-build-runner.mjs";
import * as windows from "../packages/platform/src/windows/index.mjs";

test("daemon accepts native Grok Build and platform transport bodies without raw metadata", async t => {
  const ACCESS_TOKEN = "A".repeat(43);
  const instance = await buildDaemonApp({ logger: false, accessToken: ACCESS_TOKEN });
  t.after(() => instance.close());
  const fixture = JSON.parse(fs.readFileSync(
    new URL("../packages/platform/fixtures/windows-processes.json", import.meta.url), "utf8",
  ));
  // The process adapter deliberately excludes the OS per-user cache tree.
  const tempRoot = fs.realpathSync(os.tmpdir());
  const fixtureTempRoot = process.platform === "darwin" && tempRoot.startsWith("/private/var/folders/")
    ? "/private/tmp" : tempRoot;
  const projectPath = fs.mkdtempSync(path.join(fixtureTempRoot, "coding-lights-ingress-wire-"));
  t.after(() => fs.rmSync(projectPath, { recursive: true, force: true }));
  const received = [];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(!("raw" in body));
    const response = await instance.inject({
      method: "POST", url: "/event", headers: options.headers, payload: options.body,
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().ok, true);
    received.push(body.source);
    return { ok: true, status: 200, json: async () => response.json() };
  };
  const options = { env: { CODING_LIGHT_ACCESS_TOKEN: ACCESS_TOKEN }, fetchImpl };
  const loopback = await instance.listen({ host: "127.0.0.1", port: 0 });
  const nativeWorkspace = path.join(projectPath, "workspace");
  fs.mkdirSync(nativeWorkspace);
  const hook = installNativeHookFixture(projectPath, [projectPath], Number(new URL(loopback).port), ACCESS_TOKEN);
  await new Promise((resolve, reject) => {
    const child = spawn(hook.binary, ["fixture-hook", "grok-build", "beforeSubmitPrompt"], {
      env: hook.env,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0 || output.trim() !== "{}" || errors !== "") {
        reject(new Error("managed native Grok Build Hook violated its quiet exit contract"));
      } else {
        resolve();
      }
    });
    child.stdin.end(JSON.stringify({
      hook_event_name: "beforeSubmitPrompt", conversation_id: "ingress-wire",
      workspace_roots: [fs.realpathSync.native(nativeWorkspace)], prompt: "native-hook-privacy-sentinel",
    }));
  });
  const projects = await instance.inject({
    method: "GET", url: "/projects", headers: { authorization: "Bearer " + ACCESS_TOKEN },
  });
  assert.equal(projects.statusCode, 200);
  const snapshot = projects.json();
  assert.equal(snapshot.grok_build_hook_transport, "delivered");
  assert.match(projects.body, /grok-build-hook-ingress-wire/);
  assert.doesNotMatch(projects.body, /native-hook-privacy-sentinel/);
  const macEvents = macos.buildMacosGrokBuildEvents({
    processes: [{
      pid: 5100, startIdentity: "Thu Jul 30 09:00:00 2026",
      commandName: "/usr/local/bin/grok-build", cwd: projectPath,
    }],
    env: { HOME: os.homedir() },
  });
  assert.ok(macEvents.length > 0);
  const macResults = await macos.reportMacosGrokBuildEvents(macEvents, options);
  assert.ok(macResults.every(result => result.ok));
  const winEvents = windows.buildWindowsWatcherEvents({
    processes: fixture.processes, env: fixture.env,
  });
  assert.equal(winEvents.length, 3);
  const winResults = await windows.reportWindowsWatcherEvents(winEvents, options);
  assert.ok(winResults.every(result => result.ok));
  assert.deepEqual(received, [
    ...macEvents.map(() => "grok_build_macos_watcher"),
    ...winEvents.map(() => "windows_platform_watcher"),
  ]);
});
