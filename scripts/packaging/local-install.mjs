// Single-track local macOS app installer and unified live smoke verification.
// Host hooks, native-hook-bin, quotas, and Login Item are owned exclusively by
// the Coding Lights app (App Setup). This script only builds/verifies/replaces
// /Applications/Coding Lights.app and checks the live running installation.
import { spawnSync } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { directLoopbackFetch, resolveDaemonAccessToken } from "./daemon-loopback.mjs";
import { assertUniqueJsonObjectKeys } from "../strict_json.mjs";
import { CONNECT_PATH, HELPER_BINDING_PATH, HELPER_PATH, RUNTIME_BINARIES, RUNTIME_SUBTREE } from "./runtime-app-integrity.mjs";
import { assembleCandidate, copySealedApp, sha256, verifyCandidate } from "./sealed-app.mjs";

const check = (ok, message) => { if (!ok) throw new Error(message); };
const officialId = "com.coding-lights.desktop";
const VALID_HOSTS = new Set(["claude", "codex", "antigravity", "grok-build"]);
const read = fs.readFileSync;

export const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });

export function privateDirectory(dir, strict = true) {
  const stat = fs.lstatSync(dir);
  check(fs.realpathSync(dir) === dir && stat.isDirectory() && stat.uid === process.getuid()
    && (strict ? (stat.mode & 0o7777) === 0o700 : (stat.mode & 0o7022) === 0), "unsafe local directory");
}

function validateApplicationsDir(dir) {
  const stat = fs.lstatSync(dir);
  const valid = dir === "/Applications"
    ? stat.uid === 0 && (stat.mode & 0o7002) === 0
    : stat.uid === process.getuid() && (stat.mode & 0o7022) === 0;
  check(fs.realpathSync(dir) === dir && stat.isDirectory() && valid, "unsafe local directory");
}

function direct(file, { allowRoot = false } = {}) {
  const stat = fs.lstatSync(file, { bigint: true });
  const uidOk = stat.uid === BigInt(process.getuid()) || (allowRoot && stat.uid === 0n);
  check(fs.realpathSync(file) === file && stat.isFile() && stat.nlink === 1n
    && uidOk && !(stat.mode & 0o7022n), "unsafe local file");
  return stat;
}

// Read bounded regular files through the descriptor whose identity was checked.
function ownedBytes(file, maximum, options = {}) {
  const expected = direct(file, options);
  check(expected.size > 0n && expected.size <= BigInt(maximum), "invalid local input size");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const same = other => ["dev", "ino", "uid", "mode", "size", "mtimeNs", "ctimeNs", "nlink"]
      .every(key => other[key] === expected[key]);
    check(same(fs.fstatSync(fd, { bigint: true })), "local input replaced");
    const bytes = read(fd);
    check(bytes.length === Number(expected.size) && same(fs.fstatSync(fd, { bigint: true })) && same(direct(file, options)),
      "local input changed during read");
    return bytes;
  } finally { fs.closeSync(fd); }
}

function command(program, args, root, options = {}) {
  return spawnSync(program, args, {
    cwd: "/",
    env: { HOME: root, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
    timeout: 30000,
    maxBuffer: 1 << 20,
    encoding: "utf8",
    ...options,
  });
}

function success(result, label) {
  check(result.status === 0 && !result.error, label);
  return result.stdout;
}

function readPlist(file, options = {}) {
  return JSON.parse(success(command("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], "/", {
    input: ownedBytes(file, 1 << 20, options),
  }), "invalid plist"));
}

