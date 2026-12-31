import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { directLoopbackFetch } from "../scripts/packaging/daemon-loopback.mjs";
import "./fixtures/runtime-app-cases.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function fixture(t) {
  const base = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, "cl-package-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function relativeCopy(root, relative, from = path.join(ROOT, relative), mode) {
  const destination = path.join(root, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  fs.copyFileSync(from, destination, fs.constants.COPYFILE_FICLONE);
  if (mode !== undefined) fs.chmodSync(destination, mode);
  return destination;
}

test("Packaging refuses disabled commands before reading a manifest, interpreter, App or prior release", (t) => {
  const directory = fixture(t);
  const runner = relativeCopy(directory, "run", undefined, 0o700);
  const unsafe = path.join(directory, "poison-run");
  const sentinel = path.join(directory, "ran");
  fs.writeFileSync(unsafe, `#!/bin/sh\nprintf dirty > "${sentinel}"\nexit 98\n`, { mode: 0o700 });
  const app = path.join(directory, "old-candidate");
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "proof"), "previous-candidate");
  for (const interpreter of [".toolchain/python/bin/python3.13", ".toolchain/release-python/python/bin/python3.13"]) {
    relativeCopy(directory, interpreter, unsafe, 0o700);
  }
  const environment = {
    HOME: directory, PATH: directory, BASH_ENV: unsafe,
    CODING_LIGHT_PYTHON_BIN: unsafe, CODING_LIGHT_INSTALLER_SELF_TEST_HOME: directory,
    CODING_LIGHT_RUNTIME_TRANSACTION_ACTIVE: "1",
    CODING_LIGHT_RELEASE_CANDIDATES_DIR: app,
  };
  const monitoring = relativeCopy(directory, "scripts/verify-monitoring-contract.sh", undefined, 0o700);
  const calls = [
    [runner, "install"], [runner, "uninstall"], [runner, "isolated"], [runner, "release-candidate"], [runner, "release"],
    [runner, "install-local", "--unknown"], [runner, "install-local", "--codex-hooks"],
    [runner, "install-local", "--project-search-roots"], [runner, "install-local", "--project-search-roots", "/tmp"],
    [runner, "install-local", "--project-search-roots=/tmp"], [runner, "install-local", "--yes", "--yes"],
    [runner, "python", "-c", "raise SystemExit(0)"],
    [runner, "smoke", "--live", "--live"], [runner, "smoke", "--fixture", "--live"],
    [runner, "smoke", "--integration-only", "--live"], [runner, "smoke", "--live", "--integration-only"],
    [runner, "smoke", "--fixture"], [runner, "smoke", "--", "--live"],
    [monitoring, "--live"], [monitoring, "--all"],
  ];
  for (const [executable, ...args] of calls) {
    const result = spawnSync(executable, args, { cwd: directory, env: environment, encoding: "utf8", timeout: 3000 });
    assert.equal(result.status, 64, `${path.basename(executable)} ${args}: ${result.stderr}`);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage: \.\/run|isolated fixtures|Expected (?:smoke|install-local)/u);
    assert.equal(fs.existsSync(sentinel), false, path.basename(executable));
    assert.equal(fs.readFileSync(path.join(app, "proof"), "utf8"), "previous-candidate");
    assert.equal(fs.existsSync(path.join(directory, "config")), false);
    assert.equal(fs.existsSync(path.join(directory, "Library")), false);
  }
});

test("formal macOS development entry uses an isolated pure-Rust engine and strict IPC-only CSP", () => {
  const script = fs.readFileSync(path.join(ROOT, "scripts/dev-desktop-macos.sh"), "utf8");
  const runScript = fs.readFileSync(path.join(ROOT, "run"), "utf8");
  const rootPackage = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const projectMetaPath = path.join(ROOT, "config/project_meta.yaml");
  const tauriConfig = JSON.parse(fs.readFileSync(path.join(ROOT, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
  const officialTauriConfig = JSON.parse(fs.readFileSync(path.join(ROOT, "apps/desktop/src-tauri/tauri.official.conf.json"), "utf8"));
  const devCsp = tauriConfig.app.security.devCsp;
  const sourceCsp = tauriConfig.app.security.csp;
  const officialCsp = officialTauriConfig.app.security.csp;

  if (fs.existsSync(projectMetaPath)) {
    const projectMeta = JSON.parse(fs.readFileSync(projectMetaPath, "utf8"));
    assert.equal(projectMeta.entries.runtime, "run");
    assert.equal(projectMeta.commands.run, "./run dev");
  }
  assert.equal(rootPackage.scripts["dev:desktop"], "bash scripts/dev-desktop-macos.sh");
  assert.equal(Object.hasOwn(rootPackage.scripts, "dev:daemon"), false);
  assert.match(script, /DEV_PORT="18765"/u);
  assert.match(runScript, /CODING_LIGHT_APP_SUPPORT_DIR="\$DEV_SUPPORT"/u);
  assert.match(runScript, /mkdir -m 700 "\$DEV_SUPPORT\/dev-home"/u);
  assert.match(runScript, /CODING_LIGHT_ACCESS_TOKEN_FILE="\$DEV_SUPPORT\/daemon-access-token"/u);
  assert.match(runScript, /CODING_LIGHT_RUNTIME_CONFIG_FILE="\$DEV_SUPPORT\/runtime\.json"/u);
  assert.doesNotMatch(script, /packages\/daemon|packages\/platform|CODING_LIGHT_DB_PATH/u);
  assert.equal(/\bfetch\s*\(/u.test(script), false);
  assert.match(script, /tauri dev/u);
  assert.equal(script.includes("launchctl"), false);
  assert.match(devCsp, /ipc:\s+http:\/\/ipc\.localhost/u);
  assert.doesNotMatch(devCsp, /(?:127\.0\.0\.1|localhost):(?:8765|18765)/u);
  assert.match(sourceCsp, /ipc:\s+http:\/\/ipc\.localhost/u);
  assert.doesNotMatch(sourceCsp, /(?:127\.0\.0\.1|localhost):(?:8765|18765)/u);
  assert.match(officialCsp, /ipc:\s+http:\/\/ipc\.localhost/u);
  assert.doesNotMatch(officialCsp, /(?:127\.0\.0\.1|localhost):(?:8765|18765)/u);
  assert.match(officialTauriConfig.build.beforeBuildCommand, /build:official/u);
});

test("directLoopbackFetch enforces strict loopback host, ignores proxies, and does not follow redirects", async (t) => {
  await assert.rejects(directLoopbackFetch("http://example.com:8765/health"), /Expected a local daemon URL/u);
  await assert.rejects(directLoopbackFetch("https://127.0.0.1:8765/health"), /Expected a local daemon URL/u);

  const server = http.createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "http://127.0.0.1/other" }).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const priorProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  try {
    const okRes = await directLoopbackFetch(`http://127.0.0.1:${port}/health`);
    assert.equal(okRes.ok, true);
    assert.deepEqual(await okRes.json(), { ok: true });

    const redirRes = await directLoopbackFetch(`http://127.0.0.1:${port}/redirect`);
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.ok, false);
  } finally {
    if (priorProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = priorProxy;
  }
});
