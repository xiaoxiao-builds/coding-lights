import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import {
  buildGrokBuildVsix,
  buildGrokBuildVsixBytes,
  createGrokBuildInstallPlan,
  GROK_BUILD_EXTENSION_ID,
  grokBuildRestartRequired,
  inspectGrokBuildVsix,
  parseGrokBuildCliVersion,
  readGrokBuildVsix,
  verifyGrokBuildInstallReceipt,
  verifyGrokBuildPreActivation,
} from "../../scripts/packaging/grok-build-vsix.mjs";

const PACKAGE = "extension/package.json";
const CHECKOUT = fileURLToPath(new URL("../../", import.meta.url));
const EXTENSION = "extension/adapters/grok-build/workspace-extension/extension.cjs";
const SOURCES = [
  PACKAGE,
  EXTENSION,
  "extension/adapters/grok-build/workspace-extension/workspace-reporter.mjs",
  "extension/packages/platform/src/shared/daemon-loopback.mjs",
  "extension/packages/platform/src/shared/project-identity.mjs",
];
const CANDIDATE_PATH = path.resolve("fixture", "runtime", "candidate.vsix");
const BASELINE_PATH = path.resolve("fixture", "runtime", "old.vsix");
const manifest = {
  version: "0.1.0", publisher: "coding-lights", name: "coding-lights-workspace",
  displayName: "Coding Lights & 门", description: "Only workspace <presence>.",
  main: "./adapters/grok-build/workspace-extension/extension.cjs", engines: { vscode: "^1.85.0" },
};
const sourceFiles = (text = "old") => new Map(SOURCES.map((name, index) => [name,
  Buffer.from(name === PACKAGE ? JSON.stringify(manifest, null, 2) : "fixture-" + text + ":" + index + "\n"),
]));

function zipEntries(bytes) {
  const entries = [];
  let offset = 0;
  do {
    const nameLength = bytes.readUInt16LE(offset + 26);
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const dataStart = offset + 30 + nameLength;
    const name = bytes.toString("ascii", offset + 30, dataStart);
    entries.push([name, inflateRawSync(bytes.subarray(dataStart, dataStart + compressedSize))]);
    offset = dataStart + compressedSize;
  } while (bytes.readUInt32LE(offset) === 0x04034b50);
  return entries;
}

