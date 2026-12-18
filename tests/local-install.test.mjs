import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { daemonRequest, formatInstallCommand, installLocalFlow, layout, legacyInputs, localTransaction, parseInstallLocalArgs, preflightLocalInstall, searchRoots } from "../scripts/packaging/local-install.mjs";
import { loginPlist, managedSettings, matchesEnrolledLaunchdJob, publish, settingsCommand, withdraw } from "../scripts/packaging/install-transaction.mjs";

const mkdir = file => fs.mkdirSync(file, { recursive: true, mode: 0o700 });
const write = (file, bytes) => fs.writeFileSync(file, bytes, { mode: 0o600 });
test("settings follow explicit grants, preserve receipt names and remove revoked integrations exactly once", () => {
  const enabled = { claudeStatusLineQuotaAccessEnabled: true, grokBuildHooks: true, codexHooks: true,
    antigravityHookAccessEnabled: true, antigravityCliStatusLineQuotaAccessEnabled: true };
  const current = { grokBuildHooks: true, codexHooks: true };
  assert.deepEqual(managedSettings(enabled).map(step => step.client),
    ["claude-quota", "grok-build", "codex", "antigravity", "antigravity-cli"]);
  assert.equal(managedSettings(enabled)[0].receipt, "claude");
  assert.deepEqual(managedSettings(current, enabled).filter(step => step.op === "uninstall").map(step => step.client),
    ["antigravity", "antigravity-cli"]);
  assert.deepEqual(managedSettings({ codexHooks: true }, enabled).filter(step => step.op === "uninstall").map(step => step.client),
    ["grok-build", "antigravity", "antigravity-cli"]);
  assert.deepEqual(managedSettings(current, current).map(step => step.client), ["claude", "grok-build", "codex"]);
  assert.deepEqual(managedSettings({ codexHooks: "false" }).map(step => step.client), ["claude"]);
});

function home(t) {
  const root = fs.mkdtempSync("/private/tmp/cl-local-");
  t.after(() => fs.rmSync(root, { recursive: true }));
  return layout(root);
}

test("legacy enrollment accepts only the sealed release name and exact physical members", t => {
  const loc = home(t);
  const releases = path.join(loc.support, "runtime-releases");
  const dir = path.join(releases, "release-20260101T123456Z-123456789abc");
  mkdir(path.join(dir, "bin")); mkdir(path.join(dir, "adapters/grok-build/hooks"));
  write(path.join(dir, "bin/node"), "old");
  for (const name of ["status", "workspace-wake", "other"]) write(path.join(dir, "adapters/grok-build/hooks", name + ".mjs"), "");
  mkdir(path.join(releases, "not-a-release/bin")); write(path.join(releases, "not-a-release/bin/node"), "foreign");
  const legacy = legacyInputs(loc.support);
  assert.deepEqual(legacy.grok_build_nodes, [path.join(dir, "bin/node")]);
  assert.deepEqual(legacy.grok_build_scripts.map(file => path.basename(file)), ["status.mjs", "workspace-wake.mjs"]);
  fs.symlinkSync(loc.root, path.join(releases, "release-20260102T123456Z-123456789abc"));
  assert.throws(() => legacyInputs(loc.support));
});

