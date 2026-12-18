import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { directLoopbackFetch } from "../src/macos/grok-build-runner.mjs";
import { verifyDirectLoopbackTransport } from "./loopback-transport-helper.mjs";

const devScriptUrl = new URL("../../../scripts/dev-desktop-macos.sh", import.meta.url);
const runEntryUrl = new URL("../../../run", import.meta.url);
const projectMetaUrl = new URL("../../../config/project_meta.yaml", import.meta.url);
const rootPackageUrl = new URL("../../../package.json", import.meta.url);
const tauriConfigUrl = new URL("../../../apps/desktop/src-tauri/tauri.conf.json", import.meta.url);
const officialTauriConfigUrl = new URL("../../../apps/desktop/src-tauri/tauri.official.conf.json", import.meta.url);

test("formal macOS development entry uses an isolated daemon without managing installed services", () => {
  const script = fs.readFileSync(devScriptUrl, "utf8");
  const runScript = fs.readFileSync(runEntryUrl, "utf8");
  const rootPackage = JSON.parse(fs.readFileSync(rootPackageUrl, "utf8"));
  const tauriConfig = JSON.parse(fs.readFileSync(tauriConfigUrl, "utf8"));
  const officialTauriConfig = JSON.parse(fs.readFileSync(officialTauriConfigUrl, "utf8"));
  const devCsp = tauriConfig.app.security.devCsp;
  const sourceCsp = tauriConfig.app.security.csp;
  const officialCsp = officialTauriConfig.app.security.csp;

  if (fs.existsSync(projectMetaUrl)) {
    const projectMeta = JSON.parse(fs.readFileSync(projectMetaUrl, "utf8"));
    assert.equal(projectMeta.entries.runtime, "run");
    assert.equal(projectMeta.commands.run, "./run dev");
  }
  assert.equal(rootPackage.scripts["dev:desktop"], "bash scripts/dev-desktop-macos.sh");
  assert.match(script, /DEV_PORT="18765"/u);
  assert.match(runScript, /CODING_LIGHT_APP_SUPPORT_DIR="\$DEV_SUPPORT"/u);
  assert.match(runScript, /CODING_LIGHT_ACCESS_TOKEN_FILE="\$DEV_SUPPORT\/daemon-access-token"/u);
  assert.match(runScript, /CODING_LIGHT_RUNTIME_CONFIG_FILE="\$DEV_SUPPORT\/runtime\.json"/u);
  assert.doesNotMatch(script, /packages\/daemon\/dist\/server\.js|CODING_LIGHT_DB_PATH/u);
  assert.equal(/\bfetch\s*\(/u.test(script), false);
  assert.match(script, /tauri dev/u);
  assert.doesNotMatch(script, /DAEMON_PID/u);
  assert.equal(script.includes("launchctl"), false);
  assert.match(devCsp, /http:\/\/127\.0\.0\.1:18765/u);
  assert.match(devCsp, /ws:\/\/127\.0\.0\.1:18765/u);
  assert.equal(devCsp.includes("127.0.0.1:8765"), false);
  assert.match(sourceCsp, /127\.0\.0\.1:18765/u);
  assert.equal(sourceCsp.includes("127.0.0.1:8765"), false);
  assert.match(officialCsp, /127\.0\.0\.1:8765/u);
  assert.equal(officialCsp.includes("127.0.0.1:18765"), false);
  assert.match(officialTauriConfig.build.beforeBuildCommand, /build:official/u);
});

test("macOS development health probe bypasses proxies and refuses redirects", async () => {
  await verifyDirectLoopbackTransport(directLoopbackFetch);
});
