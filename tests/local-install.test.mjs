import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkLive,
  daemonRequest,
  installLocalFlow,
  layout,
  parseInstallLocalArgs,
  preflightLocalInstall,
  readConnectionsState,
  readCustomConnectorIds,
  replaceInstalledApp,
} from "../scripts/packaging/local-install.mjs";
import {
  CONNECT_PATH,
  DATABASE_READER_PATH,
  HELPER_BINDING_PATH,
  HELPER_PATH,
  RUNTIME_SUBTREE,
} from "../scripts/packaging/runtime-app-integrity.mjs";
import { assembleResources, sealApp, sha256, verifyCandidate } from "../scripts/packaging/sealed-app.mjs";

const helper = process.env.CODING_LIGHT_NATIVE_HELPER;
const helperSha256 = process.env.CODING_LIGHT_NATIVE_HELPER_SHA256;
const databaseReader = process.env.CODING_LIGHT_DATABASE_READER_BIN;
const databaseReaderSha256 = process.env.CODING_LIGHT_DATABASE_READER_SHA256;
const connect = process.env.CODING_LIGHT_CONNECT_BIN;
const connectSha256 = process.env.CODING_LIGHT_CONNECT_SHA256;
const mkdir = file => fs.mkdirSync(file, { recursive: true, mode: 0o700 });
const write = (file, bytes, mode = 0o600) => fs.writeFileSync(file, bytes, { mode });

function cleanup(root) {
  function writable(dir) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
    if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(dir, 0o700);
    for (const child of fs.readdirSync(dir)) writable(path.join(dir, child));
  }
  writable(root);
  fs.rmSync(root, { recursive: true, force: true });
}

function home(t) {
  const root = fs.mkdtempSync("/private/tmp/cl-local-");
  t.after(() => cleanup(root));
  return layout(root);
}

async function buildOfficialCandidate(
  parent,
  executable,
  { mutateHelper = false, publicBundle = true, buildVersion = "1" } = {},
) {
  const app = path.join(parent, "Coding Lights.app");
  const contents = path.join(app, "Contents");
  mkdir(path.join(contents, "MacOS"));
  fs.copyFileSync(executable, path.join(contents, "MacOS/CodingLights"));
  fs.chmodSync(path.join(contents, "MacOS/CodingLights"), 0o700);
  const plist = {
    CFBundleIdentifier: "com.coding-lights.desktop",
    CFBundleShortVersionString: "0.1.0",
    CFBundleVersion: buildVersion,
    CFBundleExecutable: "CodingLights",
    CFBundlePackageType: "APPL",
    NSAppleEventsUsageDescription: "用于跳转到你主动点击的 Terminal 或 iTerm 对话标签页。",
  };
  write(
    path.join(contents, "Info.plist"),
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(plist) }),
  );
  const notice = "licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt";
  const font = path.join(contents, "Resources", notice);
  mkdir(path.dirname(font));
  fs.copyFileSync(fileURLToPath(new URL("../apps/desktop/src-tauri/resources/" + notice, import.meta.url)), font);
  const facts = await assembleResources(app, {
    helper,
    helperSha256,
    databaseReader,
    databaseReaderSha256,
    connect,
    connectSha256,
  });
  if (mutateHelper) {
    const file = path.join(app, RUNTIME_SUBTREE, HELPER_PATH);
    const bytes = fs.readFileSync(file);
    const index = bytes.indexOf("settings custody conflict or invalid authority");
    assert(index >= 0);
    bytes[index] = 0x53;
    write(file, bytes, 0o700);
  }
  const manifest = await sealApp(app, facts, "official", { publicBundle });
  write(path.join(parent, "candidate.json"), manifest, 0o400);
  return { app, manifest, digest: sha256(manifest) };
}

function buildSyntheticUi(dir) {
  const ui = path.join(dir, "synthetic-ui");
  execFileSync("/usr/bin/clang", ["-x", "c", "-o", ui, "-"], {
    cwd: dir,
    env: { HOME: dir, TMPDIR: dir, PATH: "/usr/bin:/bin", DEVELOPER_DIR: process.env.DEVELOPER_DIR },
    input: 'const char flavor[]="coding-lights-build-flavor:official"; int main(void){return flavor[0];}',
  });
  return ui;
}