test("search roots precedence preserves the original bytes and rejects path aliases", t => {
  const loc = home(t); mkdir(loc.launchDir); mkdir(loc.support);
  const first = path.join(loc.root, "project A"), second = path.join(loc.root, "project B");
  mkdir(first); mkdir(second);
  const label = "com.coding-lights.claude-adapter";
  write(path.join(loc.launchDir, label + ".plist"), JSON.stringify({ Label: label,
    EnvironmentVariables: { CODING_LIGHT_PROJECT_SEARCH_ROOTS: first + ":" + second } }));
  assert.deepEqual(JSON.parse(searchRoots(loc)).project_search_roots, [first, second]);
  assert.deepEqual(JSON.parse(searchRoots(loc, second)).project_search_roots, [second]);
  const alias = path.join(loc.root, "alias"); fs.symlinkSync(first, alias);
  for (const value of [alias, "relative", first + "/../project A", first + ":" + first]) {
    assert.throws(() => searchRoots(loc, value));
  }
  const bytes = JSON.stringify({ schema_version: 1, project_search_roots: [first] }, null, 4);
  write(path.join(loc.support, "native-hook-roots.json"), bytes);
  assert.equal(searchRoots(loc, second).toString(), bytes);

  // When a previously saved root is deleted, passing explicit roots replaces the stale file.
  fs.rmdirSync(first);
  const replacementBytes = searchRoots(loc, second);
  assert.deepEqual(JSON.parse(replacementBytes).project_search_roots, [second]);

  // Verify transaction publication atomically replaces stale roots and rolls back cleanly on failure.
  const tx = path.join(loc.root, "roots-tx");
  mkdir(tx);
  const rootsFile = path.join(loc.support, "native-hook-roots.json");
  publish(tx, "roots", rootsFile, replacementBytes, 0o600, true, { allowReplace: true });
  assert.equal(fs.readFileSync(rootsFile, "utf8"), replacementBytes.toString());
  withdraw(tx, "roots", rootsFile);
  assert.equal(fs.readFileSync(rootsFile, "utf8"), bytes);
  // Idempotent second rollback keeps original bytes intact.
  withdraw(tx, "roots", rootsFile);
  assert.equal(fs.readFileSync(rootsFile, "utf8"), bytes);

  // Dangling symlinks, intermediate symlinks, and non-normalized missing paths must fail closed.
  const dangling = path.join(loc.root, "dangling-alias");
  fs.symlinkSync(path.join(loc.root, "nonexistent-target"), dangling);
  assert.throws(() => searchRoots(loc, dangling));
  const intermediateMissing = path.join(alias, "missing-child");
  for (const badSaved of [
    intermediateMissing,
    loc.root + "//missing-child",
    loc.root + "/./missing-child",
    loc.root + "/missing-child/",
  ]) {
    write(rootsFile, JSON.stringify({ schema_version: 1, project_search_roots: [badSaved] }));
    assert.throws(() => searchRoots(loc, second), badSaved);
  }
});

test("official login encodes only the actual executable, label and login behavior", () => {
  const label = "com.coding-lights.app", exe = "/Applications/A&B.app/Contents/MacOS/actual";
  const parsed = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"],
    { input: loginPlist(label, exe) }));
  assert.deepEqual(parsed, { Label: label, ProgramArguments: [exe], RunAtLoad: true, KeepAlive: false });
});

test("install refuses unpinned manifests and path aliases before host discovery or writes", async t => {
  const loc = home(t), candidate = path.join(loc.root, "candidate");
  mkdir(candidate); write(path.join(candidate, "candidate.json"), "{}");
  const alias = path.join(loc.root, "alias"); fs.symlinkSync(candidate, alias);
  for (const dir of [candidate, alias, "../candidate"]) {
    await assert.rejects(localTransaction({ root: loc.root, action: "install", candidate: dir, candidateDigest: "0".repeat(64) }));
    assert.equal(fs.existsSync(loc.support), false);
  }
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


test("Codex install receipt removes only its own handlers after a later user edit", t => {
  const loc = home(t);
  const codex = path.join(loc.root, ".codex");
  const bin = path.join(loc.root, "native-hook-bin");
  const tx = path.join(loc.root, "transaction");
  for (const dir of [bin, codex, tx]) mkdir(dir);
  fs.chmodSync(codex, 0o755);
  const fixed = path.join(bin, "coding-lights-native-helper");
  fs.copyFileSync(process.env.CODING_LIGHT_NATIVE_HELPER, fixed);
  fs.chmodSync(fixed, 0o500);
  const context = {root: loc.root, fixed, bundled: fixed, helperSha256: process.env.CODING_LIGHT_NATIVE_HELPER_SHA256,
    tx, legacy: legacyInputs(loc.support)};
  const file = path.join(codex, "hooks.json");
  const foreign = {type: "command", command: "/fixture/third-party"};
  settingsCommand(context, "install", "codex", "codex");
  settingsCommand(context, "verify", "codex", "codex");
  const installed = JSON.parse(fs.readFileSync(file));
  assert.equal(Object.keys(installed.hooks).length, 8);
  installed.hooks.Stop[0].hooks.push(foreign);
  write(file, JSON.stringify(installed));
  settingsCommand(context, "audit", "codex", "codex");
  assert.throws(() => settingsCommand(context, "rollback", "codex", "codex"), /settings conflict/u);
  settingsCommand(context, "uninstall", "codex", "remove-codex");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).hooks.Stop, [{hooks: [foreign]}]);
  assert.ok(!fs.readFileSync(file, "utf8").includes(fixed));
});

