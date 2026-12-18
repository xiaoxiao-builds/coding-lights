import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { assertUniqueJsonObjectKeys } from "../strict_json.mjs";

const PRIVATE_CONFIG_MAX_BYTES = 64 * 1024;
const BUILD_MANIFEST_MAX_BYTES = 1024 * 1024;
const PLIST_MAX_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_TREE_BYTES = 4 * MAX_FILE_BYTES;
const MAX_TREE_ENTRIES = 32768;
const MAX_TREE_DEPTH = 32;
const SIGNATURE_DEADLINE_MS = 30_000;
const PORTABLE_MODE = 0o777n;
const SHA256 = /^[a-f0-9]{64}$/u;
const VERSION = /^\d+\.\d+\.\d+$/u;
const BUILD_VERSION = /^\d+(?:\.\d+){0,2}$/u;
const MACHINE_PATH = /(?:^|[=\s'"(]|file:\/\/)(?:\/[A-Za-z0-9_.~-]|~\/|\$HOME\/|\$\{HOME\}\/|[A-Za-z]:[\\/])/u;
const BUNDLE_IDENTIFIERS = Object.freeze({
  source: "dev.coding-lights.source",
  official: "com.coding-lights.desktop",
});
const APPLE_EVENTS_PURPOSE = "用于跳转到你主动点击的 Terminal 或 iTerm 对话标签页。";
export const RUNTIME_SUBTREE = "Contents/Resources/runtime";
export const HELPER_PATH = "native-helper/coding-lights-native-helper";
export const VSIX_PATH = "grok-build-workspace.vsix";
const CONTRACT_PATH = "config/runtime.json";
const NODE_PATH = "bin/node";
const PLIST_PATH = "Contents/Info.plist";
// Kept in agreement with the reviewed legacy candidate and bundled notice.
const FONT_NOTICE_PATH = "Contents/Resources/licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt";
const FONT_NOTICE_SHA256 = "74181edfb790119b336672c45a25b1b7fb41458923d5f081029e95ce0a6a26ea";

export class RuntimeAppIntegrityError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "RuntimeAppIntegrityError";
  }
}