test("parseInstallLocalArgs accepts only optional --yes and rejects retired or duplicate flags", () => {
  assert.deepEqual(parseInstallLocalArgs([]), { yes: false });
  assert.deepEqual(parseInstallLocalArgs(["--yes"]), { yes: true });
  for (const bad of [
    ["--unknown"],
    ["--codex-hooks"],
    ["--candidate", "/tmp/x"],
    ["--project-search-roots", "/Users/example/work"],
    ["--project-search-roots=/tmp"],
    ["--yes", "--yes"],
  ]) {
    assert.throws(() => parseInstallLocalArgs(bad), /Expected install-local \[--yes\]|Duplicate --yes/u);
  }
});

test("preflightLocalInstall fails closed non-interactively unless --yes is set", async t => {
  const loc = home(t);
  await assert.rejects(
    preflightLocalInstall({ root: loc.root, yes: false, interactive: false }),
    /Interactive confirmation is required/u,
  );
  assert.deepEqual(await preflightLocalInstall({ root: loc.root, yes: true, interactive: false }), {});
  assert.deepEqual(await preflightLocalInstall({ root: loc.root, yes: false, interactive: true }), {});
});

test("live HTTP observations require 200 on both pinned loopback routes and prohibit redirects", async () => {
  for (const endpoint of ["health", "projects"]) {
    const transport = status => async (url, options) => {
      assert.equal(url, "http://127.0.0.1:8765/" + endpoint);
      assert.deepEqual(options.headers, { Authorization: "Bearer fixture" });
      assert.equal(options.redirect, "error");
      return new Response("{}", { status });
    };
    assert.deepEqual(await daemonRequest(endpoint, "fixture", transport(200)), {});
    for (const code of [401, 302, 503]) await assert.rejects(daemonRequest(endpoint, "fixture", transport(code)));
  }
});

test("readConnectionsState validates strict schema and allows absent or empty host lists", t => {
  const loc = home(t);
  mkdir(loc.support);
  assert.deepEqual(readConnectionsState(loc.support), { present: false, enabledHosts: [] });

  const file = path.join(loc.support, "connections.json");
  write(file, JSON.stringify({ schema_version: 1, enabled_hosts: [] }));
  assert.deepEqual(readConnectionsState(loc.support), { present: true, enabledHosts: [] });

  write(file, JSON.stringify({ schema_version: 1, enabled_hosts: ["grok-build", "antigravity"] }));
  assert.deepEqual(readConnectionsState(loc.support), { present: true, enabledHosts: ["antigravity", "grok-build"] });

  for (const bad of [
    JSON.stringify({ schema_version: 1, enabled_hosts: ["claude"], extra: true }),
    '[1, ["codex"]]',
    '{"schema_version":1.0,"enabled_hosts":["codex"]}',
    '{"schema_version":1,"enabled_hosts":[{"codex":null}]}',
    '{"schema_version":1,"enabled_hosts":["unknown"]}',
    '{"schema_version":1,"enabled_hosts":["claude","claude"]}',
  ]) {
    write(file, bad);
    assert.throws(() => readConnectionsState(loc.support), /invalid schema or enabled_hosts/u);
  }

  write(file, '{"schema_version":1,"enabled_hosts":[],"enabled_hosts":["codex"]}');
  assert.throws(() => readConnectionsState(loc.support), /invalid JSON/u);

  write(file, "{not-json");
  assert.throws(() => readConnectionsState(loc.support), /invalid JSON/u);

  write(file, JSON.stringify({ schema_version: 1, enabled_hosts: ["codex"] }));
  fs.chmodSync(file, 0o644);
  assert.throws(() => readConnectionsState(loc.support), /unsafe permissions/u);

  fs.chmodSync(file, 0o400);
  assert.deepEqual(readConnectionsState(loc.support), { present: true, enabledHosts: ["codex"] });
});

