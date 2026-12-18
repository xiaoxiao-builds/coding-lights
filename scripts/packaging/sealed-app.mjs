// Input is an already-built Tauri bundle and the workspace. Assembly always
// creates a new candidate. Its detached manifest is pinned by the caller.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGrokBuildVsix, readGrokBuildVsix } from "./grok-build-vsix.mjs";
import { fingerprintArtifactTree, HELPER_PATH, RUNTIME_SUBTREE, verifyRuntimeAppIntegrity, VSIX_PATH } from "./runtime-app-integrity.mjs";

const RUNTIME_PACKAGES = Object.freeze({
  "packages/shared": "dist/index.js",
  "packages/daemon": "dist/server.js",
  "adapters/codex-desktop": "dist/watcher.js",
});

function verifyBuiltRuntimePackages(runtimeRoot) {
  for (const [pkg, entry] of Object.entries(RUNTIME_PACKAGES)) {
    const file = path.join(runtimeRoot, pkg, entry);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new Error(`missing built runtime entry: ${pkg}/${entry}`);
    }
  }
}

const source = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, "");
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const read = fs.readFileSync;
const identifiers = { source: "dev.coding-lights.source", official: "com.coding-lights.desktop" };
const env = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

function tool(program, args, input, extraEnv) {
  return execFileSync(program, args, { env: extraEnv ? { ...env, ...extraEnv } : env, cwd: "/", input, timeout: 30000, maxBuffer: 4 << 20,
    stdio: ["pipe", "pipe", "pipe"] });
}

function normalizedSigningIdentity(value) {
  if (value === undefined || value === null || value === "" || value === "-") return "-";
  if (typeof value !== "string") throw new Error("invalid signing identity");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || trimmed.startsWith("-") || /[\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new Error("invalid signing identity");
  }
  return trimmed;
}

function codesignArgs(identity, target) {
  return identity === "-"
    ? ["--force", "--sign", "-", target]
    : ["--force", "--sign", identity, "--timestamp=none", target];
}

function codesignEnv(identity) {
  return identity === "-" ? undefined : { HOME: os.userInfo().homedir };
}