// Repack attacks with internally valid CRCs and offsets so a failure cannot be
// attributed to accidental structural corruption of the fixture.
function fixtureZip(entries, level = 6, extraCompressedBytes = null) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const [filename, content] of [...entries].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const name = Buffer.from(filename);
    const stream = deflateRawSync(content, { level });
    const compressed = filename === extraCompressedBytes ? Buffer.concat([stream, Buffer.from("ignored")]) : stream;
    const body = Buffer.alloc(30);
    body.writeUInt32LE(0x04034b50);
    body.writeUInt16LE(20, 4);
    body.writeUInt16LE(8, 8);
    body.writeUInt16LE(33, 12);
    body.writeUInt32LE(crc32(content), 14);
    body.writeUInt32LE(compressed.length, 18);
    body.writeUInt32LE(content.length, 22);
    body.writeUInt16LE(name.length, 26);
    locals.push(body, name, compressed);

    const descriptor = Buffer.alloc(46);
    descriptor.writeUInt32LE(0x02014b50);
    descriptor.writeUInt16LE(0x0314, 4);
    body.copy(descriptor, 6, 4);
    descriptor.writeUInt32LE(0x81a40000, 38);
    descriptor.writeUInt32LE(offset, 42);
    directory.push(descriptor, name);
    offset += body.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.reduce((sum, entry) => sum + entry.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

function installedFiles(bytes, metadata = false) {
  const managed = new Map(zipEntries(bytes).filter(([entry]) => SOURCES.includes(entry)));
  if (metadata) {
    const pkg = JSON.parse(managed.get(PACKAGE));
    pkg.__metadata = { fixture: null, installedTimestamp: 5000 };
    managed.set(PACKAGE, Buffer.from(JSON.stringify(pkg, null, 2)));
  }
  return managed;
}

test("Cursor uses one deterministic seven-entry VSIX and preserves semantic identity across compression", () => {
  const archive = buildGrokBuildVsixBytes(sourceFiles());
  const same = buildGrokBuildVsixBytes(new Map([...sourceFiles()].reverse()));
  const changed = buildGrokBuildVsixBytes(sourceFiles("new"));
  assert.deepEqual(archive, same);
  const identity = inspectGrokBuildVsix(archive);
  // Golden digest from independent semantic-v2 field framing and canonical fixtures.
  assert.equal(identity.contentSha256, "c839860c0342be962732da59534bfd39137c912bc8454cac5d297bf9802e7b41");
  assert.equal(identity.version, `0.1.0-cl.${identity.contentSha256.slice(0, 16)}`);
  assert.equal(identity.watcherLease, `grok-build-workspace-${identity.contentSha256}`);
  assert.notEqual(inspectGrokBuildVsix(changed).contentSha256, identity.contentSha256);
  const members = new Map(zipEntries(archive));
  assert.deepEqual([...members.keys()], ["[Content_Types].xml", "extension.vsixmanifest", ...SOURCES].sort());
  assert.match(members.get("extension.vsixmanifest").toString(), /Coding Lights &amp; 门/u);
  assert.match(members.get("extension.vsixmanifest").toString(), /Only workspace &lt;presence&gt;\./u);
  assert.equal(JSON.parse(members.get(PACKAGE)).codingLightsContentSha256, identity.contentSha256);
  const differentCompression = inspectGrokBuildVsix(fixtureZip([...members], 0));
  assert.equal(differentCompression.contentSha256, identity.contentSha256);
  assert.notEqual(differentCompression.vsixSha256, identity.vsixSha256);
});

test("Cursor VSIX rejects missing, extra, duplicate, traversal, nonregular, forged and truncated entries", () => {
  const archive = buildGrokBuildVsixBytes(sourceFiles());
  const members = zipEntries(archive);
  const wrongMain = JSON.stringify({ ...manifest, main: "./missing.cjs" });
  assert.throws(() => buildGrokBuildVsixBytes(new Map(sourceFiles()).set(PACKAGE, Buffer.from(wrongMain))), /package identity/u);
  const forgeries = [
    ["missing member", fixtureZip(members.filter(([name]) => name !== EXTENSION))],
    ["unexpected member", fixtureZip([...members, ["extension/extra.js", Buffer.from("extra")]])],
    ["duplicate member", fixtureZip([...members, members.find(([name]) => name === EXTENSION)])],
    ["traversal", fixtureZip(members.map(([name, bytes]) => name === EXTENSION ? ["extension/../x.js", bytes] : [name, bytes]))],
    ["body with recomputed CRC", fixtureZip(members.map(([name, bytes]) => name === EXTENSION
      ? [name, Buffer.from("forged extension")] : [name, bytes]))],
    ["forged content types", fixtureZip(members.map(([name, bytes]) => name === "[Content_Types].xml"
      ? [name, Buffer.from("<unmanaged />")] : [name, bytes]))],
    ["trailing deflate bytes", fixtureZip(members, 6, EXTENSION)],
    ["truncated directory", archive.subarray(0, -1)],
    ["trailing payload", Buffer.concat([archive, Buffer.from("x")])],
  ];
  const symlink = Buffer.from(archive);
  const eocd = symlink.length - 22;
  const directoryStart = symlink.readUInt32LE(eocd + 16);
  symlink.writeUInt32LE(0xa1ff0000, directoryStart + 38);
  forgeries.push(["symlink member", symlink]);
  for (const [label, forged] of forgeries) assert.throws(() => inspectGrokBuildVsix(forged), /Grok Build VSIX/u, label);
});

test("Cursor planning and pre-activation are bound to CLI, exact baseline, archive bytes and markers", () => {
  const baselineBytes = buildGrokBuildVsixBytes(sourceFiles());
  const candidateBytes = buildGrokBuildVsixBytes(sourceFiles("new"));
  const baseline = inspectGrokBuildVsix(baselineBytes);
  const candidate = inspectGrokBuildVsix(candidateBytes);
  const installedVersion = parseGrokBuildCliVersion({
    exitCode: 0, stdout: `unrelated.publisher@1.0.0\r\n${GROK_BUILD_EXTENSION_ID.toUpperCase()}@${baseline.version}\r\n`,
  });
  assert.equal(installedVersion, baseline.version);
  assert.throws(() => parseGrokBuildCliVersion({ exitCode: 1, stdout: "" }), /CLI listing/u);
  assert.throws(() => parseGrokBuildCliVersion({ exitCode: 0, stdout: GROK_BUILD_EXTENSION_ID }), /ambiguous/u);
  assert.throws(() => parseGrokBuildCliVersion({ exitCode: 0,
    stdout: `${GROK_BUILD_EXTENSION_ID}@${baseline.version}\n${GROK_BUILD_EXTENSION_ID}@${baseline.version}\n`,
  }), /ambiguous/u);
  const baselineFiles = installedFiles(baselineBytes, true);
  const inputs = { candidatePath: CANDIDATE_PATH, candidateBytes, baselinePath: BASELINE_PATH,
    baselineBytes, installedVersion, installedFiles: baselineFiles };
  const plan = createGrokBuildInstallPlan(inputs);
  assert.deepEqual([plan.before_version, plan.before_content_sha256, plan.before_vsix_sha256],
    [baseline.version, baseline.contentSha256, baseline.vsixSha256]);
  assert.deepEqual([plan.desired_version, plan.desired_content_sha256, plan.desired_vsix_sha256],
    [candidate.version, candidate.contentSha256, candidate.vsixSha256]);
  assert.equal(grokBuildRestartRequired(plan), true);
  assert.equal(grokBuildRestartRequired(createGrokBuildInstallPlan({ ...inputs, candidateBytes: baselineBytes })), false);
  assert.throws(() => createGrokBuildInstallPlan({ ...inputs, baselineBytes: undefined }), /baseline VSIX/u);
  assert.throws(() => createGrokBuildInstallPlan({ ...inputs, installedVersion: candidate.version }), /CLI version/u);
  assert.throws(() => createGrokBuildInstallPlan({ ...inputs, installedFiles: installedFiles(candidateBytes) }), /installed bytes|installed package/u);
  assert.throws(() => createGrokBuildInstallPlan({ ...inputs, installedVersion: null }), /absence is unproven/u);
  const fresh = createGrokBuildInstallPlan({ candidatePath: CANDIDATE_PATH, candidateBytes, installedVersion: null });
  assert.equal(fresh.baseline_vsix, null);

  const observed = { plan, vsixBytes: candidateBytes, baselineBytes, installedVersion,
    installedFiles: baselineFiles, attempted: false, committed: false };
  assert.deepEqual(verifyGrokBuildPreActivation(observed), candidate);
  assert.throws(() => verifyGrokBuildPreActivation({ ...observed, attempted: true }), /preserved/u);
  assert.throws(() => verifyGrokBuildPreActivation({ ...observed, committed: true }), /preserved/u);
  assert.throws(() => verifyGrokBuildPreActivation({ ...observed, installedVersion: null }), /CLI state changed/u);
  assert.throws(() => verifyGrokBuildPreActivation({ ...observed, baselineBytes: fixtureZip(zipEntries(baselineBytes), 0) }),
    /differ from the installation plan/u);
  assert.throws(() => verifyGrokBuildPreActivation({ ...observed, vsixBytes: fixtureZip(zipEntries(candidateBytes), 0) }),
    /differ from the installation plan/u);
});

test("Cursor receipt validates the shipped VSIX and installed bytes after successful CLI activation", () => {
  const vsixBytes = buildGrokBuildVsixBytes(sourceFiles());
  const identity = inspectGrokBuildVsix(vsixBytes);
  const plan = createGrokBuildInstallPlan({ candidatePath: CANDIDATE_PATH, candidateBytes: vsixBytes, installedVersion: null });
  const observation = { plan, vsixBytes, cliExitCode: 0, installedVersion: identity.version,
    installedFiles: installedFiles(vsixBytes, true) };
  assert.deepEqual(verifyGrokBuildInstallReceipt(observation), identity);
  assert.throws(() => verifyGrokBuildInstallReceipt({ ...observation, cliExitCode: 1 }), /CLI did not confirm/u);
  assert.throws(() => verifyGrokBuildInstallReceipt({ ...observation, installedVersion: "0.0.1" }), /CLI did not confirm/u);
  const missing = new Map(observation.installedFiles);
  missing.delete(EXTENSION);
  assert.throws(() => verifyGrokBuildInstallReceipt({ ...observation, installedFiles: missing }), /file list/u);
  const extra = new Map(observation.installedFiles).set("extension/unrecognized", Buffer.alloc(0));
  assert.throws(() => verifyGrokBuildInstallReceipt({ ...observation, installedFiles: extra }), /file list/u);
  const modified = new Map(observation.installedFiles).set(EXTENSION, Buffer.from("tampered"));
  assert.throws(() => verifyGrokBuildInstallReceipt({ ...observation, installedFiles: modified }), /installed bytes differ/u);
  const forged = JSON.parse(observation.installedFiles.get(PACKAGE));
  forged.main = "./forged.cjs";
  const forgedFiles = new Map(observation.installedFiles).set(PACKAGE, Buffer.from(JSON.stringify(forged)));
  assert.throws(() => verifyGrokBuildInstallReceipt({ ...observation, installedFiles: forgedFiles }), /installed package differs/u);
  const badMainEntries = zipEntries(vsixBytes).map(([name, bytes]) => name === PACKAGE
    ? [name, Buffer.from(JSON.stringify({ ...JSON.parse(bytes), main: "./missing.cjs" }))]
    : [name, bytes]);
  assert.throws(() => inspectGrokBuildVsix(fixtureZip(badMainEntries)), /package identity/u);
  const duplicated = '{"version":"0.0.0",' + observation.installedFiles.get(PACKAGE).subarray(1).toString();
  const duplicateFiles = new Map(observation.installedFiles).set(PACKAGE, Buffer.from(duplicated));
  assert.throws(() => verifyGrokBuildInstallReceipt({ ...observation, installedFiles: duplicateFiles }), /JSON is invalid/u);
});

test("Cursor VSIX staging stays in an owned fixture tree and cannot overwrite or read through a link", {
  skip: typeof process.geteuid !== "function",
}, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "lights-grok-build-vsix-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, bytes] of sourceFiles()) {
    const relative = name === PACKAGE ? "adapters/grok-build/workspace-extension/package.json" : name.slice("extension/".length);
    const filename = path.join(root, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, bytes);
  }
  const outputFile = path.join(root, "fixture.vsix");
  const identity = await buildGrokBuildVsix({ sourceRoot: root, outputFile });
  assert.deepEqual(await readGrokBuildVsix(outputFile), identity);
  assert.deepEqual(await readFile(outputFile), buildGrokBuildVsixBytes(sourceFiles()));
  const info = await stat(outputFile);
  assert.equal(info.mode & 0o777, 0o444);
  assert.equal(info.nlink, 1);
  await assert.rejects(() => buildGrokBuildVsix({ sourceRoot: root, outputFile }), { code: "EEXIST" });
  const writable = path.join(root, "shared-output");
  await mkdir(writable);
  await chmod(writable, 0o777);
  await assert.rejects(() => buildGrokBuildVsix({ sourceRoot: root, outputFile: path.join(writable, "invalid.vsix") }),
    /directory is unsafe/u);
  const nested = path.join(writable, "private-child");
  await mkdir(nested, { mode: 0o700 });
  await assert.rejects(() => buildGrokBuildVsix({ sourceRoot: root, outputFile: path.join(nested, "invalid.vsix") }),
    /directory is unsafe/u);
  const outputAlias = path.join(root, "output-alias");
  await symlink(nested, outputAlias);
  await assert.rejects(() => buildGrokBuildVsix({ sourceRoot: root, outputFile: path.join(outputAlias, "alias.vsix") }),
    /directory must be physical/u);
  const archiveLink = path.join(root, "alias.vsix");
  await symlink(outputFile, archiveLink);
  await assert.rejects(() => readGrokBuildVsix(archiveLink), /physical absolute file/u);
  const extensionSource = path.join(root, EXTENSION.slice("extension/".length));
  await rm(extensionSource);
  await symlink(outputFile, extensionSource);
  await assert.rejects(() => buildGrokBuildVsix({ sourceRoot: root, outputFile: path.join(root, "second.vsix") }),
    /physical absolute file/u);
});