function removeTree(dir) {
  if (!exists(dir)) return;
  function makeWritable(target) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(target, 0o700);
    for (const child of fs.readdirSync(target)) makeWritable(path.join(target, child));
  }
  makeWritable(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

export function layout(root, { applications = root === os.userInfo().homedir ? "/Applications" : path.join(root, "Applications") } = {}) {
  const support = path.join(root, "Library/Application Support/CodingLights");
  return {
    root,
    support,
    applications,
    installedApp: path.join(applications, "Coding Lights.app"),
  };
}

export function processRows(root) {
  const output = success(command("/bin/ps", ["-ww", "-U", String(process.getuid()), "-o", "pid=,comm="], root),
    "cannot observe running processes");
  const rows = output.trim().split("\n").filter(Boolean).map(line => /^\s*(\d+)\s+(.+)$/u.exec(line));
  check(rows.length && rows.every(Boolean), "incomplete process observation");
  return rows.map(([, pid, exe]) => ({ pid: Number(pid), exe }));
}

export async function requireReleasedPorts(tcpPort = 8765, udpPort = 47832) {
  const tcp = net.createServer();
  tcp.listen({ host: "127.0.0.1", port: tcpPort, exclusive: true });
  await once(tcp, "listening");
  const udp = dgram.createSocket("udp4");
  try {
    udp.bind(udpPort, "127.0.0.1");
    await once(udp, "listening");
  } finally {
    try { await new Promise(resolve => udp.close(resolve)); }
    finally { await new Promise(resolve => tcp.close(resolve)); }
  }
}

async function waitForReleasedPorts(tcpPort = 8765, udpPort = 47832, timeoutMs = 5000) {
  const until = performance.now() + timeoutMs;
  while (true) {
    try {
      await requireReleasedPorts(tcpPort, udpPort);
      return;
    } catch (error) {
      if (performance.now() >= until) throw new Error("Coding Lights daemon ports are still in use", { cause: error });
      await delay(100);
    }
  }
}

export async function stopApp(appPath, root) {
  // NSRunningApplication retains the OS application instance across PID reuse.
  // Select only the matching bundle URL, never a process by basename.
  const target = exists(appPath) ? fs.realpathSync(appPath) : appPath;
  const script = `ObjC.import("AppKit");
    function run(args) {
      const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
      const matches = [];
      for (let i = 0; i < apps.count; i++) {
        const app = apps.objectAtIndex(i);
        const url = app.bundleURL;
        if (url && !url.isNil() && ObjC.unwrap(url.path) === args[0]) matches.push(app);
      }
      if (matches.length > 1) throw Error("ambiguous UI");
      if (matches.length) {
        const app = matches[0];
        if (!app.terminate) throw Error("termination refused");
        for (let i = 0; !app.isTerminated && i < 300; i++) {
          $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
        }
        if (!app.isTerminated) throw Error("prior UI still running");
      }
    }`;
  success(command("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, target], root), "existing Coding Lights app did not exit");
}

async function withInstallLock(dir, task) {
  const descriptor = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    success(command("/usr/bin/lockf", ["-s", "-t", "0", "3"], dir, {
      stdio: ["ignore", "pipe", "pipe", descriptor],
    }), "another Coding Lights installation is already in progress");
    return await task();
  } finally { fs.closeSync(descriptor); }
}

export async function daemonRequest(endpoint, token, transport = directLoopbackFetch) {
  check(endpoint === "health" || endpoint === "projects", "unexpected live endpoint");
  const response = await transport("http://127.0.0.1:8765/" + endpoint, {
    redirect: "error",
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(5000),
  });
  check(response.status === 200, "daemon " + endpoint + " rejected the local credential");
  return response.json();
}

export function readConnectionsState(support) {
  if (exists(support)) {
    privateDirectory(support, true);
  } else {
    // Match Rust `verify_physical_root_ancestors`: reject symlinked existing ancestors.
    for (let cursor = path.dirname(support); cursor && cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
      if (!exists(cursor)) continue;
      const stat = fs.lstatSync(cursor);
      check(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(cursor) === cursor,
        "support directory ancestor is unsafe");
      break;
    }
    return { present: false, enabledHosts: [] };
  }
  const connectionsFile = path.join(support, "connections.json");
  if (!exists(connectionsFile)) return { present: false, enabledHosts: [] };
  const mode = direct(connectionsFile).mode & 0o7777n;
  check(mode === 0o600n || mode === 0o400n, "connections.json has unsafe permissions");
  const rawText = ownedBytes(connectionsFile, 65536).toString("utf8");
  let parsed;
  try {
    assertUniqueJsonObjectKeys(rawText);
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("connections.json is invalid JSON");
  }
  const validObject = parsed !== null
    && typeof parsed === "object"
    && !Array.isArray(parsed)
    && Object.keys(parsed).sort().join(",") === "enabled_hosts,schema_version";
  // Match Rust `serde_json::Value::as_u64() == Some(1)` (rejects floats like `1.0`).
  const integerVersion = /"schema_version"\s*:\s*1(?:\s*[,}])/u.test(rawText);
  const hosts = parsed?.enabled_hosts;
  const validHosts = Array.isArray(hosts)
    && new Set(hosts).size === hosts.length
    && hosts.every(host => typeof host === "string" && VALID_HOSTS.has(host));
  check(
    validObject && Number.isInteger(parsed.schema_version) && parsed.schema_version === 1 && integerVersion && validHosts,
    "connections.json has invalid schema or enabled_hosts",
  );
  return { present: true, enabledHosts: [...hosts].sort() };
}

function resolveConnectBinary(connectBin = null) {
  const candidates = [
    process.env.CODING_LIGHT_CONNECT_BIN,
    connectBin,
    fileURLToPath(new URL("../../.cache/runtime-bins-darwin-arm64/connect", import.meta.url)),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isFile() && !stat.isSymbolicLink()) return candidate;
    } catch {}
  }
  throw new Error("connect binary is unavailable for authoritative connector validation");
}

