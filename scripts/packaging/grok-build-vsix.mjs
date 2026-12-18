import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { assertUniqueJsonObjectKeys } from "../strict_json.mjs";

const NAME = "coding-lights-workspace";
const PUBLISHER = "coding-lights";
export const GROK_BUILD_EXTENSION_ID = `${PUBLISHER}.${NAME}`;
const PACKAGE = "extension/package.json";
const EXTENSION_MAIN = "./adapters/grok-build/workspace-extension/extension.cjs";
const CONTENT_TYPES = "[Content_Types].xml";
const VSIX_MANIFEST = "extension.vsixmanifest";
const BASE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/u;
const RELEASE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+-cl\.[0-9a-f]{16}$/u;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const MAX_VSIX_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_CLI_BYTES = 1024 * 1024;
const DOS_DATE = 33; // 1980-01-01
const ZIP_VERSION = 20;
const ZIP_UNIX = 3;
const ZIP_DEFLATE = 8;
const ZIP_FILE_MODE = 0x81a40000; // regular file, 0644
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const SOURCES = new Map([
  [PACKAGE, "adapters/grok-build/workspace-extension/package.json"],
  ["extension/adapters/grok-build/workspace-extension/extension.cjs", "adapters/grok-build/workspace-extension/extension.cjs"],
  ["extension/adapters/grok-build/workspace-extension/workspace-reporter.mjs", "adapters/grok-build/workspace-extension/workspace-reporter.mjs"],
  ["extension/packages/platform/src/shared/daemon-loopback.mjs", "packages/platform/src/shared/daemon-loopback.mjs"],
  ["extension/packages/platform/src/shared/project-identity.mjs", "packages/platform/src/shared/project-identity.mjs"],
]);
const ARCHIVE_NAMES = [CONTENT_TYPES, VSIX_MANIFEST, ...SOURCES.keys()].sort();
const TYPES_XML = Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="cjs" ContentType="application/javascript" />
  <Default Extension="mjs" ContentType="application/javascript" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
</Types>
`);

function requireValue(ok, error) {
  if (!ok) throw new Error(error);
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function physicalName(value) {
  return typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value
    && !/[\x00-\x1f]/u.test(value);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parsePackage(bytes) {
  requireValue(bytes.length > 0 && bytes.length <= MAX_MANIFEST_BYTES, "Grok Build package size is invalid");
  try {
    const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    assertUniqueJsonObjectKeys(body);
    const value = JSON.parse(body);
    requireValue(isObject(value), "Grok Build package must be an object");
    return value;
  } catch {
    throw new Error("Grok Build package JSON is invalid");
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  if (typeof value === "number") requireValue(Number.isFinite(value), "Grok Build package number is invalid");
  return JSON.stringify(value);
}

const packageBytes = value => Buffer.from(canonicalJson(value) + "\n");

function packageBaseVersion(pkg, { built }) {
  const base = typeof pkg.version === "string" ? pkg.version.split("-")[0] : "";
  requireValue(pkg.name === NAME && pkg.publisher === PUBLISHER && pkg.main === EXTENSION_MAIN && BASE_VERSION.test(base)
    && typeof pkg.displayName === "string" && typeof pkg.description === "string"
    && (built ? RELEASE_VERSION.test(pkg.version) && validDigest(pkg.codingLightsContentSha256)
      && pkg.version.endsWith(`-cl.${pkg.codingLightsContentSha256.slice(0, 16)}`)
      : pkg.version === base)
    && !Object.hasOwn(pkg, "__metadata"), "Grok Build package identity is invalid");
  return base;
}

function validDigest(value) {
  return typeof value === "string" && value.length === 64 && DIGEST.test(value);
}

const xml = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function manifestBytes(pkg) {
  return Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${NAME}" Version="${pkg.version}" Publisher="${PUBLISHER}" />
    <DisplayName>${xml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(pkg.description)}</Description>
    <Categories>Other</Categories>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`);
}