test("installLocalFlow leaves system untouched on cancel, cleans up candidate, and forwards exact digest", async t => {
  const loc = home(t);
  const output = path.join(loc.root, "candidate-dir");
  const digest = "b".repeat(64);
  const calls = [];
  const logs = [];

  const cancelled = await installLocalFlow({
    root: loc.root,
    builtApp: "/tmp/Coding Lights.app",
    output,
    yes: false,
    interactive: true,
    assemble: async ({ output: out }) => {
      mkdir(out);
      return digest;
    },
    confirm: async (summary) => {
      assert.equal(summary.manifestSha256, digest);
      assert.equal(summary.candidate, output);
      return false;
    },
    replace: async () => { calls.push("replace"); },
    logger: line => logs.push(line),
  });
  assert.equal(cancelled.installed, false);
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(output), false);
  assert.equal(fs.existsSync(loc.support), false);
  assert.ok(logs.some(line => line.includes("managed inside Coding Lights Setup")));

  await assert.rejects(
    installLocalFlow({
      root: loc.root,
      builtApp: "/tmp/Coding Lights.app",
      output,
      yes: true,
      interactive: false,
      assemble: async () => "not-a-sha256",
      replace: async () => { calls.push("replace"); },
      logger: () => {},
    }),
    /invalid SHA-256 digest/u,
  );
  assert.deepEqual(calls, []);

  const installed = await installLocalFlow({
    root: loc.root,
    builtApp: "/tmp/Coding Lights.app",
    output,
    yes: true,
    interactive: false,
    assemble: async ({ output: out }) => {
      mkdir(out);
      return digest;
    },
    replace: async (opts) => {
      calls.push([opts.candidateDir, opts.candidateDigest]);
      return {
        installedApp: loc.installedApp,
        manifestSha256: opts.candidateDigest,
        live: { mode: "needs_setup", appPath: loc.installedApp, enabledHosts: [], helperUpToDate: null, projectCount: null },
      };
    },
    logger: () => {},
  });
  assert.equal(installed.installed, true);
  assert.equal(fs.existsSync(output), false);
  assert.deepEqual(calls, [[output, digest]]);
});

test("replaceInstalledApp refuses unpinned manifests, path aliases, and foreign apps before side effects", async t => {
  const loc = home(t);
  const candidate = path.join(loc.root, "candidate");
  mkdir(candidate);
  write(path.join(candidate, "candidate.json"), "{}");
  const alias = path.join(loc.root, "alias");
  fs.symlinkSync(candidate, alias);

  for (const dir of [candidate, alias, "../candidate"]) {
    await assert.rejects(replaceInstalledApp({ root: loc.root, candidateDir: dir, candidateDigest: "0".repeat(64) }));
    assert.equal(fs.existsSync(loc.applications), false);
  }

  // Foreign app at the install target must never be stopped or replaced.
  const build = fs.mkdtempSync("/private/tmp/cl-local-build-");
  t.after(() => cleanup(build));
  const staged = await buildOfficialCandidate(build, buildSyntheticUi(build));
  mkdir(path.join(loc.installedApp, "Contents"));
  write(
    path.join(loc.installedApp, "Contents/Info.plist"),
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
      input: JSON.stringify({ CFBundleIdentifier: "com.example.foreign", CFBundleExecutable: "Foreign" }),
    }),
  );
  let touched = false;
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: build,
      candidateDigest: staged.digest,
      host: {
        stop() { touched = true; },
        released() { touched = true; },
        openApp() { touched = true; },
      },
    }),
    /foreign installed App/u,
  );
  assert.equal(touched, false);
});

