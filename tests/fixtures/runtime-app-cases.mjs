import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CONNECT_PATH,
  DATABASE_READER_PATH,
  fingerprintArtifactTree,
  HELPER_BINDING_PATH,
  HELPER_PATH,
  RUNTIME_BINARIES,
  RUNTIME_SUBTREE,
  verifyRuntimeAppIntegrity,
} from "../../scripts/packaging/runtime-app-integrity.mjs";

const SOURCE_ID = "dev.coding-lights.source";
const PLATFORM = "darwin-arm64";
const EXECUTABLE = "coding-lights";
const REQUIREMENT = 'identifier "dev.coding-lights.source"';
const PURPOSE = "用于跳转到你主动点击的 Terminal 或 iTerm 对话标签页。";
const HELPER_BYTES = Buffer.from("synthetic native-helper binary");
const READER_BYTES = Buffer.from("synthetic database-reader binary");
const CONNECT_BYTES = Buffer.from("synthetic connect binary");
const DOC_BYTES = Buffer.from("synthetic reference file\n");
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

async function fixture(t) {
  const root = await privateRoot();
  const appRoot = path.join(root, "Coding Lights.app");
  const runtimeRoot = path.join(appRoot, "Contents/Resources/runtime");
  const appExecutable = path.join(appRoot, "Contents", "MacOS", EXECUTABLE);
  const plist = path.join(appRoot, "Contents", "Info.plist");
  const font = path.join(appRoot, "Contents", "Resources", "licenses", "fonts", "BUNDLED-FONTS-OFL-1.1.txt");
  const metadata = {
    identifier: SOURCE_ID, version: "0.1.0", buildVersion: "1", platform: PLATFORM,
    executable: EXECUTABLE, appleEventsPurpose: PURPOSE,
  };
  const directories = [
    appRoot, path.join(appRoot, "Contents"), path.dirname(appExecutable),
    path.join(appRoot, "Contents", "Resources"), path.join(appRoot, "Contents", "Resources", "licenses"),
    path.dirname(font), runtimeRoot, path.join(runtimeRoot, "config"),
  ];
  t.after(async () => {
    for (const dir of directories) await chmod(dir, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  for (const dir of directories) await mkdir(dir, { mode: 0o700 });
  await writeFile(plist, JSON.stringify(metadata), { mode: 0o400 });
  await writeFile(appExecutable, "synthetic executable bytes", { mode: 0o500 });
  await copyFile(FONT_NOTICE, font);
  await chmod(font, 0o400);

  const filesToWrite = [
    [HELPER_PATH, HELPER_BYTES, 0o500],
    [HELPER_BINDING_PATH, Buffer.from(sha256(HELPER_BYTES) + "\n"), 0o400],
    [DATABASE_READER_PATH, READER_BYTES, 0o500],
    [CONNECT_PATH, CONNECT_BYTES, 0o500],
    ["examples/hardware/indicator.mjs", DOC_BYTES, 0o400],
    ["docs/HARDWARE.md", DOC_BYTES, 0o400],
    ["docs/CONNECT.md", DOC_BYTES, 0o400],
    ["skills/coding-lights-platform-parity/references/connector.example.json", DOC_BYTES, 0o400],
  ];
  for (const [relative, data, mode] of filesToWrite) {
    const target = path.join(runtimeRoot, relative);
    let parent = runtimeRoot;
    for (const component of path.dirname(relative).split("/").filter((part) => part !== ".")) {
      parent = path.join(parent, component);
      if (!directories.includes(parent)) {
        await mkdir(parent, { mode: 0o700 });
        directories.push(parent);
      }
    }
    await writeFile(target, data, { mode });
  }
  const buildApp = await fingerprintArtifactTree(appRoot, { requireSealed: false });
  for (const dir of directories.toReversed()) await chmod(dir, 0o500);
  const expected = {
    runtime: {
      platform: PLATFORM,
      helperSha256: sha256(HELPER_BYTES),
      databaseReaderSha256: sha256(READER_BYTES),
      connectSha256: sha256(CONNECT_BYTES),
    },
    app: {
      treeSha256: buildApp.sha256,
      variant: "source",
      version: "0.1.0",
      buildVersion: "1",
      executable: EXECUTABLE,
      signatureRequirement: REQUIREMENT,
    },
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
    root,
    runtimeRoot,
    appRoot,
    appExecutable,
    binding: path.join(runtimeRoot, HELPER_BINDING_PATH),
    plist,
    font,
    expected,
    probes,
    observeApp,
    verify(overrides = {}) {
      return verifyRuntimeAppIntegrity({ appRoot, expected, observeApp, ...overrides });
    },
  };
}

test("Packaging attests a zero-Node sealed runtime and App against independent build evidence and a trusted signature probe", async (t) => {
  const staged = await fixture(t);
  const observed = await staged.verify();
  assert.equal(observed.helperSha256, staged.expected.runtime.helperSha256);
  assert.equal(observed.databaseReaderSha256, staged.expected.runtime.databaseReaderSha256);
  assert.equal(observed.connectSha256, staged.expected.runtime.connectSha256);
  assert.equal(observed.appTreeSha256, staged.expected.app.treeSha256);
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
      const config = path.dirname(staged.binding);
      await chmod(config, 0o700);
      const fixtureExtra = path.join(config, "extra.json");
      if (scenario === "missing") await rm(staged.binding);
      if (scenario === "extra") await writeFile(fixtureExtra, "extra", { mode: 0o400 });
      if (scenario === "changed" || scenario === "writable") {
        await chmod(staged.binding, 0o600);
        if (scenario === "changed") {
          await writeFile(staged.binding, "0".repeat(64) + "\n");
          await chmod(staged.binding, 0o400);
        }
      }
      if (scenario === "hardlink") await link(staged.binding, fixtureExtra);
      if (scenario === "softlink") await symlink(staged.plist, fixtureExtra);
      await chmod(config, 0o500);
      await assert.rejects(staged.verify(), /content closure|writable|linked/u);
      assert.equal(staged.probes.length, 0);
    });
  }
});