function observeApp({ appRoot, executablePath, infoPlist, signatureRequirement }) {
  const plist = JSON.parse(tool("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], infoPlist));
  tool("/usr/bin/lipo", [executablePath, "-verify_arch", "arm64"]);
  const verifyEnv = { HOME: os.userInfo().homedir };
  for (const name of ["bin/node", HELPER_PATH]) {
    tool("/usr/bin/codesign", ["--verify", "--strict", path.join(appRoot, RUNTIME_SUBTREE, name)], undefined, verifyEnv);
  }
  tool("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=" + signatureRequirement, appRoot], undefined, verifyEnv);
  return { identifier: plist.CFBundleIdentifier, version: plist.CFBundleShortVersionString,
    buildVersion: plist.CFBundleVersion, executable: plist.CFBundleExecutable, platform: "darwin-arm64",
    appleEventsPurpose: plist.NSAppleEventsUsageDescription, signature: { valid: true, deep: true, strict: true,
      identifier: plist.CFBundleIdentifier, requirement: signatureRequirement } };
}

export async function verifyCandidate(appRoot, manifest, approvedSha256, { allowHistoricalArtifacts = false } = {}) {
  if (sha256(manifest) !== approvedSha256) throw new Error("unapproved candidate manifest");
  const expected = JSON.parse(manifest);
  if (!Object.hasOwn(identifiers, expected.app?.variant)
    || expected.app.signatureRequirement !== 'identifier "' + identifiers[expected.app.variant] + '"') {
    throw new Error("unexpected candidate signature requirement");
  }
  const verified = await verifyRuntimeAppIntegrity({ appRoot, expected, observeApp });
  if (expected.app.variant === "official" && !read(path.join(appRoot, "Contents/MacOS", expected.app.executable))
    .includes("coding-lights-build-flavor:official")) throw new Error("official executable lacks the official build marker");
  const runtime = path.join(appRoot, RUNTIME_SUBTREE);
  const legacyVerifier = path.join(runtime, "scripts/typescript-artifacts.mjs");
  if (allowHistoricalArtifacts && fs.existsSync(legacyVerifier)) {
    tool(path.join(runtime, "bin/node"), [legacyVerifier, "verify-runtime", "--root", runtime]);
  } else {
    verifyBuiltRuntimePackages(runtime);
  }
  const extension = await readGrokBuildVsix(path.join(runtime, VSIX_PATH));
  if (extension.vsixSha256 !== expected.runtime.vsixSha256) throw new Error("unapproved Grok Build VSIX");
  return { ...verified, vsixSha256: extension.vsixSha256, executable: expected.app.executable };
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
}

const WORKSPACE_FORWARDERS = new Map([
  [path.join(source, "packages/platform"), "packages/platform"],
  [path.join(source, "adapters/grok-build"), "adapters/grok-build"],
]);

// Keep canonical runtime modules in place (preserving import.meta.url depth and
// a single ESM cache) by generating thin regular-file forwarders under node_modules.
export function writeWorkspaceForwarder(runtime, packageRelativeDir, target) {
  const pkg = JSON.parse(read(path.join(runtime, packageRelativeDir, "package.json"), "utf8"));
  if (!pkg?.name || !pkg.exports || typeof pkg.exports !== "object" || Array.isArray(pkg.exports)) {
    throw new Error(`invalid forwarded workspace package: ${packageRelativeDir}`);
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const shimExports = {};
  for (const [subpath, rawEntry] of Object.entries(pkg.exports)) {
    const entry = typeof rawEntry === "string" ? rawEntry : rawEntry?.default;
    if (!subpath.startsWith("./") || typeof entry !== "string" || !entry.startsWith("./") || !entry.endsWith(".mjs")) {
      throw new Error(`unsupported workspace export ${subpath} in ${packageRelativeDir}`);
    }
    const slug = subpath.slice(2);
    if (!/^[a-z0-9-]+$/u.test(slug)) {
      throw new Error(`unsupported workspace export name ${subpath} in ${packageRelativeDir}`);
    }
    const canonical = path.join(runtime, packageRelativeDir, entry);
    if (!fs.existsSync(canonical) || !fs.lstatSync(canonical).isFile()) {
      throw new Error(`missing forwarded runtime module: ${packageRelativeDir}/${entry}`);
    }
    if (/(?:^|\n)\s*export\s+default\b/u.test(read(canonical, "utf8"))) {
      throw new Error(`unsupported default export in forwarded runtime module: ${packageRelativeDir}/${entry}`);
    }
    const shimName = `${slug}.mjs`;
    const shimPath = path.join(target, shimName);
    const relative = path.posix.relative(
      path.dirname(shimPath).split(path.sep).join("/"),
      canonical.split(path.sep).join("/"),
    );
    fs.writeFileSync(shimPath, `export * from ${JSON.stringify(relative)};\n`, { mode: 0o600, flag: "wx" });
    shimExports[subpath] = `./${shimName}`;
  }
  fs.writeFileSync(
    path.join(target, "package.json"),
    JSON.stringify({ name: pkg.name, private: true, type: "module", exports: shimExports }, null, 2) + "\n",
    { mode: 0o600, flag: "wx" },
  );
}

// Resolve each production edge in its installed pnpm context. Hoist identical
// instances, and place conflicting versions beside their actual consumer.
function productionDependencies(runtime) {
  const modules = path.join(runtime, "node_modules");
  const copied = new Map();
  function dependencies(owner, consumer) {
    const pkg = JSON.parse(read(path.join(owner, "package.json")));
    const required = { ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
    for (const name of Object.keys(required).sort()) {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(name)) throw new Error("invalid dependency name");
      let resolved;
      for (let dir = owner; dir.startsWith(source + "/"); dir = path.dirname(dir)) {
        const candidate = path.join(dir, "node_modules", name);
        if (fs.existsSync(path.join(candidate, "package.json"))) { resolved = fs.realpathSync(candidate); break; }
      }
      if (!resolved && (name in (pkg.optionalDependencies ?? {}) || pkg.peerDependenciesMeta?.[name]?.optional)) continue;
      if (!resolved || !resolved.startsWith(source + "/")) throw new Error("missing locked dependency " + name);
      let target = path.join(modules, name);
      if (copied.has(target) && copied.get(target) !== resolved) target = path.join(consumer, "node_modules", name);
      if (copied.get(target) === resolved) continue;
      copied.set(target, resolved);
      if (resolved === path.join(source, "packages/shared")) {
        copy(path.join(runtime, "packages/shared"), target);
      } else if (WORKSPACE_FORWARDERS.has(resolved)) {
        writeWorkspaceForwarder(runtime, WORKSPACE_FORWARDERS.get(resolved), target);
      } else {
        if (!resolved.startsWith(path.join(source, "node_modules/.pnpm/"))) throw new Error("unbound workspace dependency");
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.cpSync(resolved, target, { recursive: true, errorOnExist: true, force: false,
          filter: file => path.basename(file) !== "node_modules", verbatimSymlinks: true });
      }
      dependencies(resolved, target);
    }
  }
  for (const pkg of [...Object.keys(RUNTIME_PACKAGES), "packages/platform"]) {
    dependencies(path.join(source, pkg), path.join(runtime, pkg));
  }
}

function permissions(file, sealed) {
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) {
    fs.chmodSync(file, 0o700);
    for (const child of fs.readdirSync(file)) permissions(path.join(file, child), sealed);
    if (sealed) fs.chmodSync(file, 0o500);
  } else if (stat.isFile() && stat.nlink === 1) {
    fs.chmodSync(file, (stat.mode & 0o111 ? 0o500 : 0o400) | (sealed ? 0 : 0o200));
  } else throw new Error("bundle contains a link or special file");
}

export function copySealedApp(sourceApp, destination) {
  // Node copies files with their modes but creates directories using umask.
  // Reserve the destination and restore sealed modes before attesting the copy.
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const child of fs.readdirSync(sourceApp)) copy(path.join(sourceApp, child), path.join(destination, child));
  permissions(destination, true);
}