test("the real checkout VSIX activates and reports from a directory without the checkout", {
  skip: typeof process.geteuid !== "function",
}, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "lights-grok-build-activate-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = path.join(root, "sealed.vsix");
  const identity = await buildGrokBuildVsix({ sourceRoot: await realpath(CHECKOUT), outputFile: archive });
  const installed = path.join(root, "installed");
  for (const [name, bytes] of zipEntries(await readFile(archive))) {
    const destination = path.join(installed, name);
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, bytes, { flag: "wx" });
  }

  // VS Code supplies this external module in production. The temporary stub
  // deliberately exposes no vendor settings, account or session interfaces.
  const vscode = path.join(root, "node_modules", "vscode");
  await mkdir(vscode, { recursive: true, mode: 0o700 });
  await writeFile(path.join(vscode, "index.js"), `
    module.exports = {
      env: {sessionId: "isolated-vsix-window"},
      workspace: {workspaceFolders: [], onDidChangeWorkspaceFolders: () => ({dispose() {}})}
    };
  `, { flag: "wx" });
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(home, { mode: 0o700 });
  await mkdir(workspace, { mode: 0o700 });

  const result = spawnSync(process.execPath, ["--input-type=module", "-e", String.raw`
    import assert from "node:assert/strict";
    import { readFile } from "node:fs/promises";
    import { createRequire } from "node:module";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const [installed, workspace, contentIdentity] = process.argv.slice(1);
    const extensionPath = path.join(installed, "extension");
    const pkg = JSON.parse(await readFile(path.join(extensionPath, "package.json"), "utf8"));
    assert.equal(pkg.codingLightsContentSha256, contentIdentity);
    const require = createRequire(import.meta.url);
    const entry = path.join(extensionPath, pkg.main);
    const extension = require(entry);
    const context = {extension: {packageJSON: pkg}, subscriptions: []};
    await extension.activate(context);
    assert.equal(context.subscriptions.length, 2);
    await extension.deactivate();

    const reporterPath = path.join(path.dirname(entry), "workspace-reporter.mjs");
    const { GrokBuildWorkspaceReporter } = await import(pathToFileURL(reporterPath));
    const lease = "grok-build-workspace-" + contentIdentity;
    const calls = [];
    const reporter = new GrokBuildWorkspaceReporter({
      contentIdentity, windowId: "isolated-vsix-window", platform: "darwin",
      tokenCache: {get: () => "synthetic-testing-token", invalidate() { throw new Error("unexpected retry"); }},
      fetchImpl: async (url, request) => {
        assert.equal(request.headers.Authorization, "Bearer synthetic-testing-token");
        const pathname = new URL(url).pathname;
        if (pathname === "/event") {
          const event = JSON.parse(request.body);
          assert.equal(event.cwd, workspace);
          assert.equal(event.source, "grok_build_workspace_watcher");
          calls.push([pathname, event.status]);
        } else {
          assert.equal(pathname, "/projects");
          assert.equal(request.headers["X-Coding-Lights-Watcher-Lease"], lease);
          calls.push([pathname, request.method]);
        }
        return {ok: true, status: 200, json: async () => ({ok: true, watcher_leases: [lease]})};
      },
    });
    assert.equal((await reporter.sync([workspace])).leaseReported, true);
    assert.equal((await reporter.shutdown()).delivered, true);
    assert.deepEqual(calls, [["/event", "idle"], ["/projects", "GET"], ["/event", "inactive"]]);
    process.stdout.write("relocated Cursor VSIX fixture verified\n");
  `,
  installed, workspace, identity.contentSha256], {
    cwd: root, env: { HOME: home, PATH: "", TMPDIR: root }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "relocated Cursor VSIX fixture verified\n");
});