test("Packaging rejects matching tree digests with inconsistent binary expectations, App identity or signature", async (t) => {
  const staged = await fixture(t);
  const expected = staged.expected;
  await assert.rejects(staged.verify({ expected: {
    ...expected, runtime: { ...expected.runtime, nodeVersion: "24.18.0" },
  } }), /trusted runtime expectation is invalid/u);
  await assert.rejects(staged.verify({ expected: {
    ...expected, runtime: { ...expected.runtime, databaseReaderSha256: "0".repeat(64) },
  } }), /database-reader digest does not match/u);
  await assert.rejects(staged.verify({ expected: {
    ...expected, runtime: { ...expected.runtime, connectSha256: "0".repeat(64) },
  } }), /connect digest does not match/u);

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

test("Packaging rejects retired Python and retired Node.js artifacts even when the content digest matches", async (t) => {
  for (const [relative, pattern] of [
    ["bin/python3.13", /retired release Python artifact/u],
    ["bin/node", /retired Node\.js runtime artifact/u],
    ["node_modules/fastify/package.json", /retired Node\.js runtime artifact/u],
    ["packages/daemon/dist/server.js", /retired Node\.js runtime artifact/u],
    ["licenses/node-LICENSE", /retired Node\.js runtime artifact/u],
    ["config/runtime.json", /retired Node\.js runtime artifact/u],
  ]) {
    const staged = await fixture(t);
    const full = path.join(staged.runtimeRoot, relative);
    const relDirs = path.dirname(relative).split("/").filter((p) => p !== ".");
    const touchedDirs = [staged.runtimeRoot];
    await chmod(staged.runtimeRoot, 0o700);
    let cursor = staged.runtimeRoot;
    for (const seg of relDirs) {
      cursor = path.join(cursor, seg);
      await mkdir(cursor, { recursive: true, mode: 0o700 });
      await chmod(cursor, 0o700);
      touchedDirs.push(cursor);
    }
    await writeFile(full, "retired artifact", { mode: relative.startsWith("bin/") ? 0o500 : 0o400 });
    for (const dir of touchedDirs.toReversed()) await chmod(dir, 0o500);
    const tree = await fingerprintArtifactTree(staged.appRoot);
    await assert.rejects(staged.verify({
      expected: { ...staged.expected, app: { ...staged.expected.app, treeSha256: tree.sha256 } },
    }), pattern, relative);
    for (const dir of touchedDirs) await chmod(dir, 0o700);
  }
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

test("Packaging enforces strict public DMG permissions separately from private sealed installs", async (t) => {
  const staged = await fixture(t);
  await assert.rejects(staged.verify({ publicBundle: true }), /public bundle directory must be mode 0755/u);

  const pinnedExecutables = new Set(RUNTIME_BINARIES.map(name => `${RUNTIME_SUBTREE}/${name}`));
  const pinnedBinding = `${RUNTIME_SUBTREE}/${HELPER_BINDING_PATH}`;
  async function applyPublicModes(dir, rel = "") {
    await chmod(dir, 0o755);
    for (const child of await readdir(dir)) {
      const full = path.join(dir, child);
      const nextRel = rel ? `${rel}/${child}` : child;
      const stat = await lstat(full);
      if (stat.isDirectory()) {
        await applyPublicModes(full, nextRel);
      } else if (pinnedExecutables.has(nextRel)) {
        await chmod(full, 0o555);
      } else if (nextRel === pinnedBinding) {
        await chmod(full, 0o444);
      } else {
        await chmod(full, (stat.mode & 0o111) !== 0 ? 0o755 : 0o644);
      }
    }
  }
  await applyPublicModes(staged.appRoot);
  const publicExpected = {
    ...staged.expected,
    app: { ...staged.expected.app, treeSha256: (await fingerprintArtifactTree(staged.appRoot, { requireSealed: false })).sha256 },
  };
  const verified = await staged.verify({ expected: publicExpected, publicBundle: true });
  assert.equal(verified.appTreeSha256, publicExpected.app.treeSha256);
  // Private sealed verification must still fail closed on a public bundle.
  await assert.rejects(staged.verify({ expected: publicExpected }), /artifact is writable/u);

  // Writable runtime binaries or helper binding must be rejected for public bundles.
  for (const bin of RUNTIME_BINARIES) {
    const file = path.join(staged.runtimeRoot, bin);
    await chmod(file, 0o755);
    await assert.rejects(staged.verify({ expected: publicExpected, publicBundle: true }), /runtime binary must be mode 0555/u);
    await chmod(file, 0o555);
  }

  const bindingFile = path.join(staged.runtimeRoot, HELPER_BINDING_PATH);
  await chmod(bindingFile, 0o644);
  await assert.rejects(staged.verify({ expected: publicExpected, publicBundle: true }), /native helper binding must be mode 0444/u);
  await chmod(bindingFile, 0o444);

  // Private-only regular files and read-only or group-writable dirs must be rejected.
  await chmod(staged.plist, 0o600);
  const privatePlistExpected = {
    ...publicExpected,
    app: { ...publicExpected.app, treeSha256: (await fingerprintArtifactTree(staged.appRoot, { requireSealed: false })).sha256 },
  };
  await assert.rejects(staged.verify({ expected: privatePlistExpected, publicBundle: true }), /unexpected permissions/u);
  await chmod(staged.plist, 0o644);

  await chmod(staged.runtimeRoot, 0o555);
  await assert.rejects(staged.verify({ expected: publicExpected, publicBundle: true }), /directory must be mode 0755/u);
  await chmod(staged.runtimeRoot, 0o775);
  await assert.rejects(staged.verify({ expected: publicExpected, publicBundle: true }), /unsafe permissions/u);
  await chmod(staged.runtimeRoot, 0o755);
});
