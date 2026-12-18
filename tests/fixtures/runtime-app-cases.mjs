import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, copyFile, link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  fingerprintArtifactTree,
  readOwnedRuntimeConfig,
  verifyRuntimeAppIntegrity,
} from "../../scripts/packaging/runtime-app-integrity.mjs";

const SOURCE_ID = "dev.coding-lights.source";
const PLATFORM = "darwin-arm64";
const EXECUTABLE = "coding-lights";
const REQUIREMENT = 'identifier "dev.coding-lights.source"';
const PURPOSE = "用于跳转到你主动点击的 Terminal 或 iTerm 对话标签页。";
const NODE = Buffer.from("synthetic locked Node executable");
const FONT_NOTICE = new URL(
  "../../apps/desktop/src-tauri/resources/licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt", import.meta.url,
);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function privateRoot() {
  const created = await mkdtemp(path.join(os.tmpdir(), "coding-lights-artifact-"));
  const root = await realpath(created);
  await chmod(root, 0o700);
  return root;
}

function runtimeContract(overrides = {}) {
  return Buffer.from(JSON.stringify({
    platforms: [PLATFORM, "windows-x86_64"],
    runtimes: { node: {
      version: "24.18.0",
      abi: "137",
      archives: { [PLATFORM]: {
        executable: "bin/node",
        installed_executable_sha256: sha256(NODE),
        installed_executable_size: NODE.length,
        ...overrides.archive,
      } },
      ...overrides.node,
    } },
  }));
}