function semanticDigest(entries, pkg, base) {
  const neutral = { ...pkg, version: `${base}-cl.${"0".repeat(16)}`, codingLightsContentSha256: "0".repeat(64) };
  const normalized = new Map(entries).set(PACKAGE, packageBytes(neutral)).set(VSIX_MANIFEST, manifestBytes(neutral));
  const hash = createHash("sha256").update("coding-lights/grok-build-vsix/semantic-v2\0");
  const metadata = Buffer.alloc(28);
  for (const [i, value] of [1980, 1, 1, 0, 0, 0, ZIP_DEFLATE, ZIP_UNIX].entries()) {
    metadata.writeUInt16BE(value, i * 2);
  }
  metadata.writeUInt32BE(ZIP_FILE_MODE, 16);
  for (const name of ARCHIVE_NAMES) {
    const filename = Buffer.from(name);
    const nameLength = Buffer.alloc(4);
    nameLength.writeUInt32BE(filename.length);
    const bytes = normalized.get(name);
    metadata.writeBigUInt64BE(BigInt(bytes.length), 20);
    hash.update(nameLength).update(filename).update(metadata).update(bytes);
  }
  return hash.digest("hex");
}

function encodeZip(entries) {
  const locals = [];
  const directory = [];
  let localLength = 0;
  let centralLength = 0;
  for (const name of ARCHIVE_NAMES) {
    const filename = Buffer.from(name);
    const content = entries.get(name);
    const compressed = deflateRawSync(content);
    const crc = crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(ZIP_VERSION, 4);
    local.writeUInt16LE(ZIP_DEFLATE, 8);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE((ZIP_UNIX << 8) | ZIP_VERSION, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(ZIP_FILE_MODE, 38);
    central.writeUInt32LE(localLength, 42);
    locals.push(local, filename, compressed);
    directory.push(central, filename);
    localLength += local.length + filename.length + compressed.length;
    centralLength += central.length + filename.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(ARCHIVE_NAMES.length, 8);
  end.writeUInt16LE(ARCHIVE_NAMES.length, 10);
  end.writeUInt32LE(centralLength, 12);
  end.writeUInt32LE(localLength, 16);
  requireValue(localLength + centralLength + end.length <= MAX_VSIX_BYTES, "Grok Build VSIX exceeds its bound");
  return Buffer.concat([...locals, ...directory, end]);
}

const ZIP_ERROR = "Grok Build VSIX archive layout is invalid";

function byteBuffer(value) {
  requireValue(value instanceof Uint8Array, "Grok Build VSIX input must be bytes");
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function parseZip(input) {
  const raw = byteBuffer(input);
  requireValue(raw.length >= 22 && raw.length <= MAX_VSIX_BYTES, "Grok Build VSIX size is invalid");
  const eocd = raw.length - 22;
  requireValue(raw.readUInt32LE(eocd) === END_SIGNATURE && raw.readUInt32LE(eocd + 4) === 0
    && raw.readUInt16LE(eocd + 8) === ARCHIVE_NAMES.length && raw.readUInt16LE(eocd + 10) === ARCHIVE_NAMES.length
    && raw.readUInt16LE(eocd + 20) === 0, ZIP_ERROR);
  const centralStart = raw.readUInt32LE(eocd + 16);
  requireValue(centralStart + raw.readUInt32LE(eocd + 12) === eocd, ZIP_ERROR);
  const entries = new Map();
  let local = 0;
  let central = centralStart;
  let expandedBytes = 0;

  for (const name of ARCHIVE_NAMES) {
    const filename = Buffer.from(name);
    requireValue(central + 46 + filename.length <= eocd && local + 30 + filename.length <= centralStart,
      ZIP_ERROR);
    requireValue(raw.readUInt32LE(central) === CENTRAL_SIGNATURE
      && raw.readUInt16LE(central + 4) === ((ZIP_UNIX << 8) | ZIP_VERSION)
      && raw.readUInt16LE(central + 6) === ZIP_VERSION && raw.readUInt16LE(central + 8) === 0
      && raw.readUInt16LE(central + 10) === ZIP_DEFLATE && raw.readUInt16LE(central + 12) === 0
      && raw.readUInt16LE(central + 14) === DOS_DATE && raw.readUInt16LE(central + 28) === filename.length
      && raw.readUInt32LE(central + 30) === 0 && raw.readUInt32LE(central + 34) === 0
      && raw.readUInt32LE(central + 38) === ZIP_FILE_MODE && raw.readUInt32LE(central + 42) === local
      && raw.subarray(central + 46, central + 46 + filename.length).equals(filename), ZIP_ERROR);
    requireValue(raw.readUInt32LE(local) === LOCAL_SIGNATURE
      && raw.subarray(local + 4, local + 30).equals(raw.subarray(central + 6, central + 32))
      && raw.subarray(local + 30, local + 30 + filename.length).equals(filename), ZIP_ERROR);
    const size = raw.readUInt32LE(central + 24);
    const start = local + 30 + filename.length;
    const compressedSize = raw.readUInt32LE(central + 20);
    const end = start + compressedSize;
    expandedBytes += size;
    requireValue(compressedSize > 0 && end <= centralStart && expandedBytes <= MAX_VSIX_BYTES, ZIP_ERROR);

    let inflated;
    try {
      inflated = inflateRawSync(raw.subarray(start, end), { maxOutputLength: Math.max(1, size), info: true });
    } catch {
      throw new Error("Grok Build VSIX member could not be inflated safely");
    }
    requireValue(inflated.engine.bytesWritten === compressedSize && inflated.buffer.length === size
      && crc32(inflated.buffer) === raw.readUInt32LE(central + 16), "Grok Build VSIX member integrity check failed");
    entries.set(name, inflated.buffer);
    local = end;
    central += 46 + filename.length;
  }
  requireValue(local === centralStart && central === eocd, ZIP_ERROR);
  return { raw, entries };
}

function validateArchive(bytes) {
  const { raw, entries } = parseZip(bytes);
  const pkg = parsePackage(entries.get(PACKAGE));
  const base = packageBaseVersion(pkg, { built: true });
  requireValue(entries.get(CONTENT_TYPES).equals(TYPES_XML)
    && entries.get(VSIX_MANIFEST).equals(manifestBytes(pkg))
    && entries.get(PACKAGE).equals(packageBytes(pkg)), "Grok Build VSIX manifest bytes are not canonical");
  const contentSha256 = semanticDigest(entries, pkg, base);
  requireValue(contentSha256 === pkg.codingLightsContentSha256, "Grok Build VSIX content digest does not match");
  return {
    entries,
    identity: Object.freeze({
      version: pkg.version,
      contentSha256,
      vsixSha256: digest(raw),
      watcherLease: `grok-build-workspace-${contentSha256}`,
    }),
  };
}

/** A VSIX's identity is derived from its verified members, never its declaration alone. */
export function inspectGrokBuildVsix(bytes) {
  return validateArchive(bytes).identity;
}

/** Input keys are exact VSIX member names, including extension/package.json. */
export function buildGrokBuildVsixBytes(sourceFiles) {
  requireValue(sourceFiles instanceof Map && sourceFiles.size === SOURCES.size, "Grok Build extension source list is invalid");
  const entries = new Map([[CONTENT_TYPES, TYPES_XML]]);
  let size = TYPES_XML.length;
  for (const name of SOURCES.keys()) {
    const bytes = byteBuffer(sourceFiles.get(name));
    size += bytes.length;
    requireValue(size <= MAX_VSIX_BYTES, "Grok Build extension sources exceed their bound");
    entries.set(name, bytes);
  }
  const descriptor = parsePackage(entries.get(PACKAGE));
  const base = packageBaseVersion(descriptor, { built: false });
  const contentSha256 = semanticDigest(entries, descriptor, base);
  const pkg = { ...descriptor, version: `${base}-cl.${contentSha256.slice(0, 16)}`, codingLightsContentSha256: contentSha256 };
  entries.set(PACKAGE, packageBytes(pkg));
  entries.set(VSIX_MANIFEST, manifestBytes(pkg));
  const bytes = encodeZip(entries);
  inspectGrokBuildVsix(bytes);
  return bytes;
}

const PLAN_KEYS = [
  "schema_version", "extension_id", "before_version", "before_content_sha256", "before_vsix_sha256",
  "desired_version", "desired_content_sha256", "desired_vsix_sha256", "vsix", "baseline_vsix",
];

function matchingVersion(version, contentSha256) {
  return typeof version === "string" && RELEASE_VERSION.test(version)
    && validDigest(contentSha256) && version.endsWith(`-cl.${contentSha256.slice(0, 16)}`);
}

function assertPlan(plan) {
  requireValue(isObject(plan) && Object.keys(plan).length === PLAN_KEYS.length
    && PLAN_KEYS.every(key => Object.hasOwn(plan, key)) && plan.schema_version === 3
    && plan.extension_id === GROK_BUILD_EXTENSION_ID && physicalName(plan.vsix)
    && matchingVersion(plan.desired_version, plan.desired_content_sha256) && validDigest(plan.desired_vsix_sha256),
  "Grok Build extension installation plan is invalid");
  const beforeFields = [plan.before_content_sha256, plan.before_vsix_sha256, plan.baseline_vsix];
  requireValue(plan.before_version === null ? beforeFields.every(value => value === null)
    : matchingVersion(plan.before_version, beforeFields[0]) && validDigest(beforeFields[1]) && physicalName(beforeFields[2]),
  "Grok Build extension baseline plan is invalid");
}

function verifyInstalledFiles(installedFiles, entries) {
  requireValue(installedFiles instanceof Map && installedFiles.size === SOURCES.size,
    "Grok Build installed file list is invalid");
  for (const name of SOURCES.keys()) {
    const actual = byteBuffer(installedFiles.get(name));
    const expected = entries.get(name);
    if (name === PACKAGE) {
      const manifest = parsePackage(actual);
      // Grok Build may rewrite the manifest to attach its own extraction metadata.
      // Only that top-level metadata field may vary; every managed field must match.
      if (Object.hasOwn(manifest, "__metadata")) {
        requireValue(isObject(manifest.__metadata), "Grok Build installed package metadata is invalid");
        delete manifest.__metadata;
      }
      requireValue(packageBytes(manifest).equals(expected), "Grok Build installed package differs from the sealed VSIX");
    } else {
      requireValue(actual.equals(expected), "Grok Build installed bytes differ from the sealed VSIX");
    }
  }
}

function verifyAbsent(installedVersion, installedFiles) {
  requireValue(installedVersion === null && (installedFiles === null || installedFiles === undefined
    || (installedFiles instanceof Map && installedFiles.size === 0)), "Grok Build installed extension absence is unproven");
}

/** Parse only the managed extension from a successful, bounded CLI listing observation. */
export function parseGrokBuildCliVersion({ exitCode, stdout } = {}) {
  requireValue(exitCode === 0 && typeof stdout === "string"
    && Buffer.byteLength(stdout) <= MAX_CLI_BYTES, "Grok Build CLI listing is invalid");
  let version = null;
  const prefix = `${GROK_BUILD_EXTENSION_ID}@`;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const folded = line.toLowerCase();
    if (folded !== GROK_BUILD_EXTENSION_ID && !folded.startsWith(prefix)) continue;
    const value = line.slice(prefix.length);
    requireValue(version === null && VERSION.test(value), "Grok Build CLI managed extension state is ambiguous");
    version = value;
  }
  return version;
}

/** Prepare a pure CAS plan from a trusted listing, verified archives, and a bounded installed-file snapshot. */
export function createGrokBuildInstallPlan({
  candidatePath, candidateBytes, baselinePath, baselineBytes, installedVersion, installedFiles,
} = {}) {
  requireValue(physicalName(candidatePath), "Grok Build candidate path is invalid");
  const { identity: candidate } = validateArchive(candidateBytes);
  let baseline = null;
  if (installedVersion === null) {
    verifyAbsent(installedVersion, installedFiles);
  } else {
    requireValue(physicalName(baselinePath) && baselineBytes !== undefined,
      "Installed Grok Build extension needs a verifiable baseline VSIX");
    const prior = validateArchive(baselineBytes);
    requireValue(installedVersion === prior.identity.version, "Grok Build CLI version differs from the baseline VSIX");
    verifyInstalledFiles(installedFiles, prior.entries);
    baseline = prior.identity;
  }
  const plan = {
    schema_version: 3,
    extension_id: GROK_BUILD_EXTENSION_ID,
    before_version: baseline?.version ?? null,
    before_content_sha256: baseline?.contentSha256 ?? null,
    before_vsix_sha256: baseline?.vsixSha256 ?? null,
    desired_version: candidate.version,
    desired_content_sha256: candidate.contentSha256,
    desired_vsix_sha256: candidate.vsixSha256,
    vsix: candidatePath,
    baseline_vsix: baseline ? baselinePath : null,
  };
  assertPlan(plan);
  return Object.freeze(plan);
}

function assertIdentity(identity, version, contentSha256, vsixSha256) {
  requireValue(identity.version === version && identity.contentSha256 === contentSha256
    && identity.vsixSha256 === vsixSha256, "Grok Build extension archives differ from the installation plan");
}

/** Check CAS before any outside activation; attempted or committed evidence is terminal. */
export function verifyGrokBuildPreActivation({
  plan, vsixBytes, baselineBytes, installedVersion, installedFiles, attempted, committed,
} = {}) {
  assertPlan(plan);
  requireValue(attempted === false && committed === false, "Grok Build activation evidence must be preserved");
  requireValue(installedVersion === plan.before_version, "Grok Build CLI state changed before activation");
  const { identity } = validateArchive(vsixBytes);
  assertIdentity(identity, plan.desired_version, plan.desired_content_sha256, plan.desired_vsix_sha256);
  if (installedVersion === null) {
    verifyAbsent(installedVersion, installedFiles);
  } else {
    const prior = validateArchive(baselineBytes);
    assertIdentity(prior.identity, plan.before_version, plan.before_content_sha256, plan.before_vsix_sha256);
    verifyInstalledFiles(installedFiles, prior.entries);
  }
  return identity;
}

/** Verify successful CLI activation against the planned archive and actual managed bytes. */
export function verifyGrokBuildInstallReceipt({ plan, vsixBytes, cliExitCode, installedVersion, installedFiles } = {}) {
  assertPlan(plan);
  requireValue(cliExitCode === 0 && installedVersion === plan.desired_version,
    "Grok Build CLI did not confirm the planned installation");
  const { identity, entries } = validateArchive(vsixBytes);
  assertIdentity(identity, plan.desired_version, plan.desired_content_sha256, plan.desired_vsix_sha256);
  verifyInstalledFiles(installedFiles, entries);
  return identity;
}

export function grokBuildRestartRequired(plan) {
  assertPlan(plan);
  return plan.before_version !== plan.desired_version;
}

const fileFingerprint = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size,
  stat.mtimeNs, stat.ctimeNs].join(":");
const directoryFingerprint = stat => [stat.dev, stat.ino, stat.uid, stat.mode].join(":");

async function checkDirectory(directory) {
  requireValue(physicalName(directory) && await realpath(directory) === directory,
    "Grok Build VSIX directory must be physical and absolute");
  const uid = BigInt(process.geteuid());
  const root = path.parse(directory).root;
  const names = directory.slice(root.length).split(path.sep).filter(Boolean);
  let filename = root;
  const observed = [];
  for (const name of ["", ...names]) {
    filename = path.join(filename, name);
    const stat = await lstat(filename, { bigint: true });
    const isLeaf = filename === directory;
    // Root-owned sticky system temp directories cannot release a user-owned
    // child to a different UID. The actual staging parent must be non-writable.
    const trustedStickyAncestor = !isLeaf && stat.uid === 0n && (stat.mode & 0o1000n) !== 0n;
    requireValue(stat.isDirectory() && (stat.uid === uid || (!isLeaf && stat.uid === 0n))
      && ((stat.mode & 0o022n) === 0n || trustedStickyAncestor), "Grok Build VSIX directory is unsafe");
    observed.push(directoryFingerprint(stat));
  }
  return observed.join("/");
}

function sameArchiveInode(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid
    && left.gid === right.gid && left.mode === right.mode && left.size === right.size
    && left.mtimeNs === right.mtimeNs;
}

async function readOwnedFile(filename, maxBytes, { allowRoot = false, expected } = {}) {
  requireValue(physicalName(filename) && typeof constants.O_NOFOLLOW === "number"
    && typeof process.geteuid === "function" && await realpath(filename) === filename,
  "Grok Build VSIX input must be a physical absolute file");
  const before = await lstat(filename, { bigint: true });
  const matches = fileFingerprint(before);
  requireValue(before.isFile() && before.nlink === 1n && (before.mode & 0o022n) === 0n
    && (before.uid === BigInt(process.geteuid()) || (allowRoot && before.uid === 0n))
    && before.size >= 0n && before.size <= BigInt(maxBytes),
  "Grok Build VSIX input file is unsafe");
  requireValue(expected === undefined || sameArchiveInode(expected, before), "Grok Build VSIX published inode changed");
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireValue(fileFingerprint(await file.stat({ bigint: true })) === matches
      && fileFingerprint(await lstat(filename, { bigint: true })) === matches
      && await realpath(filename) === filename, "Grok Build VSIX input changed before being read");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      requireValue(bytesRead > 0, "Grok Build VSIX input was truncated");
      offset += bytesRead;
    }
    requireValue(fileFingerprint(await file.stat({ bigint: true })) === matches
      && fileFingerprint(await lstat(filename, { bigint: true })) === matches
      && await realpath(filename) === filename, "Grok Build VSIX input changed while being read");
    return bytes;
  } finally {
    await file.close();
  }
}

