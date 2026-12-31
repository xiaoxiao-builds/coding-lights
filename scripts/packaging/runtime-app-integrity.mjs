import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";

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
const BUNDLE_IDENTIFIERS = Object.freeze({
  source: "dev.coding-lights.source",
  official: "com.coding-lights.desktop",
});
const APPLE_EVENTS_PURPOSE = "用于跳转到你主动点击的 Terminal 或 iTerm 对话标签页。";
export const RUNTIME_SUBTREE = "Contents/Resources/runtime";
export const HELPER_PATH = "native-helper/coding-lights-native-helper";
export const HELPER_BINDING_PATH = "config/native-helper.sha256";
export const DATABASE_READER_PATH = "database-reader";
export const CONNECT_PATH = "connect";
export const RUNTIME_BINARIES = Object.freeze([HELPER_PATH, DATABASE_READER_PATH, CONNECT_PATH]);
const REQUIRED_REFERENCE_FILES = Object.freeze([
  "examples/hardware/indicator.mjs",
  "docs/HARDWARE.md",
  "docs/CONNECT.md",
  "skills/coding-lights-platform-parity/references/connector.example.json",
]);
const EXPECTED_RUNTIME_KEYS = "connectSha256,databaseReaderSha256,helperSha256,platform";
const PLIST_PATH = "Contents/Info.plist";
// Kept in agreement with the reviewed candidate and bundled notice.
export const FONT_NOTICE_PATH = "Contents/Resources/licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt";
export const FONT_NOTICE_SHA256 = "74181edfb790119b336672c45a25b1b7fb41458923d5f081029e95ce0a6a26ea";

const RETIRED_PYTHON_PATTERN =
  /(?:^|\/)(?:release-python|python(?:3(?:\.\d+)?)?(?:\.exe)?|(?:micromamba|conda)(?:\.exe)?)(?:\/|$)/iu;
const RETIRED_NODE_APP_PATTERN = /(?:^|\/)(?:node_modules|bin\/node|node\.exe|node-LICENSE)(?:\/|$)/iu;
const RETIRED_NODE_RUNTIME_PATTERN =
  /(?:^|\/)(?:bin\/node|node(?:\.exe)?|node_modules|node-LICENSE|build-inputs\.json|connector-launcher\.sh)(?:\/|$)|^(?:config\/runtime\.json|packages\/|scripts\/)/iu;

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

function verifyExpected(expected) {
  requireValue(plainObject(expected) && plainObject(expected.runtime) && plainObject(expected.app),
    "trusted build and App expectations are required");
  const { runtime, app } = expected;
  requireValue(Object.keys(runtime).sort().join(",") === EXPECTED_RUNTIME_KEYS
    && runtime.platform === "darwin-arm64"
    && validHash(runtime.helperSha256)
    && validHash(runtime.databaseReaderSha256)
    && validHash(runtime.connectSha256),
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

function verifyNoRetiredRuntimes(appEntries, runtimeEntries) {
  for (const filename of appEntries.keys()) {
    requireValue(!RETIRED_PYTHON_PATTERN.test(filename), "retired release Python artifact is forbidden");
    requireValue(!RETIRED_NODE_APP_PATTERN.test(filename), "retired Node.js runtime artifact is forbidden");
  }
  for (const filename of runtimeEntries.keys()) {
    requireValue(!RETIRED_PYTHON_PATTERN.test(filename), "retired release Python artifact is forbidden");
    requireValue(!RETIRED_NODE_RUNTIME_PATTERN.test(filename), "retired Node.js runtime artifact is forbidden");
  }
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
 * Verify one zero-Node sealed runtime and App against evidence supplied by the trusted build.
 * The caller's trusted scout must inspect the provided plist bytes and perform
 * deep strict signature verification with the exact requirement, without launching the App.
 */
export async function verifyRuntimeAppIntegrity({ appRoot, expected, observeApp, signal, publicBundle = false } = {}) {
  requireValue(typeof publicBundle === "boolean", "publicBundle option must be boolean");
  verifyExpected(expected);
  const runtimeExpectation = { ...expected.runtime };
  const appExpectation = { ...expected.app };
  requireValue(typeof observeApp === "function", "trusted App identity and signature observation is required");
  requireValue(exactAbsolutePath(appRoot) && path.extname(appRoot) === ".app", "expected a direct App bundle");
  const prefix = RUNTIME_SUBTREE + "/";
  const app = await scanArtifactTree(appRoot, {
    requireSealed: !publicBundle,
    captures: new Map([
      [PLIST_PATH, PLIST_MAX_BYTES],
      [prefix + HELPER_BINDING_PATH, 65],
    ]),
    signal,
  });
  requireValue(app.sha256 === appExpectation.treeSha256, "App content closure differs from the trusted build");
  const runtimeDir = app.entries.get(RUNTIME_SUBTREE)?.identity;
  if (publicBundle) {
    requireValue(runtimeDir?.isDirectory(), "runtime root is missing");
    const pinnedExecutables = new Set(RUNTIME_BINARIES.map(name => prefix + name));
    const pinnedBinding = prefix + HELPER_BINDING_PATH;
    for (const [relative, { identity }] of app.entries) {
      const mode = identity.mode & 0o7777n;
      if (identity.isDirectory()) {
        requireValue(mode === 0o755n, "public bundle directory must be mode 0755");
      } else if (pinnedExecutables.has(relative)) {
        requireValue(mode === 0o555n, "public bundle runtime binary must be mode 0555");
      } else if (relative === pinnedBinding) {
        requireValue(mode === 0o444n, "public bundle native helper binding must be mode 0444");
      } else {
        requireValue(mode === 0o755n || mode === 0o644n, "public bundle file has unexpected permissions");
      }
    }
  } else {
    requireValue(runtimeDir?.isDirectory() && (runtimeDir.mode & 0o077n) === 0n, "runtime root is not private");
  }
  const runtime = { entries: new Map([...app.entries].filter(([key]) => key.startsWith(prefix))
    .map(([key, entry]) => [key.slice(prefix.length), entry])) };
  verifyNoRetiredRuntimes(app.entries, runtime.entries);

  const helper = executable(runtime, HELPER_PATH);
  requireValue(helper.sha256 === runtimeExpectation.helperSha256
    && runtime.entries.get(HELPER_BINDING_PATH)?.content?.toString() === helper.sha256 + "\n",
    "native helper digest does not match its sealed binding");
  const databaseReader = executable(runtime, DATABASE_READER_PATH);
  requireValue(databaseReader.sha256 === runtimeExpectation.databaseReaderSha256,
    "database-reader digest does not match the trusted build");
  const connect = executable(runtime, CONNECT_PATH);
  requireValue(connect.sha256 === runtimeExpectation.connectSha256,
    "connect digest does not match the trusted build");
  for (const file of REQUIRED_REFERENCE_FILES) {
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
    helperSha256: helper.sha256,
    databaseReaderSha256: databaseReader.sha256,
    connectSha256: connect.sha256,
    appTreeSha256: app.sha256,
    appIdentity: app.identity,
    bundleIdentifier: identifier,
    bundleVersion: observed.version,
  });
}