test("replaceInstalledApp installs, upgrades cleanly without touching host hooks, and passes unified live smoke", async t => {
  const loc = home(t);
  const build1 = fs.mkdtempSync("/private/tmp/cl-local-b1-");
  const build2 = fs.mkdtempSync("/private/tmp/cl-local-b2-");
  t.after(() => { cleanup(build1); cleanup(build2); });
  const ui = buildSyntheticUi(build1);
  const first = await buildOfficialCandidate(build1, ui);
  const second = await buildOfficialCandidate(build2, ui, { mutateHelper: true });

  let running = false;
  let stops = 0;
  let opens = 0;
  let verifyConfigCalls = 0;
  const token = "f".repeat(43);
  const host = {
    stop() { stops += 1; running = false; },
    released() { assert.equal(running, false); },
    openApp() { opens += 1; running = true; },
    runningCount(exePath) {
      return running && exePath === path.join(loc.installedApp, "Contents/MacOS/CodingLights") ? 1 : 0;
    },
    verifyConfig() { verifyConfigCalls += 1; },
    request(endpoint, credential) {
      if (credential !== token) throw new Error("401");
      return endpoint === "health"
        ? { ok: true, data: { status: "running", server_ready: true, monitoring_ready: true } }
        : { ok: true, data: [], project_count: 1, monitoring_ready: true };
    },
  };

  // 1. Fresh install with no connections.json runs in Setup mode without creating hooks or LaunchAgents.
  const fresh = await replaceInstalledApp({
    root: loc.root,
    candidateDir: build1,
    candidateDigest: first.digest,
    host,
    startupTimeoutMs: 2000,
    startupPollMs: 20,
  });
  assert.equal(fresh.live.mode, "needs_setup");
  assert.deepEqual(fresh.live.enabledHosts, []);
  assert.equal(stops, 1);
  assert.equal(opens, 1);
  assert.equal(fs.existsSync(path.join(loc.root, ".claude")), false);
  assert.equal(fs.existsSync(path.join(loc.root, ".cursor")), false);
  assert.equal(fs.existsSync(path.join(loc.root, ".codex")), false);
  assert.equal(fs.existsSync(path.join(loc.root, "Library/LaunchAgents")), false);
  assert.equal(fs.existsSync(path.join(loc.support, "single-app-transactions")), false);
  assert.equal(fs.statSync(loc.installedApp).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_PATH)).mode & 0o777, 0o555);
  assert.equal(fs.statSync(path.join(loc.installedApp, RUNTIME_SUBTREE, DATABASE_READER_PATH)).mode & 0o777, 0o555);
  assert.equal(fs.statSync(path.join(loc.installedApp, RUNTIME_SUBTREE, CONNECT_PATH)).mode & 0o777, 0o555);
  assert.equal(fs.statSync(path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_BINDING_PATH)).mode & 0o777, 0o444);
  assert.equal(fs.existsSync(path.join(loc.installedApp, RUNTIME_SUBTREE, "bin/node")), false);
  assert.equal(fs.existsSync(path.join(loc.installedApp, RUNTIME_SUBTREE, "node_modules")), false);
  await verifyCandidate(loc.installedApp, first.manifest, first.digest, { publicBundle: true });

  // 2. Unsafe support directory permissions fail checkLive closed even without connections.json.
  mkdir(loc.support);
  fs.chmodSync(loc.support, 0o755);
  await assert.rejects(checkLive({ root: loc.root, host }), /unsafe local directory/u);
  fs.chmodSync(loc.support, 0o700);

  // 3. Simulate App Setup connecting Claude + Codex; unified live smoke verifies daemon + fixed helper.
  mkdir(path.join(loc.support, "native-hook-bin"));
  write(path.join(loc.support, "connections.json"), JSON.stringify({ schema_version: 1, enabled_hosts: ["claude", "codex"] }));
  write(path.join(loc.support, "daemon-access-token"), token);
  write(path.join(loc.support, "runtime.json"), '{"schemaVersion":1}');
  const fixedHelper = path.join(loc.support, "native-hook-bin", path.basename(HELPER_PATH));
  const syncFixedHelper = (src) => {
    const tmp = `${fixedHelper}.tmp-${process.pid}-${Date.now()}`;
    fs.copyFileSync(src, tmp);
    fs.chmodSync(tmp, 0o500);
    fs.renameSync(tmp, fixedHelper);
  };
  syncFixedHelper(path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_PATH));

  const readyLive = await checkLive({ root: loc.root, host });
  assert.equal(readyLive.mode, "ready");
  assert.deepEqual(readyLive.enabledHosts, ["claude", "codex"]);
  assert.equal(readyLive.helperUpToDate, true);
  assert.equal(readyLive.projectCount, 1);
  assert.equal(verifyConfigCalls, 1);

  // monitoring_ready === false MUST fail live smoke closed (never accept unsampled engine as ready!).
  await assert.rejects(
    checkLive({
      root: loc.root,
      host: {
        ...host,
        request(endpoint, credential) {
          if (credential !== token) throw new Error("401");
          return endpoint === "health"
            ? { ok: true, data: { status: "running", server_ready: true, monitoring_ready: false } }
            : { ok: true, data: [], project_count: 0, monitoring_ready: false };
        },
      },
    }),
    /monitoring collectors are not ready yet/u,
  );

  // Bad token fails live smoke closed.
  write(path.join(loc.support, "daemon-access-token"), "z".repeat(43));
  await assert.rejects(checkLive({ root: loc.root, host }), /401/u);
  write(path.join(loc.support, "daemon-access-token"), token);

  // Multiple running instances across two distinct install locations fail live smoke closed.
  const secondLocation = path.join(loc.root, "SystemApps/Coding Lights.app");
  mkdir(path.dirname(secondLocation));
  execFileSync("/bin/cp", ["-Rp", loc.installedApp, secondLocation]);
  await assert.rejects(
    checkLive({
      root: loc.root,
      expectedAppPath: loc.installedApp,
      appCandidates: [loc.installedApp, secondLocation],
      host: { ...host, runningCount: () => 1 },
    }),
    /multiple Coding Lights app instances/u,
  );
  // Running only the OTHER location when expecting the primary target fails closed.
  await assert.rejects(
    checkLive({
      root: loc.root,
      expectedAppPath: loc.installedApp,
      appCandidates: [loc.installedApp, secondLocation],
      host: {
        ...host,
        runningCount: exePath => (exePath.startsWith(secondLocation) ? 1 : 0),
      },
    }),
    /different Coding Lights app instance/u,
  );
  // Running an extra instance from an arbitrary location (e.g. ~/Downloads) fails closed.
  await assert.rejects(
    checkLive({
      root: loc.root,
      host: {
        ...host,
        runningBundlePaths: () => [loc.installedApp, "/Users/example/Downloads/Coding Lights.app"],
      },
    }),
    /multiple Coding Lights app instances/u,
  );
  // Writable bundled helper or binding fails closed to match Rust connections.rs rules.
  const bundledHelperFile = path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_PATH);
  fs.chmodSync(bundledHelperFile, 0o755);
  await assert.rejects(checkLive({ root: loc.root, host }), /bundled native helper permissions/u);
  fs.chmodSync(bundledHelperFile, 0o555);
  const bundledBindingFile = path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_BINDING_PATH);
  fs.chmodSync(bundledBindingFile, 0o644);
  await assert.rejects(checkLive({ root: loc.root, host }), /bundled helper binding permissions/u);
  fs.chmodSync(bundledBindingFile, 0o444);
  cleanup(path.dirname(secondLocation));

  // 4. Pure custom connector mode (no built-in hosts enabled) is verified as ready without native-hook-bin.
  const connectorsDir = path.join(loc.support, "connectors");
  mkdir(connectorsDir);
  write(
    path.join(connectorsDir, "opencode.coding-lights.json"),
    JSON.stringify({ version: 1, id: "opencode", name: "OpenCode", events: { TurnStart: "running", Done: "waiting_confirm" } }),
  );
  write(path.join(loc.support, "connections.json"), JSON.stringify({ schema_version: 1, enabled_hosts: [] }));
  assert.deepEqual(readCustomConnectorIds(loc.support), ["opencode"]);
  const connectorLive = await checkLive({ root: loc.root, host });
  assert.equal(connectorLive.mode, "ready");
  assert.deepEqual(connectorLive.enabledHosts, []);
  assert.deepEqual(connectorLive.customConnectors, ["opencode"]);
  assert.equal(connectorLive.helperUpToDate, null);
  assert.equal(connectorLive.projectCount, 1);
  // Restore built-in host connection state for upgrade & rollback tests.
  fs.rmSync(connectorsDir, { recursive: true, force: true });
  write(path.join(loc.support, "connections.json"), JSON.stringify({ schema_version: 1, enabled_hosts: ["claude", "codex"] }));

  // 5. Upgrade in place to a newer app bundle with a different helper digest:
  //    (a) If the new app fails to sync the fixed helper, checkLive fails closed (never executes mismatched helper)
  //        and replaceInstalledApp automatically rolls back to the prior bundle and verifies recovery.
  const verifyCallsBeforeUpgrade = verifyConfigCalls;
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: build2,
      candidateDigest: second.digest,
      host,
      startupTimeoutMs: 60,
      startupPollMs: 15,
    }),
    /installed native helper does not match bundled app helper.*automatically rolled back/u,
  );
  assert.equal(verifyConfigCalls, verifyCallsBeforeUpgrade + 1, "mismatched new helper must not execute; rollback re-verifies prior helper");
  await verifyCandidate(loc.installedApp, first.manifest, first.digest, { publicBundle: true });
  assert.deepEqual(fs.readdirSync(loc.applications), ["Coding Lights.app"]);

  //    (b) When the new app auto-syncs the managed fixed helper on startup (matching setup.rs), upgrade succeeds cleanly.
  const syncOnOpenHost = {
    ...host,
    openApp(appPath) {
      host.openApp(appPath);
      syncFixedHelper(path.join(appPath, RUNTIME_SUBTREE, HELPER_PATH));
    },
  };
  const upgraded = await replaceInstalledApp({
    root: loc.root,
    candidateDir: build2,
    candidateDigest: second.digest,
    host: syncOnOpenHost,
    startupTimeoutMs: 2000,
    startupPollMs: 20,
  });
  assert.equal(upgraded.live.mode, "ready");
  assert.equal(upgraded.live.helperUpToDate, true);
  assert.equal(fs.readFileSync(path.join(loc.support, "runtime.json"), "utf8"), '{"schemaVersion":1}');
  assert.deepEqual(
    fs.readdirSync(loc.applications),
    ["Coding Lights.app"],
    "temporary staging directory must be removed after atomic swap",
  );
  await verifyCandidate(loc.installedApp, second.manifest, second.digest, { publicBundle: true });

  //    (c) If the new app already overwrote fixedHelper during launch and THEN fails live smoke (e.g. daemon dead),
  //        automatic rollback stops the new app, restores BOTH prior App AND prior fixedHelper, and verifies live recovery.
  const priorHelperSha = sha256(fs.readFileSync(fixedHelper));
  let rejectCandidateRequests = true;
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: build1,
      candidateDigest: first.digest,
      host: {
        ...host,
        openApp(appPath) {
          host.openApp(appPath);
          const bundled = path.join(appPath, RUNTIME_SUBTREE, HELPER_PATH);
          if (rejectCandidateRequests) {
            // Simulate new app syncing its helper before crashing/failing live smoke.
            syncFixedHelper(bundled);
          }
        },
        request(endpoint, credential) {
          if (rejectCandidateRequests) {
            // Fail only while candidate (first) is installed; once rolled back to second, succeed.
            const activeSha = sha256(fs.readFileSync(path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_PATH)));
            if (activeSha !== priorHelperSha) throw new Error("new engine failed to start");
            rejectCandidateRequests = false;
          }
          return host.request(endpoint, credential);
        },
      },
      startupTimeoutMs: 60,
      startupPollMs: 15,
    }),
    /new engine failed to start.*automatically rolled back to prior Coding Lights\.app and verified recovery/u,
  );
  await verifyCandidate(loc.installedApp, second.manifest, second.digest, { publicBundle: true });
  assert.equal(sha256(fs.readFileSync(fixedHelper)), priorHelperSha, "automatic rollback must restore matching prior fixed helper");
  assert.deepEqual(fs.readdirSync(loc.applications), ["Coding Lights.app"]);

  // 6. Failed post-swap verification rolls back cleanly to the prior bundle; if rollback
  //    itself cannot complete, the displaced prior app is preserved in the stage directory.
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: build1,
      candidateDigest: first.digest,
      host,
      verifyPublished: async () => { throw new Error("simulated post-swap failure"); },
    }),
    /simulated post-swap failure/u,
  );
  await verifyCandidate(loc.installedApp, second.manifest, second.digest, { publicBundle: true });
  assert.deepEqual(fs.readdirSync(loc.applications), ["Coding Lights.app"]);

  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: build1,
      candidateDigest: first.digest,
      host,
      verifyPublished: async () => {
        // Make Applications unwritable to force rollback publish-app to fail.
        fs.chmodSync(loc.applications, 0o500);
        throw new Error("simulated post-swap failure");
      },
    }),
    /prior App preserved at /u,
  );
  fs.chmodSync(loc.applications, 0o700);
  const stageDirs = fs.readdirSync(loc.applications).filter(name => name.startsWith(".coding-lights-stage-"));
  assert.equal(stageDirs.length, 1, "stage directory holding prior app must be preserved when rollback fails");
  await verifyCandidate(
    path.join(loc.applications, stageDirs[0], "Coding Lights.app"),
    second.manifest,
    second.digest,
    { publicBundle: true },
  );
  cleanup(path.join(loc.applications, stageDirs[0]));

  // 7. Unwritable Applications dir fails during staging before stopping the running app.
  fs.chmodSync(loc.applications, 0o500);
  const stopsBeforeReadOnly = stops;
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: build1,
      candidateDigest: first.digest,
      host,
    }),
    /EACCES|EPERM/u,
  );
  assert.equal(stops, stopsBeforeReadOnly, "running app must not be stopped if staging fails");
  fs.chmodSync(loc.applications, 0o700);

  // 8. When BOTH live smoke AND automatic rollback recovery fail (app never comes back running),
  //    the rollback swap ALREADY restored `first` at loc.installedApp while preserving the failed
  //    candidate (`second`) in the staging directory — verify BOTH paths AND truthful error reporting!
  syncFixedHelper(path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_PATH));
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: build2,
      candidateDigest: second.digest,
      host: { ...host, runningCount: () => 0 },
      startupTimeoutMs: 40,
      startupPollMs: 10,
    }),
    /rollback recovery did not complete; prior App was restored at .* \(failed candidate preserved at /u,
  );
  await verifyCandidate(loc.installedApp, first.manifest, first.digest, { publicBundle: true });
  const smokeFailStages = fs.readdirSync(loc.applications).filter(name => name.startsWith(".coding-lights-stage-"));
  assert.equal(smokeFailStages.length, 1, "failed candidate must stay preserved when rollback recovery fails");
  await verifyCandidate(
    path.join(loc.applications, smokeFailStages[0], "Coding Lights.app"),
    second.manifest,
    second.digest,
    { publicBundle: true },
  );
  cleanup(path.join(loc.applications, smokeFailStages[0]));
});