/** Read a verified VSIX from an exact owned archive without following aliases. */
export async function readGrokBuildVsix(filename) {
  return inspectGrokBuildVsix(await readOwnedFile(filename, MAX_VSIX_BYTES, { allowRoot: true }));
}

/** Publish a new read-only file in caller-owned staging, without replacing any existing path. */
export async function buildGrokBuildVsix({ sourceRoot, outputFile } = {}) {
  requireValue(typeof process.geteuid === "function" && physicalName(outputFile) && outputFile !== path.parse(outputFile).root,
    "Grok Build VSIX output must be a new physical absolute file");
  const sourceIdentity = await checkDirectory(sourceRoot);
  const parent = path.dirname(outputFile);
  const parentIdentity = await checkDirectory(parent);
  const files = new Map();
  let total = 0;
  for (const [name, relative] of SOURCES) {
    const filename = path.join(sourceRoot, relative);
    const sourceParent = path.dirname(filename);
    const identity = await checkDirectory(sourceParent);
    const bytes = await readOwnedFile(filename, Math.min(name === PACKAGE ? MAX_MANIFEST_BYTES : MAX_VSIX_BYTES,
      MAX_VSIX_BYTES - total));
    requireValue(await checkDirectory(sourceParent) === identity, "Grok Build VSIX source directory changed");
    total += bytes.length;
    files.set(name, bytes);
  }
  requireValue(await checkDirectory(sourceRoot) === sourceIdentity && await checkDirectory(parent) === parentIdentity,
    "Grok Build VSIX staging directories changed");
  const bytes = buildGrokBuildVsixBytes(files);
  const temporary = await mkdtemp(path.join(parent, ".grok-build-vsix-"));
  const stageIdentity = await checkDirectory(temporary);
  const candidate = path.join(temporary, "archive");
  let file;
  let staged;
  try {
    file = await open(candidate, "wx", 0o600);
    await file.writeFile(bytes);
    await file.chmod(0o444);
    await file.sync();
    staged = await file.stat({ bigint: true });
    const named = await lstat(candidate, { bigint: true });
    requireValue(staged.nlink === 1n && named.nlink === 1n && sameArchiveInode(staged, named)
      && await checkDirectory(temporary) === stageIdentity, "Grok Build VSIX staging identity changed");
    await link(candidate, outputFile);
    const linked = await lstat(outputFile, { bigint: true });
    requireValue(linked.isFile() && linked.nlink === 2n && sameArchiveInode(staged, linked)
      && await checkDirectory(temporary) === stageIdentity && await checkDirectory(parent) === parentIdentity,
    "Grok Build VSIX publication identity changed");
  } finally {
    try {
      requireValue(await checkDirectory(temporary) === stageIdentity, "Grok Build VSIX staging identity changed");
      if (file) {
        const [pinned, named] = await Promise.all([file.stat({ bigint: true }), lstat(candidate, { bigint: true })]);
        requireValue(sameArchiveInode(pinned, named), "Grok Build VSIX staging file identity changed");
        await unlink(candidate);
      }
      await rmdir(temporary);
    } finally {
      await file?.close();
    }
  }
  const identity = inspectGrokBuildVsix(await readOwnedFile(outputFile, MAX_VSIX_BYTES, { expected: staged }));
  requireValue(identity.vsixSha256 === digest(bytes) && await checkDirectory(parent) === parentIdentity,
    "Grok Build VSIX published bytes differ from the staged archive");
  return identity;
}

/** Snapshot the actual installed directory, refusing links and any unowned member
 * before an uninstall could remove that directory. */
export async function readInstalledGrokBuildFiles(directory) {
  await checkDirectory(directory);
  const files = new Map();
  const allowed = [...SOURCES.keys()].map(name => name.slice("extension/".length));
  async function walk(dir, prefix) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const member = prefix + item.name;
      const filename = path.join(dir, item.name);
      if (item.isDirectory() && allowed.some(name => name.startsWith(member + "/"))) {
        await walk(filename, member + "/");
      } else if (member === ".vsixmanifest") {
        // Real Cursor/VS Code unpacks extension.vsixmanifest as root .vsixmanifest.
        requireValue(item.isFile(), "unexpected installed Grok Build extension member");
        await readOwnedFile(filename, MAX_VSIX_BYTES);
      } else {
        requireValue(item.isFile() && allowed.includes(member), "unexpected installed Grok Build extension member");
        files.set("extension/" + member, await readOwnedFile(filename, MAX_VSIX_BYTES));
      }
    }
  }
  await walk(directory, "");
  return files;
}