export function readCustomConnectorIds(support, { connectBin = null } = {}) {
  if (!exists(support)) return [];
  privateDirectory(support, true);
  const connectorsDir = path.join(support, "connectors");
  if (!exists(connectorsDir)) return [];
  privateDirectory(connectorsDir, true);
  const binary = resolveConnectBinary(connectBin);
  const result = spawnSync(binary, ["list", support], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    if (!stderr.startsWith("connect list:") && /usage:/iu.test(stderr) && !/\blist\b/u.test(stderr)) {
      throw new Error(
        "installed connect binary does not support `list`; run `./run install-local` to update or set CODING_LIGHT_CONNECT_BIN",
      );
    }
    throw new Error(stderr || "connect list failed while validating custom connectors");
  }
  const parsed = JSON.parse(result.stdout.trim());
  check(Array.isArray(parsed) && parsed.every(id => typeof id === "string"), "invalid connect list output");
  return parsed;
}

function inspectInstalledBundle(appPath) {
  const allowRoot = appPath === "/Applications/Coding Lights.app";
  const stat = fs.lstatSync(appPath);
  const uidOk = stat.uid === process.getuid() || (allowRoot && stat.uid === 0);
  check(stat.isDirectory() && !stat.isSymbolicLink() && uidOk && (stat.mode & 0o7022) === 0,
    "unsafe installed App bundle");
  const physicalApp = fs.realpathSync(appPath);
  const info = readPlist(path.join(physicalApp, "Contents/Info.plist"), { allowRoot });
  check(info.CFBundleIdentifier === officialId, "unexpected installed App identity");
  const executable = info.CFBundleExecutable;
  check(typeof executable === "string" && /^[A-Za-z0-9 ._-]+$/u.test(executable) && ![".", ".."].includes(executable),
    "invalid installed App executable");
  const runtime = path.join(physicalApp, RUNTIME_SUBTREE);
  const bindingFile = path.join(runtime, HELPER_BINDING_PATH);
  const bindingStat = direct(bindingFile, { allowRoot });
  check((bindingStat.mode & 0o7333n) === 0n, "bundled helper binding permissions are unsafe");
  const bindingBytes = ownedBytes(bindingFile, 65, { allowRoot });
  const bindingText = bindingBytes.toString("utf8");
  check(bindingText.endsWith("\n") && /^[a-f0-9]{64}\n$/u.test(bindingText), "invalid bundled helper binding");
  const bundledHelperSha256 = bindingText.slice(0, 64);
  const helperFile = path.join(runtime, HELPER_PATH);
  const helperStat = direct(helperFile, { allowRoot });
  check(
    (helperStat.mode & 0o7022n) === 0n && (helperStat.mode & 0o100n) !== 0n && (helperStat.mode & 0o222n) === 0n,
    "bundled native helper permissions are unsafe",
  );
  const helperBytes = ownedBytes(helperFile, 128 << 20, { allowRoot });
  check(sha256(helperBytes) === bundledHelperSha256, "bundled native helper does not match its binding");
  for (const name of RUNTIME_BINARIES) {
    if (name === HELPER_PATH) continue;
    const binStat = direct(path.join(runtime, name), { allowRoot });
    check(
      (binStat.mode & 0o7022n) === 0n && (binStat.mode & 0o100n) !== 0n && (binStat.mode & 0o222n) === 0n,
      `bundled ${name} permissions are unsafe`,
    );
  }
  const executablePath = path.join(physicalApp, "Contents/MacOS", executable);
  const infoBytes = ownedBytes(path.join(physicalApp, "Contents/Info.plist"), 1 << 20, { allowRoot });
  const exeBytes = ownedBytes(executablePath, 256 << 20, { allowRoot });
  // Bundle identity distinguishes two App bundles even when both ship the exact same
  // native-helper binary (e.g., frontend/Rust engine update without helper changes).
  const bundleIdentitySha256 = sha256(Buffer.concat([
    Buffer.from(bundledHelperSha256 + "\0"),
    infoBytes,
    Buffer.from("\0"),
    exeBytes,
  ]));
  return {
    appPath: physicalApp,
    executable,
    executablePath,
    bundledHelperSha256,
    bundleIdentitySha256,
  };
}