// Separate resource assembly also permits an offline synthetic App fixture.
export async function assembleResources(appRoot, { node, helper, helperSha256, license, allowHostNode = false }) {
  const root = path.join(appRoot, RUNTIME_SUBTREE);
  fs.mkdirSync(root, { mode: 0o700 });
  for (const file of ["package.json",
    "scripts/connectors/approval.mjs", "scripts/connectors/reporter.mjs", "scripts/connectors/sender.mjs",
    "scripts/connect.mjs", "scripts/connectors/opencode-install.mjs", "scripts/connectors/opencode.js",
    "scripts/connectors/hardware.mjs", "examples/hardware/indicator.mjs", "docs/HARDWARE.md",
    "scripts/connectors/opencode.json", "docs/CONNECT.md", "skills/coding-lights-platform-parity/references/connector.example.json",
    "adapters/grok-build", "packages/platform/package.json", "packages/platform/src/shared", "packages/platform/src/macos"]) {
    copy(path.join(source, file), path.join(root, file));
  }
  copy(path.join(source, "scripts/connector-launcher.sh"), path.join(root, "connect"));
  fs.chmodSync(path.join(root, "connect"), 0o700);
  for (const pkg of Object.keys(RUNTIME_PACKAGES)) {
    for (const file of ["dist", "package.json"]) copy(path.join(source, pkg, file), path.join(root, pkg, file));
  }
  verifyBuiltRuntimePackages(root);
  const lockSha256 = sha256(read(path.join(source, "pnpm-lock.yaml")));
  productionDependencies(root);
  if (sha256(read(path.join(source, "pnpm-lock.yaml"))) !== lockSha256) {
    throw new Error("locked build inputs changed during assembly");
  }
  fs.mkdirSync(path.join(root, "config"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, "config/build-inputs.json"), JSON.stringify({ lockSha256 }), { flag: "wx" });
  const rawContract = JSON.parse(read(path.join(source, "config/runtime.json"), "utf8"));
  const binary = path.join(root, "bin/node");
  const native = path.join(root, HELPER_PATH);
  copy(node, binary);
  copy(helper, native);
  const original = read(binary);
  if (sha256(read(native)) !== helperSha256) throw new Error("unapproved unsigned build input");
  const [observedVersion, observedAbi, observedArch] = tool(binary, ["-p", "[process.versions.node,process.versions.modules,process.arch].join('/')"]).toString().trim().split("/");
  if (observedArch !== "arm64") throw new Error("unexpected Node architecture");
  const nodeSha256 = sha256(original);
  const pinned = rawContract.runtimes.node;
  const pinnedArchive = pinned.archives["darwin-arm64"];
  let runtimeManifestBytes;
  let nodeVersion = pinned.version;
  let nodeAbi = pinned.abi;
  if (original.length === pinnedArchive.installed_executable_size && nodeSha256 === pinnedArchive.installed_executable_sha256
    && observedVersion === pinned.version && observedAbi === pinned.abi) {
    runtimeManifestBytes = read(path.join(source, "config/runtime.json"));
  } else if (allowHostNode) {
    nodeVersion = observedVersion;
    nodeAbi = observedAbi;
    const hostContract = structuredClone(rawContract);
    hostContract.runtimes.node.version = observedVersion;
    hostContract.runtimes.node.abi = observedAbi;
    hostContract.runtimes.node.archives["darwin-arm64"] = {
      ...pinnedArchive,
      installed_executable_sha256: nodeSha256,
      installed_executable_size: original.length,
    };
    runtimeManifestBytes = Buffer.from(JSON.stringify(hostContract, null, 2) + "\n");
  } else {
    throw new Error("unapproved unsigned build input");
  }
  fs.writeFileSync(path.join(root, "config/runtime.json"), runtimeManifestBytes, { flag: "wx" });
  fs.mkdirSync(path.join(root, "licenses"));
  fs.writeFileSync(path.join(root, "licenses/node-LICENSE"), license, { flag: "wx" });
  const vsix = await buildGrokBuildVsix({ sourceRoot: source, outputFile: path.join(root, VSIX_PATH) });
  return { platform: "darwin-arm64", nodeVersion, nodeAbi,
    manifestSha256: sha256(runtimeManifestBytes), vsixSha256: vsix.vsixSha256,
    originalNodeSha256: nodeSha256, originalNodeSize: original.length };
}

