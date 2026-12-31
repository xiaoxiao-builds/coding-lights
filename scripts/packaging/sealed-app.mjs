// Input is an already-built Tauri bundle and three native Rust helper binaries
// (native-helper, database-reader, connect). Zero bundled Node.js runtime or
// backend node_modules. Assembly always creates a new candidate whose detached
// manifest is pinned by the caller.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONNECT_PATH,
  DATABASE_READER_PATH,
  fingerprintArtifactTree,
  HELPER_BINDING_PATH,
  HELPER_PATH,
  RUNTIME_BINARIES,
  RUNTIME_SUBTREE,
  verifyRuntimeAppIntegrity,
} from "./runtime-app-integrity.mjs";

const source = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, "");
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const read = fs.readFileSync;
const identifiers = { source: "dev.coding-lights.source", official: "com.coding-lights.desktop" };
const env = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

function tool(program, args, input, extraEnv, timeout = 30000) {
  return execFileSync(program, args, {
    env: extraEnv ? { ...env, ...extraEnv } : env,
    cwd: "/",
    input,
    timeout,
    maxBuffer: 4 << 20,
    stdio: ["pipe", "pipe", "pipe"],
  });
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
  for (const name of RUNTIME_BINARIES) {
    const binPath = path.join(appRoot, RUNTIME_SUBTREE, name);
    tool("/usr/bin/lipo", [binPath, "-verify_arch", "arm64"]);
    tool("/usr/bin/codesign", ["--verify", "--strict", binPath], undefined, verifyEnv);
  }
  tool("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=" + signatureRequirement, appRoot], undefined, verifyEnv);
  return {
    identifier: plist.CFBundleIdentifier,
    version: plist.CFBundleShortVersionString,
    buildVersion: plist.CFBundleVersion,
    executable: plist.CFBundleExecutable,
    platform: "darwin-arm64",
    appleEventsPurpose: plist.NSAppleEventsUsageDescription,
    signature: {
      valid: true,
      deep: true,
      strict: true,
      identifier: plist.CFBundleIdentifier,
      requirement: signatureRequirement,
    },
  };
}

export async function verifyCandidate(appRoot, manifest, approvedSha256, { publicBundle = false } = {}) {
  if (sha256(manifest) !== approvedSha256) throw new Error("unapproved candidate manifest");
  const expected = JSON.parse(manifest);
  if (!Object.hasOwn(identifiers, expected.app?.variant)
    || expected.app.signatureRequirement !== 'identifier "' + identifiers[expected.app.variant] + '"') {
    throw new Error("unexpected candidate signature requirement");
  }
  const verified = await verifyRuntimeAppIntegrity({ appRoot, expected, observeApp, publicBundle });
  if (expected.app.variant === "official" && !read(path.join(appRoot, "Contents/MacOS", expected.app.executable))
    .includes("coding-lights-build-flavor:official")) {
    throw new Error("official executable lacks the official build marker");
  }
  return { ...verified, executable: expected.app.executable };
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
}

// Resolve build-time frontend production npm edges in their installed pnpm context
// for offline license auditing. Never copied into the zero-Node App bundle.
export function productionDependencyPlan(runtime, owners = ["apps/desktop"]) {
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
      if (JSON.parse(read(path.join(resolved, "package.json"))).name !== name) throw new Error("dependency name mismatch: " + name);
      copied.set(target, resolved);
      dependencies(resolved, target);
    }
  }
  for (const pkg of owners) {
    dependencies(path.join(source, pkg), path.join(runtime, pkg));
  }
  return copied;
}

const PUBLIC_PINNED_MODES = Object.freeze({
  [`${RUNTIME_SUBTREE}/${HELPER_PATH}`]: 0o555,
  [`${RUNTIME_SUBTREE}/${DATABASE_READER_PATH}`]: 0o555,
  [`${RUNTIME_SUBTREE}/${CONNECT_PATH}`]: 0o555,
  [`${RUNTIME_SUBTREE}/${HELPER_BINDING_PATH}`]: 0o444,
});

function publicPermissions(appRoot) {
  function walk(file, relative) {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      fs.chmodSync(file, 0o755);
      for (const child of fs.readdirSync(file)) {
        walk(path.join(file, child), relative ? `${relative}/${child}` : child);
      }
    } else if (stat.isFile() && stat.nlink === 1) {
      const pinned = Object.hasOwn(PUBLIC_PINNED_MODES, relative) ? PUBLIC_PINNED_MODES[relative] : null;
      fs.chmodSync(file, pinned ?? (stat.mode & 0o111 ? 0o755 : 0o644));
    } else throw new Error("bundle contains a link or special file");
  }
  walk(appRoot, "");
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