function defaultHostOperations(root) {
  return {
    verifySignature(appPath) {
      const runtime = path.join(appPath, RUNTIME_SUBTREE);
      for (const name of RUNTIME_BINARIES) {
        success(command("/usr/bin/codesign", ["--verify", "--strict", path.join(runtime, name)], root),
          "bundled runtime signature check failed");
      }
      success(
        command("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=identifier "${officialId}"`, appPath], root),
        "installed App signature check failed",
      );
    },
    runningCount(executablePath) {
      return processRows(root).filter(row => row.exe === executablePath).length;
    },
    runningBundlePaths() {
      const script = `ObjC.import("AppKit");
        function run(args) {
          const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
          const paths = [];
          for (let i = 0; i < apps.count; i++) {
            const app = apps.objectAtIndex(i);
            const id = app.bundleIdentifier;
            if (!id || id.isNil() || ObjC.unwrap(id) !== args[0]) continue;
            const url = app.bundleURL;
            paths.push(url && !url.isNil() ? ObjC.unwrap(url.path) : "<unknown>");
          }
          return JSON.stringify(paths);
        }`;
      const out = success(command("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, officialId], root),
        "cannot observe running Coding Lights instances");
      return JSON.parse(out);
    },
    verifyConfig(helper) {
      success(command(helper, ["verify-hook-config"], root), "native Hook configuration check failed");
    },
    request: daemonRequest,
    stop(appPath) {
      return stopApp(appPath, root);
    },
    released() {
      return waitForReleasedPorts();
    },
    openApp(appPath) {
      success(command("/usr/bin/open", [appPath], root), "failed to launch Coding Lights.app");
    },
  };
}

function resolveCandidateApps(loc, expectedAppPath, appCandidates) {
  const base = appCandidates ?? [loc.installedApp];
  const candidates = expectedAppPath ? [expectedAppPath, ...base] : base;
  const seen = new Set();
  const found = [];
  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    const real = fs.realpathSync(candidate);
    if (seen.has(real)) continue;
    seen.add(real);
    found.push(candidate);
  }
  if (expectedAppPath) {
    check(exists(expectedAppPath), `Coding Lights.app not found at ${expectedAppPath}`);
  }
  check(found.length > 0, `Coding Lights.app is not installed in ${loc.applications}`);
  return found;
}

export async function checkLive({
  root,
  expectedAppPath,
  appPath,
  appCandidates,
  host,
} = {}) {
  privateDirectory(root, false);
  const loc = layout(root);
  const ports = { ...defaultHostOperations(root), ...host };
  const targetExpected = expectedAppPath ?? appPath ?? null;
  const candidates = resolveCandidateApps(loc, targetExpected, appCandidates);
  const inspected = candidates.map(candidate => {
    const info = inspectInstalledBundle(candidate);
    return { ...info, count: ports.runningCount(info.executablePath) };
  });
  // When using real host inspection (or custom runningBundlePaths), catch any extra
  // Coding Lights instance launched from outside /Applications (e.g. ~/Downloads or a mounted DMG).
  const checkWorkspaceBundles = !host?.runningCount || typeof host?.runningBundlePaths === "function";
  if (checkWorkspaceBundles) {
    const runningBundles = await ports.runningBundlePaths();
    check(runningBundles.length <= 1, "multiple Coding Lights app instances are running");
    if (runningBundles.length === 1) {
      const observedBundle = runningBundles[0];
      const matchesKnown = inspected.some(item => item.appPath === observedBundle);
      check(matchesKnown, `a different Coding Lights app instance is running at ${observedBundle}`);
    }
  }
  const runningTotal = inspected.reduce((sum, item) => sum + item.count, 0);
  check(runningTotal <= 1, "multiple Coding Lights app instances are running");
  const active = inspected.find(item => item.count === 1) ?? inspected[0];
  await ports.verifySignature(active.appPath);
  check(active.count === 1, "installed App is not running");
  if (targetExpected) {
    check(active.appPath === fs.realpathSync(targetExpected), "a different Coding Lights app instance is running");
  }

  const connections = readConnectionsState(loc.support);
  const bundledConnectBin = path.join(active.appPath, RUNTIME_SUBTREE, CONNECT_PATH);
  const customConnectors = readCustomConnectorIds(loc.support, { connectBin: bundledConnectBin });
  if (connections.enabledHosts.length === 0 && customConnectors.length === 0) {
    return {
      mode: "needs_setup",
      appPath: active.appPath,
      enabledHosts: [],
      customConnectors: [],
      helperUpToDate: null,
      projectCount: null,
    };
  }

  const tokenFile = path.join(loc.support, "daemon-access-token");
  check((direct(tokenFile).mode & 0o7777n) === 0o600n, "unsafe daemon credential");
  const token = resolveDaemonAccessToken({ env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenFile } });
  const health = await ports.request("health", token);
  check(health.ok === true && health.data?.status === "running", "daemon is not running");
  const projects = await ports.request("projects", token);
  check(projects.ok === true && Array.isArray(projects.data), "invalid projects response");
  if (connections.enabledHosts.length > 0) {
    check(projects.monitoring_ready === true, "monitoring collectors are not ready yet");
  }

  let helperUpToDate = null;
  if (connections.enabledHosts.length > 0) {
    const helperDir = path.join(loc.support, "native-hook-bin");
    privateDirectory(helperDir, true);
    const fixed = path.join(helperDir, path.basename(HELPER_PATH));
    check((direct(fixed).mode & 0o7777n) === 0o500n, "installed native helper is missing or has unsafe permissions");
    helperUpToDate = sha256(ownedBytes(fixed, 128 << 20)) === active.bundledHelperSha256;
    // Fail closed if the installed fixed helper does not match the verified signed bundle.
    check(helperUpToDate, "installed native helper does not match bundled app helper");
    await ports.verifyConfig(fixed);
  }

  return {
    mode: "ready",
    appPath: active.appPath,
    enabledHosts: connections.enabledHosts,
    customConnectors,
    helperUpToDate,
    projectCount: typeof projects.project_count === "number" ? projects.project_count : projects.data.length,
  };
}