async function fixture(t) {
  const root = await privateRoot();
  const appRoot = path.join(root, "Coding Lights.app");
  const runtimeRoot = path.join(appRoot, "Contents/Resources/runtime");
  const appExecutable = path.join(appRoot, "Contents", "MacOS", EXECUTABLE);
  const contract = path.join(runtimeRoot, "config", "runtime.json");
  const plist = path.join(appRoot, "Contents", "Info.plist");
  const font = path.join(appRoot, "Contents", "Resources", "licenses", "fonts", "BUNDLED-FONTS-OFL-1.1.txt");
  const metadata = {
    identifier: SOURCE_ID, version: "0.1.0", buildVersion: "1", platform: PLATFORM,
    executable: EXECUTABLE, appleEventsPurpose: PURPOSE,
  };
  const directories = [
    appRoot, path.join(appRoot, "Contents"), path.dirname(appExecutable),
    path.join(appRoot, "Contents", "Resources"), path.join(appRoot, "Contents", "Resources", "licenses"),
    path.dirname(font), runtimeRoot, path.join(runtimeRoot, "config"), path.join(runtimeRoot, "bin"),
  ];
  t.after(async () => {
    for (const dir of directories) await chmod(dir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  for (const dir of directories) await mkdir(dir, { mode: 0o700 });
  await writeFile(contract, runtimeContract(), { mode: 0o400 });
  await writeFile(path.join(runtimeRoot, "bin", "node"), NODE, { mode: 0o500 });
  await writeFile(plist, JSON.stringify(metadata), { mode: 0o400 });
  await writeFile(appExecutable, "synthetic executable bytes", { mode: 0o500 });
  await copyFile(FONT_NOTICE, font);
  await chmod(font, 0o400);

  const helper = "native-helper/coding-lights-native-helper";
  for (const file of [helper, "config/native-helper.sha256", "licenses/node-LICENSE", "grok-build-workspace.vsix",
    "packages/daemon/dist/server.js", "packages/platform/src/macos/monitor-supervisor.mjs",
    "adapters/codex-desktop/dist/watcher.js", "packages/platform/src/macos/grok-build-runner.mjs",
    "packages/platform/src/macos/claude-watcher.mjs",
    "node_modules/fastify/package.json"]) {
    const target = path.join(runtimeRoot, file);
    let parent = runtimeRoot;
    for (const component of path.dirname(file).split("/").filter((part) => part !== ".")) {
      parent = path.join(parent, component);
      if (!directories.includes(parent)) {
        await mkdir(parent, { mode: 0o700 });
        directories.push(parent);
      }
    }
    await writeFile(target, file.endsWith(".sha256") ? sha256(NODE) + "\n" : NODE, { mode: file === helper ? 0o500 : 0o400 });
  }
  const buildApp = await fingerprintArtifactTree(appRoot, { requireSealed: false });
  for (const dir of directories.toReversed()) await chmod(dir, 0o500);
  const expected = {
    runtime: { originalNodeSha256: sha256(NODE), signedNodeSha256: sha256(NODE), originalNodeSize: NODE.length,
      helperSha256: sha256(NODE), manifestSha256: sha256(runtimeContract()),
      platform: PLATFORM, nodeVersion: "24.18.0", nodeAbi: "137" },
    app: { treeSha256: buildApp.sha256, variant: "source",
      version: "0.1.0", buildVersion: "1", executable: EXECUTABLE, signatureRequirement: REQUIREMENT },
  };
  const probes = [];
  async function observeApp(context) {
    assert.equal(context.appRoot, appRoot);
    assert.equal(context.executablePath, appExecutable);
    assert.equal(context.signatureRequirement, REQUIREMENT);
    assert.equal(context.signal.aborted, false);
    probes.push(context);
    const parsed = JSON.parse(context.infoPlist.toString("utf8"));
    return { ...parsed, signature: { valid: true, deep: true, strict: true,
      identifier: parsed.identifier, requirement: context.signatureRequirement } };
  }

  return {
    root, runtimeRoot, appRoot, appExecutable, contract, plist, font, expected, probes, observeApp,
    verify(overrides = {}) {
      return verifyRuntimeAppIntegrity({ appRoot, expected, observeApp, ...overrides });
    },
    async replaceContract(bytes) {
      await chmod(contract, 0o600);
      await writeFile(contract, bytes);
      await chmod(contract, 0o400);
      return { ...expected, runtime: { ...expected.runtime, manifestSha256: sha256(bytes) },
        app: { ...expected.app, treeSha256: (await fingerprintArtifactTree(appRoot)).sha256 } };
    },
  };
}

test("Packaging attests a sealed runtime and App against independent build evidence and a trusted signature probe", async (t) => {
  const staged = await fixture(t);
  const observed = await staged.verify();
  assert.equal(observed.helperSha256, staged.expected.runtime.helperSha256);
  assert.equal(observed.appTreeSha256, staged.expected.app.treeSha256);
  assert.equal(observed.manifestSha256, staged.expected.runtime.manifestSha256);
  assert.equal(observed.nodeSha256, sha256(NODE));
  assert.equal(observed.bundleIdentifier, SOURCE_ID);
  assert.equal(observed.bundleVersion, "0.1.0");
  assert.match(observed.appIdentity.inode, /^\d+$/u);
  assert.equal(staged.probes.length, 1);
  await assert.rejects(staged.verify({ observeApp: undefined }), /trusted App identity and signature/u);
});

test("Packaging rejects a missing, extra, changed, writable, linked or misowned artifact before observation", async (t) => {
  for (const scenario of ["missing", "extra", "changed", "writable", "hardlink", "softlink",
    "owner", "unsafe-mode", "public-runtime", "alias", "escape"]) {
    await t.test(scenario, async (child) => {
      const staged = await fixture(child);
      if (scenario === "owner") {
        await assert.rejects(fingerprintArtifactTree(staged.appRoot, { ownerUid: process.getuid() + 1 }), /unexpected owner/u);
        return;
      }
      if (scenario === "alias") {
        const alias = path.join(staged.root, "Alias.app");
        await symlink(staged.appRoot, alias);
        await assert.rejects(staged.verify({ appRoot: alias }), /direct directory/u);
        return;
      }
      if (scenario === "escape") {
        await assert.rejects(staged.verify({ appRoot: path.join(staged.runtimeRoot, "escape.app") }),
          /ENOENT/u);
        return;
      }
      if (scenario === "unsafe-mode") {
        await chmod(staged.appExecutable, 0o522);
        await assert.rejects(staged.verify(), /unsafe permissions/u);
        assert.equal(staged.probes.length, 0);
        return;
      }
      if (scenario === "public-runtime") {
        await chmod(staged.runtimeRoot, 0o555);
        await assert.rejects(staged.verify(), /content closure/u);
        assert.equal(staged.probes.length, 0);
        return;
      }
      const config = path.dirname(staged.contract);
      await chmod(config, 0o700);
      const fixtureExtra = path.join(config, "extra.json");
      if (scenario === "missing") await rm(staged.contract);
      if (scenario === "extra") await writeFile(fixtureExtra, "extra", { mode: 0o400 });
      if (scenario === "changed" || scenario === "writable") {
        await chmod(staged.contract, 0o600);
        if (scenario === "changed") {
          await writeFile(staged.contract, runtimeContract({ node: { abi: "138" } }));
          await chmod(staged.contract, 0o400);
        }
      }
      if (scenario === "hardlink") await link(staged.contract, fixtureExtra);
      if (scenario === "softlink") await symlink(staged.plist, fixtureExtra);
      await chmod(config, 0o500);
      await assert.rejects(staged.verify(), /content closure|writable|linked/u);
      assert.equal(staged.probes.length, 0);
    });
  }
});

test("Packaging rejects matching tree digests with inconsistent manifest, Node archive, App identity or signature", async (t) => {
  const staged = await fixture(t);
  const expected = staged.expected;
  await assert.rejects(staged.verify({ expected: {
    ...expected, runtime: { ...expected.runtime, nodeAbi: "1" },
  } }), /manifest is incompatible/u);
  for (const bytes of [
    Buffer.from('{"platforms":[],"platforms":[]}'),
    Buffer.from([0xff, 0x00]),
  ]) {
    const evidence = await staged.replaceContract(bytes);
    await assert.rejects(staged.verify({ expected: evidence }), /strict UTF-8 JSON/u);
  }
  const extraField = Buffer.from(JSON.stringify({ ...JSON.parse(runtimeContract()), extra: true }));
  await assert.rejects(staged.verify({ expected: await staged.replaceContract(extraField) }), /top-level fields/u);
  const machineSpecific = runtimeContract({ node: { fixturePath: "/fixture/host-only/bin" } });
  await assert.rejects(staged.verify({ expected: await staged.replaceContract(machineSpecific) }), /machine-specific path/u);
  const wrongBinary = await staged.replaceContract(runtimeContract({ archive: { installed_executable_size: 123 } }));
  await assert.rejects(staged.verify({ expected: wrongBinary }), /differs from the locked runtime archive/u);
  await staged.replaceContract(runtimeContract());

  await assert.rejects(staged.verify({ expected: { ...expected, app: { ...expected.app, variant: "official" } } }),
    /App identity is incompatible/u);
  await assert.rejects(staged.verify({ expected: { ...expected, app: { ...expected.app, version: "0.2.0" } } }),
    /App identity is incompatible/u);
  for (const change of [
    { strict: false },
    { deep: false },
    { valid: false },
    { identifier: "fixture.other" },
    { requirement: "trusted-by-name-alone" },
  ]) {
    await assert.rejects(staged.verify({ observeApp: async (context) => {
      const observed = await staged.observeApp(context);
      return { ...observed, signature: { ...observed.signature, ...change } };
    } }), /signature does not satisfy/u);
  }
});

test("Packaging rejects retired Python even when the content digest matches independent evidence", async (t) => {
  const staged = await fixture(t);
  const contract = JSON.parse(runtimeContract());
  contract.runtimes.python = { release_runtime: {} };
  const metadata = await staged.replaceContract(Buffer.from(JSON.stringify(contract)));
  await assert.rejects(staged.verify({ expected: metadata }), /retired release Python declaration/u);
  const clean = await staged.replaceContract(runtimeContract());
  const bin = path.join(staged.runtimeRoot, "bin");
  await chmod(bin, 0o700);
  await writeFile(path.join(bin, "python3.13"), "synthetic retired executable", { mode: 0o500 });
  await chmod(bin, 0o500);
  const tree = await fingerprintArtifactTree(staged.appRoot);
  await assert.rejects(staged.verify({
    expected: { ...clean, app: { ...clean.app, treeSha256: tree.sha256 } },
  }), /retired release Python artifact/u);
});

test("Packaging rejects App inode drift or cancellation across the signature probe", async (t) => {
  const staged = await fixture(t);
  const cancel = new AbortController();
  await assert.rejects(staged.verify({ signal: cancel.signal, observeApp: async (context) => {
    cancel.abort();
    assert(context.signal.aborted);
    return new Promise(() => {});
  } }), { name: "AbortError" });

  await assert.rejects(staged.verify({ observeApp: async (context) => {
    const observed = await staged.observeApp(context);
    const dir = path.dirname(staged.appExecutable);
    await chmod(dir, 0o700);
    await rename(staged.appExecutable, path.join(dir, "before"));
    await writeFile(staged.appExecutable, "synthetic executable bytes", { mode: 0o500 });
    await rm(path.join(dir, "before"));
    await chmod(dir, 0o500);
    return observed;
  } }), /artifact identity changed/u);
});

test("Packaging reads only direct protected runtime settings with the project schema", async (t) => {
  const root = await privateRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, "runtime.json");
  const valid = '{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}';
  await writeFile(filename, valid, { mode: 0o600 });
  const config = await readOwnedRuntimeConfig(filename);
  assert.equal(config.claudeConversationMetadataAccessEnabled, true);
  await chmod(filename, 0o644);
  await assert.rejects(readOwnedRuntimeConfig(filename), /settings file is unsafe/u);
  await chmod(filename, 0o600);

  for (const raw of [
    '{"schemaVersion":1,"schemaVersion":1}',
    '{"schemaVersion":1,"unknown":{"value":"SYNTHETIC_PRIVATE"}}',
    '{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":"true"}}',
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(valid)]),
  ]) {
    await writeFile(filename, raw);
    await assert.rejects(readOwnedRuntimeConfig(filename), /settings schema is unsupported/u);
  }
  const foreign = path.join(root, "foreign.json");
  await rename(filename, foreign);
  await symlink(foreign, filename);
  await assert.rejects(readOwnedRuntimeConfig(filename), /linked/u);
  await rm(filename);
  await link(foreign, filename);
  await assert.rejects(readOwnedRuntimeConfig(filename), /linked/u);
  await rm(filename);
  await rename(foreign, filename);
  await chmod(root, 0o755);
  await assert.rejects(readOwnedRuntimeConfig(filename), /parent must be mode 0700/u);
});
