import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const FAMILY_MEMBERS = [
  ["main", ""],
  ["wal", "-wal"],
  ["shm", "-shm"],
];
const COPY_MEMBERS = new Set(["main", "wal"]);
const MODULE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const CLONE_TIMEOUT_MS = 1_500;
const MAX_HELPER_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_CONTAINER_NAME = "coding-lights-sqlite-snapshots-v1";
const SNAPSHOT_LEASE_PATTERN =
  /^lease-(?:([1-9][0-9]{0,9})-[a-f0-9]{32}|v1-([1-9][0-9]{0,9})-[a-f0-9]{32}|v2-([1-9][0-9]{0,9})-[a-f0-9]{32}-[a-f0-9]{32})$/u;
const SNAPSHOT_MEMBER_NAMES = new Set([
  "snapshot.db",
  "snapshot.db-wal",
  "snapshot.db-shm",
]);
const SNAPSHOT_LEASE_ATTEMPTS = 8;
const MAX_SNAPSHOT_CONTAINER_ENTRIES = 64;

let verifiedHelperCache = null;

function sameFileMetadata(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.nlink === right.nlink
    && left.uid === right.uid
    && left.gid === right.gid
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function currentUserId() {
  if (typeof process.getuid !== "function") {
    throw new Error("External SQLite snapshots require verifiable current-user ownership");
  }
  return BigInt(process.getuid());
}

function lstatIfPresent(candidate) {
  try {
    return fs.lstatSync(candidate, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

function validateSourceFile(info) {
  if (!info.isFile() || info.nlink !== 1n) {
    throw new Error("External SQLite family must contain only direct, single-link files");
  }
  if (typeof process.getuid === "function" && info.uid !== BigInt(process.getuid())) {
    throw new Error("External SQLite family must be owned by the current user");
  }
  if (info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("External SQLite family member is too large");
  }
}

function requirePrivateDirectDirectory(candidate, label) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate) || path.normalize(candidate) !== candidate) {
    throw new Error(`${label} must be a normalized absolute path`);
  }
  const direct = fs.lstatSync(candidate, { bigint: true });
  if (
    direct.isSymbolicLink()
    || !direct.isDirectory()
    || direct.uid !== currentUserId()
    || (direct.mode & 0o077n) !== 0n
    || fs.realpathSync(candidate) !== candidate
  ) {
    throw new Error(`${label} is not a private direct directory`);
  }
  return direct;
}

function inspectSafeSnapshotFile(candidate) {
  try {
    const direct = fs.lstatSync(candidate, { bigint: true });
    if (
      direct.isSymbolicLink()
      || !direct.isFile()
      || direct.nlink !== 1n
      || direct.uid !== currentUserId()
      || (direct.mode & 0o077n) !== 0n
      || fs.realpathSync(candidate) !== candidate
    ) {
      return undefined;
    }
    return direct;
  } catch {
    return undefined;
  }
}

function readBoundedDirectoryNames(candidate, maxEntries) {
  const handle = fs.opendirSync(candidate);
  try {
    const names = [];
    while (true) {
      const entry = handle.readSync();
      if (!entry) return names;
      if (names.length >= maxEntries) return undefined;
      names.push(entry.name);
    }
  } finally {
    handle.closeSync();
  }
}

function resolveSnapshotContainer(createIfMissing) {
  const configured = os.tmpdir();
  if (typeof configured !== "string" || !path.isAbsolute(configured) || path.normalize(configured) !== configured) {
    throw new Error("External SQLite snapshot temporary directory is invalid");
  }
  const physicalTmp = fs.realpathSync(configured);
  requirePrivateDirectDirectory(physicalTmp, "External SQLite snapshot temporary directory");
  const container = path.join(physicalTmp, SNAPSHOT_CONTAINER_NAME);
  if (createIfMissing) {
    try {
      fs.mkdirSync(container, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  } else if (!lstatIfPresent(container)) {
    return undefined;
  }
  requirePrivateDirectDirectory(container, "External SQLite snapshot container");
  return container;
}

function parseLeaseOwnerPid(leaseName) {
  const match = SNAPSHOT_LEASE_PATTERN.exec(leaseName);
  if (!match) return undefined;
  return Number(match[1] ?? match[2] ?? match[3]);
}

function processIsDefinitelyDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

function removeLeaseIfSafe(candidate) {
  if (parseLeaseOwnerPid(path.basename(candidate)) === undefined) return false;
  let dirBefore;
  let names;
  try {
    dirBefore = requirePrivateDirectDirectory(candidate, "External SQLite snapshot lease");
    names = readBoundedDirectoryNames(candidate, SNAPSHOT_MEMBER_NAMES.size);
  } catch {
    return false;
  }
  if (!names || names.some((name) => !SNAPSHOT_MEMBER_NAMES.has(name))) return false;
  const members = [];
  for (const name of names) {
    const memberPath = path.join(candidate, name);
    const snapshot = inspectSafeSnapshotFile(memberPath);
    if (!snapshot) return false;
    members.push({ memberPath, snapshot });
  }
  try {
    const dirAfter = requirePrivateDirectDirectory(candidate, "External SQLite snapshot lease");
    if (!sameFileMetadata(dirBefore, dirAfter)) return false;
  } catch {
    return false;
  }
  for (const { memberPath, snapshot } of members) {
    try {
      const live = inspectSafeSnapshotFile(memberPath);
      if (!live || !sameFileMetadata(snapshot, live)) return false;
      fs.unlinkSync(memberPath);
    } catch {
      return false;
    }
  }
  try {
    fs.rmdirSync(candidate);
    return true;
  } catch {
    return false;
  }
}

function recoverStaleSnapshotLeases(container) {
  let entries;
  try {
    requirePrivateDirectDirectory(container, "External SQLite snapshot container");
    entries = readBoundedDirectoryNames(container, MAX_SNAPSHOT_CONTAINER_ENTRIES);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!entries) return;
  for (const entry of entries) {
    const ownerPid = parseLeaseOwnerPid(entry);
    if (ownerPid !== undefined && processIsDefinitelyDead(ownerPid)) {
      removeLeaseIfSafe(path.join(container, entry));
    }
  }
}

function prepareSnapshotLease() {
  for (let attempt = 0; attempt < SNAPSHOT_LEASE_ATTEMPTS; attempt += 1) {
    const container = resolveSnapshotContainer(true);
    recoverStaleSnapshotLeases(container);
    const candidate = path.join(container, `lease-${process.pid}-${randomBytes(16).toString("hex")}`);
    try {
      fs.mkdirSync(candidate, { mode: 0o700 });
      requirePrivateDirectDirectory(candidate, "External SQLite snapshot lease");
      return { container, lease: candidate };
    } catch (error) {
      if (error?.code === "EEXIST" || error?.code === "ENOENT") continue;
      throw error;
    }
  }
  throw new Error("External SQLite snapshot container is unavailable");
}

function removeSnapshotContainerIfEmpty(container) {
  try {
    fs.rmdirSync(container);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY") throw error;
  }
}

/**
 * Recover stale snapshot leases left behind by terminated processes on startup.
 * Missing containers are a read-only no-op; live or unexpected entries are
 * preserved untouched so maintenance never blocks monitoring.
 */
export function recoverStaleReadonlySqliteSnapshots() {
  if (!supportsZeroDataCopySqliteSnapshots()) return;
  try {
    const container = resolveSnapshotContainer(false);
    if (!container) return;
    recoverStaleSnapshotLeases(container);
    removeSnapshotContainerIfEmpty(container);
  } catch {
    // Fail closed: retain unverifiable temporary state without logging it.
  }
}

export function resolveManagedNativeHelper() {
  const bundled = MODULE_ROOT.endsWith(".app/Contents/Resources/runtime");
  const executable = path.join(
    MODULE_ROOT,
    bundled ? "native-helper" : path.join(".cache", `native-helper-${process.platform}-${process.arch}`),
    "coding-lights-native-helper",
  );
  let expectedDigest = process.env.CODING_LIGHT_NATIVE_HELPER_SHA256;
  if (bundled) {
    const binding = path.join(MODULE_ROOT, "config/native-helper.sha256");
    const stat = fs.lstatSync(binding);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 65 || stat.mode & 0o222
      || fs.realpathSync(binding) !== binding) throw new Error("unsafe bundled helper binding");
    const sealed = fs.readFileSync(binding, "utf8");
    if (!/^[a-f0-9]{64}\n$/u.test(sealed) || (expectedDigest && sealed !== expectedDigest + "\n")) {
      throw new Error("bundled helper digest binding changed");
    }
    expectedDigest = sealed.trimEnd();
  }
  if (
    ((!bundled || process.env.CODING_LIGHT_NATIVE_HELPER !== undefined) && process.env.CODING_LIGHT_NATIVE_HELPER !== executable)
    || !/^[a-f0-9]{64}$/u.test(expectedDigest ?? "")
    || fs.realpathSync(executable) !== executable
  ) {
    throw new Error("External SQLite cloning requires this checkout's managed native helper");
  }
  const direct = fs.lstatSync(executable, { bigint: true });
  if (
    !direct.isFile()
    || direct.nlink !== 1n
    || direct.uid !== currentUserId()
    || (direct.mode & 0o022n) !== 0n
    || (direct.mode & 0o111n) === 0n
    || direct.size < 1n
    || direct.size > BigInt(MAX_HELPER_BYTES)
  ) {
    throw new Error("External SQLite clone executable is not an owned direct runtime file");
  }
  if (
    verifiedHelperCache
    && verifiedHelperCache.executable === executable
    && verifiedHelperCache.expectedDigest === expectedDigest
    && sameFileMetadata(verifiedHelperCache.stat, direct)
  ) {
    return executable;
  }
  const descriptor = fs.openSync(executable, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!sameFileMetadata(direct, opened)) {
      throw new Error("External SQLite clone executable changed during authentication");
    }
    const bytes = fs.readFileSync(descriptor);
    if (
      bytes.length !== Number(direct.size)
      || createHash("sha256").update(bytes).digest("hex") !== expectedDigest
      || !sameFileMetadata(direct, fs.lstatSync(executable, { bigint: true }))
    ) {
      throw new Error("External SQLite clone executable did not match its managed digest");
    }
    verifiedHelperCache = { executable, expectedDigest, stat: direct };
    return executable;
  } finally {
    fs.closeSync(descriptor);
  }
}

function snapshotFamily(databasePath) {
  const members = new Map();
  for (const [member, suffix] of FAMILY_MEMBERS) {
    const source = `${databasePath}${suffix}`;
    const direct = lstatIfPresent(source);
    if (!direct) continue;
    validateSourceFile(direct);
    members.set(member, direct);
  }
  if (!members.has("main")) {
    throw new Error("External SQLite primary database is missing");
  }
  return members;
}

function cloneFamily(databasePath, copyRoot, expected) {
  const executable = resolveManagedNativeHelper();
  for (const [member, suffix] of FAMILY_MEMBERS) {
    const before = expected.get(member);
    if (!before || !COPY_MEMBERS.has(member)) continue;
    const source = `${databasePath}${suffix}`;
    const destination = path.join(copyRoot, `snapshot.db${suffix}`);
    try {
      execFileSync(executable, ["clone", source, destination], {
        encoding: "utf8",
        env: { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", PATH: "/usr/bin:/bin" },
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: CLONE_TIMEOUT_MS,
      });
    } catch {
      throw new Error("External SQLite copy-on-write snapshot is unavailable");
    }
    const cloned = fs.lstatSync(destination, { bigint: true });
    validateSourceFile(cloned);
    if (cloned.isSymbolicLink() || cloned.size !== before.size || (cloned.mode & 0o777n) !== 0o600n) {
      throw new Error("External SQLite family changed while it was being inspected");
    }
  }
}

function assertSameFamily(expected, actual) {
  for (const [member] of FAMILY_MEMBERS) {
    const before = expected.get(member);
    const after = actual.get(member);
    if ((!before && !after) || (before && after && sameFileMetadata(before, after))) continue;
    throw new Error("External SQLite family changed while it was being inspected");
  }
}

export function sqliteFamilyIsBounded(databasePath, maxBytes) {
  let bytes = 0;
  for (const [, suffix] of FAMILY_MEMBERS) {
    let stat;
    try {
      stat = fs.lstatSync(databasePath + suffix);
    } catch (error) {
      if (suffix && error?.code === "ENOENT") continue;
      return false;
    }
    if (!stat.isFile() || stat.nlink !== 1
      || (typeof process.getuid === "function" && stat.uid !== process.getuid())) return false;
    bytes += stat.size;
    if (bytes > maxBytes) return false;
  }
  return true;
}

/**
 * Inspect an external SQLite database through a private, byte-stable APFS CoW
 * snapshot so read-only WAL queries never touch vendor `-shm` files or copy
 * gigabytes of data. Any source-family drift discards the sample.
 */
export function withStableReadonlySqliteSnapshot(databasePath, inspect, { maxFamilyBytes } = {}) {
  if (
    typeof databasePath !== "string"
    || !path.isAbsolute(databasePath)
    || path.normalize(databasePath) !== databasePath
    || typeof inspect !== "function"
  ) {
    throw new TypeError("External SQLite snapshot arguments are invalid");
  }
  if (!supportsZeroDataCopySqliteSnapshots()) {
    throw new Error("External SQLite inspection requires a verified zero-data-copy snapshot");
  }

  const { container: temporaryContainer, lease: temporaryRoot } = prepareSnapshotLease();
  let cleaned = false;
  try {
    const expected = snapshotFamily(databasePath);
    if (maxFamilyBytes !== undefined
      && [...expected.values()].reduce((bytes, file) => bytes + file.size, 0n) > BigInt(maxFamilyBytes)) {
      throw new Error("External SQLite family is too large");
    }
    cloneFamily(databasePath, temporaryRoot, expected);
    assertSameFamily(expected, snapshotFamily(databasePath));

    const snapshotPath = path.join(temporaryRoot, "snapshot.db");
    const database = new DatabaseSync(snapshotPath, {
      allowBareNamedParameters: false,
      allowExtension: false,
      allowUnknownNamedParameters: false,
      defensive: true,
      enableDoubleQuotedStringLiterals: false,
      enableForeignKeyConstraints: false,
      readBigInts: false,
      readOnly: true,
      returnArrays: false,
      timeout: 0,
    });
    let result;
    try {
      result = inspect(database);
      if (result !== null && (typeof result === "object" || typeof result === "function") && typeof result.then === "function") {
        throw new TypeError("External SQLite snapshot inspection must be synchronous");
      }
    } finally {
      database.close();
    }

    assertSameFamily(expected, snapshotFamily(databasePath));
    cleaned = true;
    const removed = removeLeaseIfSafe(temporaryRoot);
    if (!removed && lstatIfPresent(temporaryRoot)) {
      throw new Error("External SQLite snapshot cleanup refused unsafe lease contents");
    }
    removeSnapshotContainerIfEmpty(temporaryContainer);
    return result;
  } finally {
    if (!cleaned) {
      try {
        removeLeaseIfSafe(temporaryRoot);
        removeSnapshotContainerIfEmpty(temporaryContainer);
      } catch {
        // Preserve the original failure when best-effort cleanup also fails.
      }
    }
  }
}

export function supportsZeroDataCopySqliteSnapshots(platform = process.platform) {
  return platform === "darwin";
}