function optionalLocalSigningIdentity(root) {
  const file = path.join(layout(root).support, "codesign-identity");
  if (!exists(file)) return "-";
  const stat = direct(file);
  check((stat.mode & 0o077n) === 0n, "local codesign identity file must be private");
  const value = ownedBytes(file, 256).toString("utf8").trim();
  check(value.length > 0 && value.length <= 128 && !value.startsWith("-") && !/[\x00-\x1f\x7f]/u.test(value),
    "invalid local codesign identity");
  return value;
}

export function parseInstallLocalArgs(args) {
  let yes = false;
  for (const arg of args) {
    if (arg === "--yes") {
      check(!yes, "Duplicate --yes option.");
      yes = true;
    } else {
      throw new Error("Expected install-local [--yes].");
    }
  }
  return { yes };
}

export async function preflightLocalInstall({
  root,
  yes = false,
  interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
} = {}) {
  check(yes || interactive, "Interactive confirmation is required (or pass --yes to install non-interactively).");
  privateDirectory(root, false);
  return {};
}

function readOptionalFixedHelperSha256(support) {
  if (!exists(support)) return null;
  const helperDir = path.join(support, "native-hook-bin");
  if (!exists(helperDir)) return null;
  privateDirectory(helperDir, true);
  const fixed = path.join(helperDir, path.basename(HELPER_PATH));
  if (!exists(fixed)) return null;
  check((direct(fixed).mode & 0o7777n) === 0o500n, "installed native helper has unsafe permissions");
  return sha256(ownedBytes(fixed, 128 << 20));
}

function restoreFixedHelperFromBundle(support, appPath, expectedSha256) {
  const helperDir = path.join(support, "native-hook-bin");
  privateDirectory(helperDir, true);
  const fixed = path.join(helperDir, path.basename(HELPER_PATH));
  const currentSha256 = exists(fixed) ? sha256(ownedBytes(fixed, 128 << 20)) : null;
  if (currentSha256 === expectedSha256) return;
  const bundled = path.join(appPath, RUNTIME_SUBTREE, HELPER_PATH);
  const bytes = ownedBytes(bundled, 128 << 20, { allowRoot: appPath === "/Applications/Coding Lights.app" });
  check(sha256(bytes) === expectedSha256, "prior bundled helper digest mismatch during rollback");
  const temp = path.join(helperDir, `.coding-lights-rollback-${process.pid}-${Date.now()}`);
  fs.writeFileSync(temp, bytes, { mode: 0o500, flag: "wx" });
  try {
    fs.chmodSync(temp, 0o500);
    fs.renameSync(temp, fixed);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore temp cleanup failure */ }
    throw error;
  }
}

async function pollLiveUntilReady({
  root,
  expectedAppPath,
  appCandidates,
  host,
  startupTimeoutMs,
  startupPollMs,
}) {
  const until = performance.now() + startupTimeoutMs;
  while (true) {
    try {
      return await checkLive({
        root,
        expectedAppPath,
        appCandidates,
        host,
      });
    } catch (error) {
      if (performance.now() >= until) throw error;
      await delay(startupPollMs);
    }
  }
}