function requireValue(condition, reason) {
  if (!condition) throw new RuntimeAppIntegrityError(reason);
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validHash(value) {
  return typeof value === "string" && SHA256.test(value);
}

function safeComponent(value) {
  return typeof value === "string" && value.length > 0 && value !== "." && value !== ".."
    && !/[\\/\u0000-\u001f\u007f\ufffd]/u.test(value)
    && Buffer.byteLength(value) <= 255;
}

function exactAbsolutePath(value) {
  return typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value
    && value !== path.parse(value).root && !value.endsWith(path.sep)
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function sameStat(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode
    && left.uid === right.uid && left.gid === right.gid && left.nlink === right.nlink
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function assertSafeEntry(identity, owner, { requireSealed }) {
  requireValue(identity.uid === owner, "artifact has an unexpected owner");
  requireValue((identity.mode & 0o7022n) === 0n, "artifact has unsafe permissions");
  requireValue(!requireSealed || (identity.mode & 0o222n) === 0n, "artifact is writable");
  if (!identity.isDirectory()) {
    requireValue(identity.isFile() && identity.nlink === 1n, "artifact is linked or not a regular file");
  }
}

function currentUid(ownerUid = process.getuid?.()) {
  requireValue(Number.isSafeInteger(ownerUid) && ownerUid >= 0
    && typeof constants.O_NOFOLLOW === "number", "artifact ownership cannot be verified on this host");
  return BigInt(ownerUid);
}

async function pinRoot(root, owner, { requireSealed, signal }) {
  signal?.throwIfAborted();
  requireValue(exactAbsolutePath(root), "artifact root is not an absolute normalized path");
  const identity = await lstat(root, { bigint: true });
  requireValue(identity.isDirectory(), "artifact root is not a direct directory");
  assertSafeEntry(identity, owner, { requireSealed });
  requireValue(await realpath(root) === root, "artifact root traverses a path alias");
  await assertCurrent(root, identity, signal);
  return identity;
}

async function assertCurrent(filename, identity, signal) {
  signal?.throwIfAborted();
  requireValue(sameStat(identity, await lstat(filename, { bigint: true })), "artifact identity changed");
}

async function assertDirectoryChain(ancestors, signal) {
  for (const { filename, identity } of ancestors) await assertCurrent(filename, identity, signal);
}

async function readAttestedFile(filename, identity, parents, { capture, signal }) {
  await assertDirectoryChain(parents, signal);
  const descriptor = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireValue(sameStat(identity, await descriptor.stat({ bigint: true })), "artifact file changed at open");
    await assertDirectoryChain(parents, signal);
    await assertCurrent(filename, identity, signal);
    const hash = createHash("sha256");
    const size = Number(identity.size);
    const content = capture ? Buffer.alloc(size) : null;
    const workspace = content ?? Buffer.allocUnsafe(Math.min(1024 * 1024, size));
    let offset = 0;
    while (offset < size) {
      signal?.throwIfAborted();
      const readOffset = capture ? offset : 0;
      const length = Math.min(workspace.length - readOffset, size - offset);
      const { bytesRead } = await descriptor.read(workspace, readOffset, length, offset);
      requireValue(bytesRead > 0, "artifact file was truncated");
      hash.update(workspace.subarray(readOffset, readOffset + bytesRead));
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    requireValue(sameStat(identity, await descriptor.stat({ bigint: true })), "artifact file changed at read");
    await assertCurrent(filename, identity, signal);
    await assertDirectoryChain(parents, signal);
    return { sha256: hash.digest("hex"), size, content };
  } finally {
    await descriptor.close();
  }
}

function addHashFields(digest, ...fields) {
  for (const field of fields) {
    const bytes = Buffer.from(field);
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    digest.update(length);
    digest.update(bytes);
  }
}

async function scanArtifactTree(root, {
  ownerUid,
  requireSealed = true,
  requirePrivateRoot = false,
  captures = new Map(),
  signal,
}) {
  const owner = currentUid(ownerUid);
  const rootIdentity = await pinRoot(root, owner, { requireSealed, signal });
  requireValue(!requirePrivateRoot || (rootIdentity.mode & 0o077n) === 0n, "runtime artifact root is not private");
  const digest = createHash("sha256");
  addHashFields(digest, "coding-lights-artifact-tree-v1");
  const entries = new Map();
  let treeBytes = 0;
  let namesSeen = 0;

  async function walk(filename, relative, identity, parents) {
    signal?.throwIfAborted();
    requireValue(parents.length <= MAX_TREE_DEPTH, "artifact nesting exceeds its limit");
    requireValue(identity.dev === rootIdentity.dev, "artifact crosses a filesystem boundary");
    assertSafeEntry(identity, owner, { requireSealed });
    // Owner-write is checked above for sealed artifacts. Excluding only that
    // bit lets the same fingerprint attest an owner-writable recovery copy.
    const mode = ((identity.mode & PORTABLE_MODE) & ~0o200n).toString(8);
    const entry = { filename, identity };
    entries.set(relative, entry);
    if (identity.isFile()) {
      const maximum = captures.get(relative) ?? MAX_FILE_BYTES;
      requireValue(identity.size >= 0n && identity.size <= BigInt(maximum), "artifact file exceeds its limit");
      treeBytes += Number(identity.size);
      requireValue(treeBytes <= MAX_TREE_BYTES, "artifact content exceeds its limit");
      Object.assign(entry, await readAttestedFile(filename, identity, parents, {
        capture: captures.has(relative), signal,
      }));
      addHashFields(digest, "file", relative, mode, String(entry.size), entry.sha256);
      return;
    }

    addHashFields(digest, "directory", relative, mode);
    const ancestors = [...parents, entry];
    await assertDirectoryChain(ancestors, signal);
    const handle = await opendir(filename, { bufferSize: 16 });
    try {
      await assertDirectoryChain(ancestors, signal);
    } catch (error) {
      await handle.close();
      throw error;
    }
    const names = [];
    const portableNames = new Set();
    for await (const child of handle) {
      signal?.throwIfAborted();
      requireValue(++namesSeen < MAX_TREE_ENTRIES, "artifact entry count exceeds its limit");
      const name = child.name;
      requireValue(safeComponent(name), "artifact contains an unsafe path component");
      const portable = name.normalize("NFC").toLowerCase();
      requireValue(!portableNames.has(portable), "artifact contains colliding portable paths");
      portableNames.add(portable);
      names.push({ name, bytes: Buffer.from(name) });
    }
    await assertDirectoryChain(ancestors, signal);
    names.sort((left, right) => Buffer.compare(left.bytes, right.bytes));
    for (const { name } of names) {
      await assertDirectoryChain(ancestors, signal);
      const child = path.join(filename, name);
      const childRelative = relative === "." ? name : `${relative}/${name}`;
      await walk(child, childRelative, await lstat(child, { bigint: true }), ancestors);
    }
    await assertDirectoryChain(ancestors, signal);
  }

  await walk(root, ".", rootIdentity, []);
  const check = async () => {
    for (const { filename, identity } of entries.values()) await assertCurrent(filename, identity, signal);
  };
  await check();
  const identity = Object.freeze({
    device: rootIdentity.dev.toString(),
    inode: rootIdentity.ino.toString(),
  });
  return { sha256: digest.digest("hex"), identity, entries, check };
}

/** Capture a closure fingerprint from a known build. Expected evidence must be trusted separately. */
export async function fingerprintArtifactTree(root, options = {}) {
  const tree = await scanArtifactTree(root, options);
  return Object.freeze({ sha256: tree.sha256, identity: tree.identity, entryCount: tree.entries.size });
}

function decodeRuntimeContract(bytes) {
  let value;
  let containsMachinePath = false;
  try {
    // ignoreBOM preserves a leading BOM for the strict grammar to reject.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    assertUniqueJsonObjectKeys(text, (_location, item) => {
      containsMachinePath ||= path.posix.isAbsolute(item) || path.win32.isAbsolute(item) || MACHINE_PATH.test(item);
    });
    value = JSON.parse(text);
  } catch {
    throw new RuntimeAppIntegrityError("runtime manifest is not strict UTF-8 JSON");
  }
  requireValue(plainObject(value) && Object.keys(value).length === 2
    && Object.hasOwn(value, "platforms") && Object.hasOwn(value, "runtimes"),
  "runtime manifest has unsupported top-level fields");
  requireValue(!containsMachinePath, "runtime manifest contains a machine-specific path");
  return value;
}

function verifyExpected(expected) {
  requireValue(plainObject(expected) && plainObject(expected.runtime) && plainObject(expected.app),
    "trusted build and App expectations are required");
  const { runtime, app } = expected;
  requireValue(runtime.platform === "darwin-arm64"
    && typeof runtime.nodeVersion === "string" && VERSION.test(runtime.nodeVersion)
    && typeof runtime.nodeAbi === "string" && /^[1-9]\d*$/u.test(runtime.nodeAbi)
    && validHash(runtime.originalNodeSha256) && Number.isSafeInteger(runtime.originalNodeSize)
    && validHash(runtime.signedNodeSha256) && validHash(runtime.helperSha256) && validHash(runtime.manifestSha256),
  "trusted runtime expectation is invalid");
  requireValue(Object.hasOwn(BUNDLE_IDENTIFIERS, app.variant) && validHash(app.treeSha256)
    && typeof app.version === "string" && VERSION.test(app.version)
    && typeof app.buildVersion === "string" && BUILD_VERSION.test(app.buildVersion)
    && safeComponent(app.executable) && typeof app.signatureRequirement === "string"
    && app.signatureRequirement.trim() === app.signatureRequirement && app.signatureRequirement.length > 0
    && app.signatureRequirement.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(app.signatureRequirement),
  "trusted App expectation is invalid");
}

function executable(tree, relative) {
  const entry = tree.entries.get(relative);
  requireValue(entry?.identity.isFile() && (entry.identity.mode & 0o100n) !== 0n, "bundle executable is missing or not executable");
  return entry;
}

function verifyRuntimeContract(runtime, expected) {
  const manifest = runtime.entries.get(CONTRACT_PATH);
  requireValue(manifest?.sha256 === expected.manifestSha256, "runtime manifest differs from the trusted build");
  const contract = decodeRuntimeContract(manifest.content);
  requireValue(!Object.hasOwn(contract.runtimes?.python ?? {}, "release_runtime"),
    "retired release Python declaration is forbidden");
  for (const filename of runtime.entries.keys()) {
    requireValue(!/(?:^|\/)(?:release-python|python(?:3(?:\.\d+)?)?(?:\.exe)?|(?:micromamba|conda)(?:\.exe)?)(?:\/|$)/iu.test(filename),
      "retired release Python artifact is forbidden");
  }
  const node = contract.runtimes?.node;
  const archive = node?.archives?.[expected.platform];
  requireValue(Array.isArray(contract.platforms) && contract.platforms.includes(expected.platform)
    && node?.version === expected.nodeVersion && node?.abi === expected.nodeAbi
    && archive?.executable === NODE_PATH && validHash(archive.installed_executable_sha256)
    && Number.isSafeInteger(archive.installed_executable_size) && archive.installed_executable_size > 0,
  "runtime manifest is incompatible with the trusted build");
  const binary = executable(runtime, NODE_PATH);
  requireValue(expected.originalNodeSha256 === archive.installed_executable_sha256 && expected.originalNodeSize === archive.installed_executable_size
    && binary.sha256 === expected.signedNodeSha256,
    "Node binary differs from the locked runtime archive");
  return { manifestSha256: manifest.sha256, nodeSha256: binary.sha256 };
}

function waitForObservation(observation, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    observation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/**
 * Verify one sealed runtime and App against evidence supplied by the trusted build.
 * The caller's trusted scout must inspect the provided plist bytes and perform
 * deep strict signature verification with the exact requirement, without launching the App.
 */
export async function verifyRuntimeAppIntegrity({ appRoot, expected, observeApp, signal } = {}) {
  verifyExpected(expected);
  const runtimeExpectation = { ...expected.runtime };
  const appExpectation = { ...expected.app };
  requireValue(typeof observeApp === "function", "trusted App identity and signature observation is required");
  requireValue(exactAbsolutePath(appRoot) && path.extname(appRoot) === ".app", "expected a direct App bundle");
  const prefix = RUNTIME_SUBTREE + "/";
  const app = await scanArtifactTree(appRoot, { captures: new Map([
    [PLIST_PATH, PLIST_MAX_BYTES], [prefix + CONTRACT_PATH, BUILD_MANIFEST_MAX_BYTES],
    [prefix + "config/native-helper.sha256", 65],
  ]), signal });
  requireValue(app.sha256 === appExpectation.treeSha256, "App content closure differs from the trusted build");
  const runtimeDir = app.entries.get(RUNTIME_SUBTREE)?.identity;
  requireValue(runtimeDir?.isDirectory() && (runtimeDir.mode & 0o077n) === 0n, "runtime root is not private");
  const runtime = { entries: new Map([...app.entries].filter(([key]) => key.startsWith(prefix))
    .map(([key, entry]) => [key.slice(prefix.length), entry])) };
  const { manifestSha256, nodeSha256 } = verifyRuntimeContract(runtime, runtimeExpectation);
  const helper = executable(runtime, HELPER_PATH);
  requireValue(helper.sha256 === runtimeExpectation.helperSha256
    && runtime.entries.get("config/native-helper.sha256")?.content?.toString() === helper.sha256 + "\n",
    "native helper digest does not match its sealed binding");
  for (const file of ["licenses/node-LICENSE", VSIX_PATH, "packages/daemon/dist/server.js",
    "packages/platform/src/macos/monitor-supervisor.mjs", "adapters/codex-desktop/dist/watcher.js",
    "packages/platform/src/macos/grok-build-runner.mjs", "packages/platform/src/macos/claude-watcher.mjs",
    "node_modules/fastify/package.json"]) {
    requireValue(runtime.entries.get(file)?.size > 0, "runtime is missing a required product file");
  }
  const plist = app.entries.get(PLIST_PATH);
  requireValue(plist?.content?.length > 0, "App Info.plist is missing");
  requireValue(app.entries.get(FONT_NOTICE_PATH)?.sha256 === FONT_NOTICE_SHA256, "App bundled font notice does not match");
  const entry = executable(app, `Contents/MacOS/${appExpectation.executable}`);
  const identifier = BUNDLE_IDENTIFIERS[appExpectation.variant];

  const deadline = AbortSignal.timeout(SIGNATURE_DEADLINE_MS);
  const probeSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  probeSignal.throwIfAborted();
  const observed = await waitForObservation(Promise.resolve().then(() => observeApp({
    appRoot,
    executablePath: entry.filename,
    infoPlist: Buffer.from(plist.content),
    signatureRequirement: appExpectation.signatureRequirement,
    signal: probeSignal,
  })), probeSignal);
  probeSignal.throwIfAborted();
  requireValue(observed?.identifier === identifier && observed.version === appExpectation.version
    && observed.buildVersion === appExpectation.buildVersion && observed.executable === appExpectation.executable
    && observed.platform === runtimeExpectation.platform && observed.appleEventsPurpose === APPLE_EVENTS_PURPOSE,
  "App identity is incompatible with the trusted build");
  requireValue(observed.signature?.valid === true && observed.signature.deep === true && observed.signature.strict === true
    && observed.signature.identifier === identifier
    && observed.signature.requirement === appExpectation.signatureRequirement,
  "App signature does not satisfy the trusted requirement");
  await app.check();
  return Object.freeze({
    helperSha256: helper.sha256, originalNodeSha256: runtimeExpectation.originalNodeSha256,
    appTreeSha256: app.sha256, appIdentity: app.identity, manifestSha256,
    nodeSha256, bundleIdentifier: identifier, bundleVersion: observed.version,
  });
}

/** Read the installed private runtime settings without preparing or migrating them. */
export async function readOwnedRuntimeConfig(filename, { signal } = {}) {
  const owner = currentUid();
  requireValue(exactAbsolutePath(filename) && path.basename(filename) === "runtime.json",
    "private runtime settings path is invalid");
  const parent = path.dirname(filename);
  const directory = await pinRoot(parent, owner, { requireSealed: false, signal });
  requireValue((directory.mode & 0o7777n) === 0o700n, "runtime settings parent must be mode 0700");
  const identity = await lstat(filename, { bigint: true });
  assertSafeEntry(identity, owner, { requireSealed: false });
  requireValue(identity.isFile() && (identity.mode & 0o7777n) === 0o600n
    && identity.size > 0n && identity.size <= BigInt(PRIVATE_CONFIG_MAX_BYTES), "runtime settings file is unsafe");
  const { content } = await readAttestedFile(filename, identity, [{ filename: parent, identity: directory }], {
    capture: true, signal,
  });
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    throw new RuntimeAppIntegrityError("runtime settings are not strict UTF-8 JSON");
  }
  const { parseCodingLightsRuntimeConfigText } = await import("../../packages/shared/dist/runtime-config.js");
  const result = parseCodingLightsRuntimeConfigText(text);
  requireValue(result.ok, "runtime settings schema is unsupported");
  signal?.throwIfAborted();
  return Object.freeze(result.config);
}