export function copySealedApp(sourceApp, destination, { publicBundle = false } = {}) {
  // Node copies files with their modes but creates directories using umask.
  // Reserve the destination and restore expected bundle modes before attesting the copy.
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const child of fs.readdirSync(sourceApp)) copy(path.join(sourceApp, child), path.join(destination, child));
  if (publicBundle) publicPermissions(destination);
  else permissions(destination, true);
}

export const runtimeSources = Object.freeze([
  "examples/hardware/indicator.mjs",
  "docs/HARDWARE.md",
  "docs/CONNECT.md",
  "skills/coding-lights-platform-parity/references/connector.example.json",
]);

function copyVerifiedBinary(from, to, expectedSha256, label) {
  if (typeof from !== "string" || !from || typeof expectedSha256 !== "string") {
    throw new Error(`missing approved unsigned ${label} build input`);
  }
  copy(from, to);
  fs.chmodSync(to, 0o700);
  if (sha256(read(to)) !== expectedSha256) {
    throw new Error(`unapproved unsigned ${label} build input`);
  }
}

// Separate resource assembly also permits an offline synthetic App fixture.
export async function assembleResources(appRoot, {
  helper,
  helperSha256,
  databaseReader,
  databaseReaderSha256,
  connect,
  connectSha256,
}) {
  const root = path.join(appRoot, RUNTIME_SUBTREE);
  fs.mkdirSync(root, { mode: 0o700 });
  for (const file of runtimeSources) {
    copy(path.join(source, file), path.join(root, file));
  }
  copyVerifiedBinary(helper, path.join(root, HELPER_PATH), helperSha256, "native-helper");
  copyVerifiedBinary(databaseReader, path.join(root, DATABASE_READER_PATH), databaseReaderSha256, "database-reader");
  copyVerifiedBinary(connect, path.join(root, CONNECT_PATH), connectSha256, "connect");
  return { platform: "darwin-arm64" };
}

export async function sealApp(appRoot, runtime, variant, { signingIdentity = "-", publicBundle = false } = {}) {
  if (typeof publicBundle !== "boolean") throw new Error("invalid public bundle option");
  const identity = normalizedSigningIdentity(signingIdentity);
  const signEnv = codesignEnv(identity);
  const root = path.join(appRoot, RUNTIME_SUBTREE);
  permissions(appRoot, false);
  for (const name of RUNTIME_BINARIES) {
    tool("/usr/bin/codesign", codesignArgs(identity, path.join(root, name)), undefined, signEnv);
  }
  runtime.helperSha256 = sha256(read(path.join(root, HELPER_PATH)));
  runtime.databaseReaderSha256 = sha256(read(path.join(root, DATABASE_READER_PATH)));
  runtime.connectSha256 = sha256(read(path.join(root, CONNECT_PATH)));
  fs.mkdirSync(path.dirname(path.join(root, HELPER_BINDING_PATH)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, HELPER_BINDING_PATH), runtime.helperSha256 + "\n", { flag: "wx" });
  tool("/usr/bin/codesign", codesignArgs(identity, appRoot), undefined, signEnv);
  if (publicBundle) publicPermissions(appRoot);
  else permissions(appRoot, true);
  const plist = JSON.parse(tool("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(appRoot, "Contents/Info.plist")]));
  if (!Object.hasOwn(identifiers, variant) || plist.CFBundleIdentifier !== identifiers[variant]) throw new Error("wrong App variant");
  const app = {
    treeSha256: (await fingerprintArtifactTree(appRoot, { requireSealed: !publicBundle })).sha256,
    variant,
    version: plist.CFBundleShortVersionString,
    buildVersion: plist.CFBundleVersion,
    executable: plist.CFBundleExecutable,
    signatureRequirement: 'identifier "' + identifiers[variant] + '"',
  };
  const manifest = Buffer.from(JSON.stringify({ runtime, app }) + "\n");
  await verifyCandidate(appRoot, manifest, sha256(manifest), { publicBundle });
  return manifest;
}

export async function assembleCandidate({
  builtApp,
  output,
  helper,
  helperSha256,
  databaseReader,
  databaseReaderSha256,
  connect,
  connectSha256,
  variant,
  signingIdentity = "-",
  beforeSign,
  publicBundle = false,
}) {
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
  const facts = await assembleResources(appRoot, {
    helper,
    helperSha256,
    databaseReader,
    databaseReaderSha256,
    connect,
    connectSha256,
  });
  await beforeSign?.({
    appRoot,
    executable: plist.CFBundleExecutable,
    helperSha256,
    databaseReaderSha256,
    connectSha256,
  });
  const manifest = await sealApp(appRoot, facts, variant, { signingIdentity, publicBundle });
  fs.writeFileSync(path.join(output, "candidate.json"), manifest, { flag: "wx", mode: 0o400, flush: true });
  return sha256(manifest);
}