export async function replaceInstalledApp({
  root,
  candidateDir,
  candidateDigest,
  appCandidates,
  host,
  verifyPublished = verifyCandidate,
  startupTimeoutMs = 35000,
  startupPollMs = 250,
} = {}) {
  check(typeof candidateDir === "string" && path.isAbsolute(candidateDir) && fs.realpathSync(candidateDir) === candidateDir,
    "candidate must be a direct physical directory");
  privateDirectory(candidateDir, false);
  const manifest = ownedBytes(path.join(candidateDir, "candidate.json"), 65536);
  check(sha256(manifest) === candidateDigest && JSON.parse(manifest).app?.variant === "official",
    "unapproved official candidate");
  const candidateApp = path.join(candidateDir, "Coding Lights.app");
  const proof = await verifyCandidate(candidateApp, manifest, candidateDigest, { publicBundle: true });
  check(proof.bundleIdentifier === officialId, "wrong official App identity");
  const candidateInfo = inspectInstalledBundle(candidateApp);

  privateDirectory(root, false);
  const loc = layout(root);
  if (loc.applications !== "/Applications" && !exists(loc.applications)) fs.mkdirSync(loc.applications, { mode: 0o700 });
  validateApplicationsDir(loc.applications);
  const ports = { ...defaultHostOperations(root), ...host };

  return withInstallLock(loc.applications, async () => {
    const replacing = exists(loc.installedApp);
    let priorInfo = null;
    let priorFixedHelperSha256 = null;
    let priorWasRunning = false;
    if (replacing) {
      const stat = fs.lstatSync(loc.installedApp);
      check(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o7022) === 0,
        "unsafe existing App destination");
      check(readPlist(path.join(loc.installedApp, "Contents/Info.plist")).CFBundleIdentifier === officialId,
        "foreign installed App");
      priorInfo = inspectInstalledBundle(loc.installedApp);
      priorWasRunning = ports.runningCount(priorInfo.executablePath) > 0;
      const currentFixed = readOptionalFixedHelperSha256(loc.support);
      if (currentFixed && currentFixed === priorInfo.bundledHelperSha256) {
        priorFixedHelperSha256 = currentFixed;
      }
    }

    const stage = fs.mkdtempSync(path.join(loc.applications, ".coding-lights-stage-"));
    fs.chmodSync(stage, 0o700);
    const stagedApp = path.join(stage, "Coding Lights.app");
    const bundledHelper = path.join(candidateApp, RUNTIME_SUBTREE, HELPER_PATH);
    let stoppedPriorApp = false;
    let publishAttempted = false;
    let swapped = false;
    let verifiedPublished = false;
    let launchedNewApp = false;
    let cleanupStage = true;

    function tryInspectBundleIdentity(bundlePath) {
      try {
        return exists(bundlePath)
          ? inspectInstalledBundle(bundlePath).bundleIdentitySha256
          : null;
      } catch {
        return null;
      }
    }

    async function relaunchPriorAndVerify() {
      // Always verify the prior App bundle signature BEFORE launching it.
      await ports.verifySignature(loc.installedApp);
      await ports.openApp(loc.installedApp);
      await pollLiveUntilReady({
        root,
        expectedAppPath: loc.installedApp,
        appCandidates,
        host,
        startupTimeoutMs,
        startupPollMs,
      });
    }

    async function rollbackToPriorApp(originalError) {
      if (launchedNewApp) {
        await ports.stop(loc.installedApp);
        await ports.released();
      }
      // Always use the already-verified candidate `bundledHelper` for atomic exchange rollback
      // rather than executing an unverified binary out of `stagedApp`.
      success(command(bundledHelper, ["publish-app", stage, loc.applications, "exchange"], root), "rollback failed");
      const restored = inspectInstalledBundle(loc.installedApp);
      check(restored.bundleIdentitySha256 === priorInfo.bundleIdentitySha256, "restored prior App identity mismatch");
      if (priorFixedHelperSha256) {
        restoreFixedHelperFromBundle(loc.support, loc.installedApp, priorFixedHelperSha256);
      }
      if (launchedNewApp || priorWasRunning) {
        await relaunchPriorAndVerify();
      } else {
        await ports.verifySignature(loc.installedApp);
      }
      return originalError;
    }

    try {
      // Stage and verify the candidate while the prior app is still running so
      // permission or disk errors fail before stopping the live app.
      copySealedApp(candidateApp, stagedApp, { publicBundle: true });
      await verifyCandidate(stagedApp, manifest, candidateDigest, { publicBundle: true });

      stoppedPriorApp = true;
      await ports.stop(loc.installedApp);
      await ports.released();

      publishAttempted = true;
      success(
        command(bundledHelper, ["publish-app", stage, loc.applications, replacing ? "exchange" : "new"], root),
        "atomic App publication failed",
      );
      swapped = true;
      await verifyPublished(loc.installedApp, manifest, candidateDigest, { publicBundle: true });
      verifiedPublished = true;

      await ports.openApp(loc.installedApp);
      launchedNewApp = true;
      const until = performance.now() + startupTimeoutMs;
      while (true) {
        try {
          const live = await checkLive({
            root,
            expectedAppPath: loc.installedApp,
            appCandidates,
            host,
          });
          await verifyCandidate(loc.installedApp, manifest, candidateDigest, { publicBundle: true });
          return { installedApp: loc.installedApp, manifestSha256: candidateDigest, live };
        } catch (error) {
          if (performance.now() >= until) {
            throw new Error(`App installed, but live smoke verification failed: ${error.message}`, { cause: error });
          }
          await delay(startupPollMs);
        }
      }
    } catch (error) {
      if (swapped) {
        if (replacing && exists(stagedApp)) {
          try {
            await rollbackToPriorApp(error);
            if (launchedNewApp || priorWasRunning) {
              throw new Error(
                `${error.message}; automatically rolled back to prior Coding Lights.app and verified recovery`,
                { cause: error },
              );
            }
          } catch (rollbackError) {
            if (rollbackError?.cause === error) throw rollbackError;
            cleanupStage = false;
            // Determine true on-disk swap state from full bundle identity (executable +
            // Info.plist + helper) so identical helpers never misreport bundle location.
            const installedIdentity = tryInspectBundleIdentity(loc.installedApp);
            const stagedIdentity = tryInspectBundleIdentity(stagedApp);
            const sameIdentityReinstall = priorInfo.bundleIdentitySha256 === candidateInfo.bundleIdentitySha256;
            const prefix = verifiedPublished
              ? "live smoke verification failed"
              : "atomic App verification failed";
            let summary;
            if (!sameIdentityReinstall && installedIdentity === priorInfo.bundleIdentitySha256) {
              summary = `${prefix} and rollback recovery did not complete; prior App was restored at ${loc.installedApp} (failed candidate preserved at ${stagedApp})`;
            } else if (!sameIdentityReinstall && stagedIdentity === priorInfo.bundleIdentitySha256) {
              summary = `${prefix} and rollback did not complete; prior App preserved at ${stagedApp}`;
            } else {
              summary = `${prefix} and rollback ended in an uncertain state; both ${loc.installedApp} and ${stagedApp} were preserved`;
            }
            throw new AggregateError([error, rollbackError], summary);
          }
        } else if (!replacing && exists(loc.installedApp)) {
          try {
            if (launchedNewApp) {
              await ports.stop(loc.installedApp);
              await ports.released();
            }
            removeTree(loc.installedApp);
          } catch (cleanupError) {
            cleanupStage = false;
            throw new AggregateError(
              [error, cleanupError],
              `fresh App verification failed and cleanup did not complete; inspect ${loc.installedApp}`,
            );
          }
        }
      } else if (publishAttempted && replacing && exists(stagedApp)) {
        // publish-app may have exchanged before exiting/timing out. Only remove
        // stage if stagedApp is still verified to be our untouched new candidate.
        let stageStillNewCandidate = false;
        try {
          await verifyCandidate(stagedApp, manifest, candidateDigest, { publicBundle: true });
          stageStillNewCandidate = true;
        } catch {
          stageStillNewCandidate = false;
        }
        if (!stageStillNewCandidate) {
          cleanupStage = false;
          throw new AggregateError(
            [error],
            `atomic App publication ended in an uncertain state; preserved staged App at ${stagedApp}`,
          );
        }
        // Pre-swap publish failed while `loc.installedApp` is still the intact prior App;
        // restart the prior App if it was running before we stopped it.
        if (stoppedPriorApp && priorWasRunning && tryInspectBundleIdentity(loc.installedApp) === priorInfo.bundleIdentitySha256) {
          try {
            await relaunchPriorAndVerify();
            throw new Error(
              `${error.message}; restarted prior Coding Lights.app and verified recovery`,
              { cause: error },
            );
          } catch (restartError) {
            if (restartError?.cause === error) throw restartError;
            throw new AggregateError(
              [error, restartError],
              `atomic App publication failed before swap and prior App restart did not complete; intact prior App remains at ${loc.installedApp}`,
            );
          }
        }
      } else if (publishAttempted && !replacing && exists(loc.installedApp)) {
        // Fresh RENAME_EXCL may have succeeded before post-rename sync/identity checks failed.
        try {
          removeTree(loc.installedApp);
        } catch (cleanupError) {
          cleanupStage = false;
          throw new AggregateError(
            [error, cleanupError],
            `fresh App publication ended in an uncertain state; inspect ${loc.installedApp}`,
          );
        }
      } else if (
        replacing
        && stoppedPriorApp
        && priorWasRunning
        && tryInspectBundleIdentity(loc.installedApp) === priorInfo.bundleIdentitySha256
      ) {
        // Stopped prior App but failed before publish (e.g. port release timeout);
        // restart the intact prior App instead of leaving the user offline.
        try {
          await relaunchPriorAndVerify();
          throw new Error(
            `${error.message}; restarted prior Coding Lights.app and verified recovery`,
            { cause: error },
          );
        } catch (restartError) {
          if (restartError?.cause === error) throw restartError;
          throw new AggregateError(
            [error, restartError],
            `pre-swap failure after stopping prior App and prior App restart did not complete; intact prior App remains at ${loc.installedApp}`,
          );
        }
      }
      throw error;
    } finally {
      if (cleanupStage) removeTree(stage);
    }
  });
}

