import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { writeWorkspaceForwarder } from "../scripts/packaging/sealed-app.mjs";
import "./fixtures/grok-build-vsix-cases.mjs";
import "./fixtures/runtime-app-cases.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HELPER_DIGEST = process.env.CODING_LIGHT_NATIVE_HELPER_SHA256;
const HELPER_RELATIVE = ".cache/native-helper-darwin-arm64/coding-lights-native-helper";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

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

function ownedHelper(root, relative) {
  const managed = path.join(ROOT, HELPER_RELATIVE);
  assert.equal(process.env.CODING_LIGHT_NATIVE_HELPER, managed);
  assert.match(HELPER_DIGEST, /^[0-9a-f]{64}$/u);
  assert.equal(fs.realpathSync(managed), managed);
  const executable = relativeCopy(root, relative, managed, 0o500);
  assert.equal(sha256(fs.readFileSync(executable)), HELPER_DIGEST);
  return executable;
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
    [runner, "install"], [runner, "install", "--candidate", "../escape", "--manifest-sha256", "a".repeat(64)], [runner, "install", "--candidate", app], [runner, "release"],
    [runner, "install-local", "--unknown"], [runner, "install-local", "--project-search-roots"], [runner, "install-local", "--yes", "--yes"],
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
    assert.match(result.stderr, /Usage: \.\/run|isolated fixtures|Expected (?:smoke|install)/u);
    assert.equal(fs.existsSync(sentinel), false, path.basename(executable));
    assert.equal(fs.readFileSync(path.join(app, "proof"), "utf8"), "previous-candidate");
    assert.equal(fs.existsSync(path.join(directory, "config")), false);
    assert.equal(fs.existsSync(path.join(directory, "Library")), false);
  }
});

test("Packaging relocates the monitor, Hook/CoW and packaging modules to an isolated runtime without Python", (t) => {
  const root = fixture(t);
  for (const relative of [
    "config/runtime.json", "package.json", "scripts/strict_json.mjs",
    "scripts/packaging/grok-build-vsix.mjs", "scripts/packaging/runtime-app-integrity.mjs",
    "adapters/grok-build/package.json", "adapters/grok-build/hooks/workspace-wake.mjs", "adapters/grok-build/conversation-metadata.mjs",
    "packages/platform/package.json",
    "tests/fixtures/relocated-product.mjs",
  ]) relativeCopy(root, relative);
  for (const directory of ["packages/platform/src/macos", "packages/platform/src/shared"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, directory), { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:mjs|js)$/u.test(entry.name)) relativeCopy(root, path.join(directory, entry.name));
    }
  }
  fs.cpSync(path.join(ROOT, "packages/shared/dist"), path.join(root, "packages/shared/dist"), { recursive: true });
  relativeCopy(root, "packages/shared/package.json");
  fs.cpSync(path.join(root, "packages/shared"), path.join(root, "node_modules/@coding-lights/shared"), { recursive: true });
  writeWorkspaceForwarder(root, "packages/platform", path.join(root, "node_modules/@coding-lights/platform"));
  writeWorkspaceForwarder(root, "adapters/grok-build", path.join(root, "node_modules/@coding-lights/grok-build"));
  const helper = ownedHelper(root, HELPER_RELATIVE);
  const runtime = JSON.parse(fs.readFileSync(path.join(root, "config/runtime.json"), "utf8"));
  const binary = relativeCopy(root, "bin/node", process.execPath, 0o500);
  assert.ok(Number(process.versions.node.split(".")[0]) >= 24);
  assert.equal(Object.hasOwn(runtime.runtimes, "python"), false);
  assert.equal(fs.existsSync(path.join(root, ".toolchain/release-python")), false);

  const fakePath = path.join(root, "reject-py");
  fs.mkdirSync(fakePath);
  const sentinel = path.join(root, "unexpected-python");
  for (const name of ["python", "python3", "python3.13", "conda", "micromamba"]) {
    fs.writeFileSync(path.join(fakePath, name), `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 98\n`, { mode: 0o700 });
  }
  const result = spawnSync(binary, ["tests/fixtures/relocated-product.mjs"], {
    cwd: root, env: {
      PATH: fakePath, HOME: root, TMPDIR: root, TZ: "UTC0",
      CODING_LIGHT_PS_BIN: "/bin/ps",
      CODING_LIGHT_NATIVE_HELPER: helper, CODING_LIGHT_NATIVE_HELPER_SHA256: HELPER_DIGEST,
    },
    encoding: "utf8", timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "Relocated monitor, native Hook and CoW verified");
  assert.equal(fs.existsSync(sentinel), false);
  assert.equal(fs.existsSync(path.join(root, ".toolchain")), false);
});