test("formatInstallCommand safely quotes candidate paths for direct copy-paste", () => {
  const digest = "a".repeat(64);
  assert.equal(
    formatInstallCommand("/Users/example/work/it's candidate", digest),
    `./run install --candidate '/Users/example/work/it'\\''s candidate' --manifest-sha256 ${digest} --project-search-roots "/absolute/path/to/projects"`,
  );
});

test("matchesEnrolledLaunchdJob accepts direct plist paths and exact macOS smd-managed Login Items while rejecting foreign jobs", () => {
  const plist = "/Users/example/Library/LaunchAgents/com.coding-lights.app.plist";
  const exe = "/Users/example/Applications/Coding Lights.app/Contents/MacOS/coding-lights";
  const directListing = `gui/501/com.coding-lights.app = {\n\tpath = ${plist}\n\tpid = 42\n}`;
  const smdListing = [
    "gui/501/com.coding-lights.app = {",
    "\tpath = (submitted by smd.357)",
    "\tmanaged_by = com.apple.xpc.ServiceManagement",
    `\tprogram = ${exe}`,
    "}",
  ].join("\n");

  assert.equal(matchesEnrolledLaunchdJob(directListing, plist, null), true);
  assert.equal(matchesEnrolledLaunchdJob(smdListing, plist, exe), true);
  assert.equal(matchesEnrolledLaunchdJob(smdListing, plist, null), false);
  assert.equal(matchesEnrolledLaunchdJob(smdListing, plist, "/Applications/Other.app/Contents/MacOS/other"), false);
  assert.equal(
    matchesEnrolledLaunchdJob(smdListing.replace("managed_by = com.apple.xpc.ServiceManagement", "managed_by = other"), plist, exe),
    false,
  );
  assert.equal(
    matchesEnrolledLaunchdJob(`gui/501/com.coding-lights.app = {\n\tpath = /tmp/foreign.plist\n\tprogram = ${exe}\n}`, plist, exe),
    false,
  );
});

test("parseInstallLocalArgs accepts valid guided flags and rejects malformed or duplicate arguments", () => {
  assert.deepEqual(parseInstallLocalArgs([]), { explicit: undefined, codexHooks: false, yes: false });
  assert.deepEqual(
    parseInstallLocalArgs(["--project-search-roots", "/Users/example/work", "--codex-hooks", "--yes"]),
    { explicit: "/Users/example/work", codexHooks: true, yes: true },
  );
  for (const bad of [
    ["--unknown"],
    ["--candidate", "/tmp/x"],
    ["--project-search-roots"],
    ["--project-search-roots", "--yes"],
    ["--yes", "--yes"],
    ["--codex-hooks", "--codex-hooks"],
    ["--project-search-roots", "/a", "--project-search-roots", "/b"],
  ]) {
    assert.throws(() => parseInstallLocalArgs(bad));
  }
});

test("preflightLocalInstall fails closed non-interactively and validates prompted roots on first install", async t => {
  const loc = home(t);
  const projectDir = path.join(loc.root, "my projects");
  mkdir(projectDir);

  await assert.rejects(
    preflightLocalInstall({ root: loc.root, explicit: projectDir, yes: false, interactive: false }),
    /Interactive confirmation is required/u,
  );
  await assert.rejects(
    preflightLocalInstall({ root: loc.root, yes: true, interactive: false }),
    /supply --project-search-roots/u,
  );

  const prompted = await preflightLocalInstall({
    root: loc.root,
    yes: false,
    interactive: true,
    promptRoots: async () => projectDir,
  });
  assert.deepEqual(prompted, { explicit: projectDir, roots: [projectDir] });

  // Saved valid roots are reused without prompting.
  mkdir(loc.support);
  write(
    path.join(loc.support, "native-hook-roots.json"),
    JSON.stringify({ schema_version: 1, project_search_roots: [projectDir] }) + "\n",
  );
  let promptedAgain = false;
  const reused = await preflightLocalInstall({
    root: loc.root,
    yes: true,
    interactive: false,
    promptRoots: async () => { promptedAgain = true; return "/should-not-run"; },
  });
  assert.equal(promptedAgain, false);
  assert.deepEqual(reused, { explicit: undefined, roots: [projectDir] });
});