async function promptLineOnStderr(question) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export async function installLocalFlow({
  root,
  builtApp,
  output,
  yes = false,
  interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  assemble = async ({ builtApp: app, output: out }) => {
    const signingIdentity = optionalLocalSigningIdentity(root);
    return assembleCandidate({
      builtApp: app,
      output: out,
      variant: "official",
      helper: process.env.CODING_LIGHT_NATIVE_HELPER,
      helperSha256: process.env.CODING_LIGHT_NATIVE_HELPER_SHA256,
      databaseReader: process.env.CODING_LIGHT_DATABASE_READER_BIN,
      databaseReaderSha256: process.env.CODING_LIGHT_DATABASE_READER_SHA256,
      connect: process.env.CODING_LIGHT_CONNECT_BIN,
      connectSha256: process.env.CODING_LIGHT_CONNECT_SHA256,
      signingIdentity,
      publicBundle: true,
    });
  },
  replace = (options) => replaceInstalledApp(options),
  confirm = async () => {
    const reply = await promptLineOnStderr("Replace /Applications/Coding Lights.app and relaunch? [y/N] ");
    return /^(?:y|yes)$/iu.test(reply);
  },
  logger = (line) => console.error(line),
} = {}) {
  await preflightLocalInstall({ root, yes, interactive });
  const digest = await assemble({ builtApp, output });
  check(typeof digest === "string" && /^[0-9a-f]{64}$/u.test(digest), "assembled candidate returned an invalid SHA-256 digest");
  try {
    logger(`\nPrepared official app bundle:\n  candidate: ${output}\n  manifestSha256: ${digest}`);
    logger("Planned local update:");
    logger("  - App: /Applications/Coding Lights.app (relaunch via LaunchServices)");
    logger("  - Host hooks, quotas, and Login Item: unchanged (managed inside Coding Lights Setup)");
    if (!yes) {
      const approved = await confirm({ candidate: output, manifestSha256: digest });
      if (!approved) {
        logger("\nInstallation cancelled; no system files were changed.");
        return { installed: false, cancelled: true, manifestSha256: digest };
      }
    }
    const result = await replace({ root, candidateDir: output, candidateDigest: digest });
    return { installed: true, cancelled: false, manifestSha256: digest, ...result };
  } finally {
    removeTree(output);
  }
}