test("replaceInstalledApp enforces real codesign pre-swap recovery, monitoring_ready, and same-helper rollback identity", async t => {
  const loc = home(t);
  const buildPrior = fs.mkdtempSync("/private/tmp/cl-local-prior-");
  const buildSameHelper = fs.mkdtempSync("/private/tmp/cl-local-samehelper-");
  t.after(() => { cleanup(buildPrior); cleanup(buildSameHelper); });
  const ui = buildSyntheticUi(buildPrior);
  const prior = await buildOfficialCandidate(buildPrior, ui, { mutateHelper: true, buildVersion: "1" });
  const sameHelperCand = await buildOfficialCandidate(buildSameHelper, ui, {
    mutateHelper: true, // matches `prior` helper bytes (both ship the exact same helper binary)
    buildVersion: "2",
  });

  mkdir(path.join(loc.support, "native-hook-bin"));
  const token = "g".repeat(43);
  write(path.join(loc.support, "connections.json"), JSON.stringify({ schema_version: 1, enabled_hosts: ["claude"] }));
  write(path.join(loc.support, "daemon-access-token"), token);
  const fixedHelper = path.join(loc.support, "native-hook-bin", path.basename(HELPER_PATH));

  let running = false;
  let failReleasedOnce = false;
  // Do NOT override verifySignature in the first two checks — exercise REAL `/usr/bin/codesign --verify`!
  const host = {
    stop() { running = false; },
    released() {
      if (failReleasedOnce) {
        failReleasedOnce = false;
        throw new Error("simulated pre-swap port release timeout");
      }
    },
    openApp(appPath) {
      running = true;
      const bundled = path.join(appPath, RUNTIME_SUBTREE, HELPER_PATH);
      const tmp = `${fixedHelper}.tmp-${process.pid}-${Date.now()}`;
      fs.copyFileSync(bundled, tmp);
      fs.chmodSync(tmp, 0o500);
      fs.renameSync(tmp, fixedHelper);
    },
    runningCount(exePath) {
      return running && exePath === path.join(loc.installedApp, "Contents/MacOS/CodingLights") ? 1 : 0;
    },
    runningBundlePaths() {
      return running ? [loc.installedApp] : [];
    },
    verifyConfig() {},
    request(endpoint, credential) {
      if (credential !== token) throw new Error("401");
      return endpoint === "health"
        ? { ok: true, data: { status: "running" } }
        : { ok: true, data: [], project_count: 1, monitoring_ready: true };
    },
  };

  // 1. Install pure-Rust build "1" cleanly.
  const installed = await replaceInstalledApp({
    root: loc.root,
    candidateDir: buildPrior,
    candidateDigest: prior.digest,
    host,
    startupTimeoutMs: 2000,
    startupPollMs: 20,
  });
  assert.equal(installed.live.mode, "ready");
  await verifyCandidate(loc.installedApp, prior.manifest, prior.digest, { publicBundle: true });

  // 2. Pre-swap failure after stopping running App MUST restart prior App and verify real codesign recovery.
  failReleasedOnce = true;
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: buildSameHelper,
      candidateDigest: sameHelperCand.digest,
      host,
      startupTimeoutMs: 500,
      startupPollMs: 15,
    }),
    /simulated pre-swap port release timeout; restarted prior Coding Lights\.app and verified recovery/u,
  );
  assert.equal(running, true, "prior App must be restarted after pre-swap failure");

  // 3. Standalone default checkLive() MUST reject missing `monitoring_ready`.
  await assert.rejects(
    checkLive({
      root: loc.root,
      host: {
        ...host,
        request(endpoint, credential) {
          if (credential !== token) throw new Error("401");
          return endpoint === "health"
            ? { ok: true, data: { status: "running" } }
            : { ok: true, data: [], project_count: 1 };
        },
      },
    }),
    /monitoring collectors are not ready yet/u,
  );

  // 4. Upgrade sharing the EXACT SAME native-helper binary (differing only in Info.plist build version)
  //    distinguishes prior vs failed candidate on rollback failure, verifies signature BEFORE openApp,
  //    and enforces `monitoring_ready` during rollback recovery.
  const callLog = [];
  const readBuildVersion = appPath => {
    const plistXml = fs.readFileSync(path.join(appPath, "Contents/Info.plist"), "utf8");
    const match = plistXml.match(/<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/u);
    return match ? match[1] : null;
  };
  await assert.rejects(
    replaceInstalledApp({
      root: loc.root,
      candidateDir: buildSameHelper,
      candidateDigest: sameHelperCand.digest,
      host: {
        ...host,
        verifySignature(appPath) {
          callLog.push(["verifySignature", readBuildVersion(appPath)]);
        },
        openApp(appPath) {
          callLog.push(["openApp", readBuildVersion(appPath)]);
          host.openApp(appPath);
        },
        request(endpoint, credential) {
          if (credential !== token) throw new Error("401");
          if (readBuildVersion(loc.installedApp) === "2") throw new Error("new build 2 failed");
          return endpoint === "health"
            ? { ok: true, data: { status: "running" } }
            : { ok: true, data: [], project_count: 1 };
        },
      },
      startupTimeoutMs: 60,
      startupPollMs: 15,
    }),
    /rollback recovery did not complete; prior App was restored at .* \(failed candidate preserved at /u,
  );
  const newOpenIdx = callLog.findIndex(c => c[0] === "openApp" && c[1] === "2");
  const rollbackOpenIdx = callLog.findIndex((c, idx) => idx > newOpenIdx && c[0] === "openApp" && c[1] === "1");
  const rollbackVerifyIdx = callLog.findIndex(
    (c, idx) => idx > newOpenIdx && idx < rollbackOpenIdx && c[0] === "verifySignature" && c[1] === "1",
  );
  assert.ok(
    newOpenIdx >= 0 && rollbackOpenIdx > newOpenIdx && rollbackVerifyIdx > newOpenIdx && rollbackVerifyIdx < rollbackOpenIdx,
    `rollback MUST verify prior App ("1") signature AFTER build "2" launch and BEFORE build "1" launch (log: ${JSON.stringify(callLog)})`,
  );
  for (const name of fs.readdirSync(loc.applications).filter(n => n.startsWith(".coding-lights-stage-"))) {
    cleanup(path.join(loc.applications, name));
  }
  await verifyCandidate(loc.installedApp, prior.manifest, prior.digest, { publicBundle: true });
});

test("layout defaults real user home installs to /Applications/Coding Lights.app", () => {
  const realHome = os.userInfo().homedir;
  const realLayout = layout(realHome);
  assert.equal(realLayout.applications, "/Applications");
  assert.equal(realLayout.installedApp, "/Applications/Coding Lights.app");
});