export async function sealApp(appRoot, runtime, variant, { signingIdentity = "-" } = {}) {
  const identity = normalizedSigningIdentity(signingIdentity);
  const signEnv = codesignEnv(identity);
  const root = path.join(appRoot, RUNTIME_SUBTREE);
  permissions(appRoot, false);
  for (const name of ["bin/node", HELPER_PATH]) {
    tool("/usr/bin/codesign", codesignArgs(identity, path.join(root, name)), undefined, signEnv);
  }
  runtime.helperSha256 = sha256(read(path.join(root, HELPER_PATH)));
  fs.writeFileSync(path.join(root, "config/native-helper.sha256"), runtime.helperSha256 + "\n", { flag: "wx" });
  tool("/usr/bin/codesign", codesignArgs(identity, appRoot), undefined, signEnv);
  permissions(appRoot, true);
  runtime.signedNodeSha256 = sha256(read(path.join(root, "bin/node")));
  const plist = JSON.parse(tool("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(appRoot, "Contents/Info.plist")]));
  if (!Object.hasOwn(identifiers, variant) || plist.CFBundleIdentifier !== identifiers[variant]) throw new Error("wrong App variant");
  const app = { treeSha256: (await fingerprintArtifactTree(appRoot)).sha256, variant,
    version: plist.CFBundleShortVersionString, buildVersion: plist.CFBundleVersion, executable: plist.CFBundleExecutable,
    signatureRequirement: 'identifier "' + identifiers[variant] + '"' };
  const manifest = Buffer.from(JSON.stringify({ runtime, app }) + "\n");
  await verifyCandidate(appRoot, manifest, sha256(manifest));
  return manifest;
}

export function ensurePinnedNodeArchive() {
  const archive = JSON.parse(read(path.join(source, "config/runtime.json"), "utf8")).runtimes.node.archives["darwin-arm64"];
  const cacheDir = path.join(source, ".cache/node-dist");
  const filename = path.basename(new URL(archive.url).pathname);
  const destination = path.join(cacheDir, filename);
  if (fs.existsSync(destination) && sha256(read(destination)) === archive.sha256) return destination;
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const tmp = destination + ".download-" + process.pid;
  try {
    tool("/usr/bin/curl", ["-fsSL", "--proto", "=https", "--tlsv1.2", "-o", tmp, archive.url]);
    if (sha256(read(tmp)) !== archive.sha256) throw new Error("downloaded Node archive SHA-256 mismatch");
    fs.renameSync(tmp, destination);
    return destination;
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

export async function assembleCandidate({ builtApp, output, nodeArchive, node, helper, helperSha256, variant, signingIdentity = "-" }) {
  const contract = JSON.parse(read(path.join(source, "config/runtime.json"))).runtimes.node.archives["darwin-arm64"];
  const resolvedArchive = nodeArchive ?? ensurePinnedNodeArchive();
  const archiveStat = fs.lstatSync(resolvedArchive);
  if (!archiveStat.isFile() || archiveStat.size > 100663296 || fs.realpathSync(resolvedArchive) !== resolvedArchive) {
    throw new Error("invalid Node distribution archive");
  }
  const archive = read(resolvedArchive);
  if (sha256(archive) !== contract.sha256) throw new Error("unapproved Node distribution archive");
  const license = tool("/usr/bin/bsdtar", ["-xOf", "-", contract.root + "/LICENSE"], archive);
  const extractedDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-node-bin-"));
  let resolvedNode = node;
  try {
    if (!resolvedNode || sha256(read(resolvedNode)) !== contract.installed_executable_sha256) {
      const extracted = path.join(extractedDir, "node");
      const fd = fs.openSync(extracted, "wx", 0o700);
      try {
        execFileSync("/usr/bin/bsdtar", ["-xOf", "-", contract.root + "/" + contract.executable], {
          env,
          cwd: "/",
          input: archive,
          timeout: 30000,
          stdio: ["pipe", fd, "pipe"],
        });
      } finally {
        fs.closeSync(fd);
      }
      resolvedNode = extracted;
    }
    fs.mkdirSync(output, { mode: 0o700 }); // exclusive reservation, retain partial output on failure
    const appRoot = path.join(output, "Coding Lights.app");
    const built = await fingerprintArtifactTree(builtApp, { requireSealed: false });
    copy(builtApp, appRoot);
    if ((await fingerprintArtifactTree(builtApp, { requireSealed: false })).sha256 !== built.sha256) {
      throw new Error("Tauri build changed during assembly");
    }
    permissions(appRoot, false);
    const plist = JSON.parse(tool("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(appRoot, "Contents/Info.plist")]));
    if (!Object.hasOwn(identifiers, variant) || plist.CFBundleIdentifier !== identifiers[variant]
      || typeof plist.CFBundleExecutable !== "string" || !/^[A-Za-z0-9 ._-]+$/u.test(plist.CFBundleExecutable) || [".", ".."].includes(plist.CFBundleExecutable)
      || !read(path.join(appRoot, "Contents/MacOS", plist.CFBundleExecutable)).includes("coding-lights-build-flavor:" + variant)) {
      throw new Error("Tauri artifact does not match its requested build flavor");
    }
    const facts = await assembleResources(appRoot, { node: resolvedNode, helper, helperSha256, license });
    const manifest = await sealApp(appRoot, facts, variant, { signingIdentity });
    fs.writeFileSync(path.join(output, "candidate.json"), manifest, { flag: "wx", mode: 0o400, flush: true });
    return sha256(manifest);
  } finally {
    fs.rmSync(extractedDir, { recursive: true, force: true });
  }
}