function logLiveSummary(prefix, live) {
  if (live.mode === "ready") {
    const targets = [
      ...live.enabledHosts,
      ...(live.customConnectors?.length ? [`connectors(${live.customConnectors.join(", ")})`] : []),
    ];
    const helperNote = live.enabledHosts.length > 0 ? "; helper verified" : "";
    console.log(`${prefix} (ready: ${targets.join(", ")}; projects: ${live.projectCount}${helperNote})`);
  } else {
    console.log(`${prefix} (running in Setup mode; connect a tool inside Coding Lights Setup to start monitoring)`);
  }
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    const [action, ...args] = process.argv.slice(2);
    check(process.platform === "darwin" && process.getuid() !== 0, "macOS non-root user account is required");
    const home = os.userInfo().homedir;
    if (action === "preflight-local") {
      const parsed = parseInstallLocalArgs(args);
      console.log(JSON.stringify(await preflightLocalInstall({ root: home, ...parsed })));
    } else if (action === "install-local") {
      const [builtApp, output, ...rest] = args;
      check(typeof builtApp === "string" && typeof output === "string" && fs.realpathSync(path.dirname(output)) === path.dirname(output),
        "invalid candidate output");
      const parsed = parseInstallLocalArgs(rest);
      const outcome = await installLocalFlow({ root: home, builtApp, output, ...parsed });
      if (outcome.installed) {
        logLiveSummary("install-local passed", outcome.live);
      }
    } else if (action === "smoke") {
      check(args.length === 0 || (args.length === 1 && args[0] === "--live"), "Expected smoke [--live].");
      const live = await checkLive({ root: home });
      logLiveSummary("smoke --live passed", live);
    } else {
      throw new Error("invalid local action");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