test("installLocalFlow passes assembled digest directly to install and smoke, and leaves system untouched on cancel", async t => {
  const loc = home(t);
  const projectDir = path.join(loc.root, "work's dir");
  mkdir(projectDir);
  const output = path.join(loc.root, "candidate-dir");
  const digest = "b".repeat(64);
  const calls = [];
  const logs = [];

  const cancelled = await installLocalFlow({
    root: loc.root,
    builtApp: "/tmp/Coding Lights.app",
    output,
    explicit: projectDir,
    codexHooks: true,
    yes: false,
    interactive: true,
    assemble: async () => digest,
    confirm: async (summary) => {
      assert.equal(summary.manifestSha256, digest);
      assert.equal(summary.candidate, output);
      assert.deepEqual(summary.roots, [projectDir]);
      assert.equal(summary.codexHooks, true);
      return false;
    },
    install: async () => { calls.push("install"); },
    smoke: async () => { calls.push("smoke"); },
    logger: (line) => logs.push(line),
  });
  assert.equal(cancelled.installed, false);
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(calls, []);
  assert.ok(cancelled.installCommand.includes(`--manifest-sha256 ${digest}`));
  assert.ok(cancelled.installCommand.includes("--codex-hooks"));
  assert.equal(fs.existsSync(loc.support), false);

  // Reject malformed digest before touching install.
  await assert.rejects(
    installLocalFlow({
      root: loc.root,
      builtApp: "/tmp/Coding Lights.app",
      output,
      explicit: projectDir,
      yes: true,
      interactive: false,
      assemble: async () => "not-a-sha256",
      install: async () => { calls.push("install"); },
      smoke: async () => { calls.push("smoke"); },
      logger: () => {},
    }),
    /invalid SHA-256 digest/u,
  );
  assert.deepEqual(calls, []);

  // Full confirmed path forwards exact digest to install and then runs live smoke.
  const installed = await installLocalFlow({
    root: loc.root,
    builtApp: "/tmp/Coding Lights.app",
    output,
    explicit: projectDir,
    codexHooks: true,
    yes: true,
    interactive: false,
    assemble: async () => digest,
    install: async (opts) => {
      calls.push(["install", opts.candidate, opts.candidateDigest, opts.explicit, opts.codexHooks]);
      return { codexHooks: true, grokBuildHooks: false };
    },
    smoke: async (opts) => {
      calls.push(["smoke", opts.action]);
    },
    logger: () => {},
  });
  assert.equal(installed.installed, true);
  assert.deepEqual(calls, [
    ["install", output, digest, projectDir, true],
    ["smoke", "smoke"],
  ]);

  // Passing a different --project-search-roots when valid saved roots exist fails closed rather than silently ignoring it.
  const otherDir = path.join(loc.root, "other dir");
  mkdir(otherDir);
  mkdir(loc.support);
  write(
    path.join(loc.support, "native-hook-roots.json"),
    JSON.stringify({ schema_version: 1, project_search_roots: [projectDir] }) + "\n",
  );
  await assert.rejects(
    preflightLocalInstall({ root: loc.root, explicit: otherDir, yes: true, interactive: false }),
    /saved project search roots already exist and remain valid/u,
  );
  assert.deepEqual(
    await preflightLocalInstall({ root: loc.root, explicit: projectDir, yes: true, interactive: false }),
    { explicit: projectDir, roots: [projectDir] },
  );

  // Retained Codex hooks from a previous install appear in confirmation summary, and post-install smoke failure states installation completed.
  const txDir = path.join(loc.journal, "00000001");
  mkdir(txDir);
  write(path.join(txDir, "inputs"), JSON.stringify({ candidateDigest: digest, codexHooks: true }));
  write(path.join(txDir, "installed"), "ok\n");
  const upgradeLogs = [];
  let confirmedSummary;
  await assert.rejects(
    installLocalFlow({
      root: loc.root,
      builtApp: "/tmp/Coding Lights.app",
      output,
      codexHooks: false,
      yes: false,
      interactive: true,
      assemble: async () => digest,
      confirm: async (summary) => { confirmedSummary = summary; return true; },
      install: async () => ({ codexHooks: true, grokBuildHooks: false }),
      smoke: async () => { throw new Error("daemon health timeout"); },
      logger: (line) => upgradeLogs.push(line),
    }),
    /Installation completed, but live smoke verification failed: daemon health timeout/u,
  );
  assert.equal(confirmedSummary.codexHooks, true);
  assert.ok(upgradeLogs.some(line => line.includes("~/.codex/hooks.json (retained from previous install)")));
});
