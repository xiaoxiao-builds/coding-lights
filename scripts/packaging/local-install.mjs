// Local account binding is confined to the CLI. Tests supply a physical temporary
// home and substitute only process, launchd, Grok Build and loopback observations.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { assembleCandidate, sha256, verifyCandidate } from "./sealed-app.mjs";
import { fingerprintArtifactTree, HELPER_PATH, RUNTIME_SUBTREE, VSIX_PATH } from "./runtime-app-integrity.mjs";
import { directLoopbackFetch, resolveDaemonAccessToken } from "../../packages/platform/src/shared/daemon-loopback.mjs";
import { assertUniqueJsonObjectKeys } from "../strict_json.mjs";
import { command, direct, exists, hostOperations, identity, matchesEnrolledLaunchdJob, privateDirectory, processRows,
  managedSettings, runTransaction, settingsCommand, success, withInstallLock } from "./install-transaction.mjs";

const check = (ok, message) => { if (!ok) throw new Error(message); };
const labels = Object.freeze({ monitor: "com.coding-lights.monitor", "claude-watcher": "com.coding-lights.claude-adapter",
  daemon: "com.coding-lights.daemon", login: "com.coding-lights.app" });
const roles = ["monitor", "claude-watcher", "daemon"];
const grokBuildApps = ["/Applications/Grok Build.app", "/Applications/Cursor.app"];
const grokBuildCliRelPaths = ["Contents/Resources/app/bin/grok-build", "Contents/Resources/app/bin/cursor"];
const officialId = "com.coding-lights.desktop";
const releaseName = /^release-\d{8}T\d{6}Z-[0-9a-f]{12}$/u;
const read = fs.readFileSync;

// Read bounded regular files through the descriptor whose identity was checked.
function ownedBytes(file, maximum) {
  const expected = direct(file);
  check(expected.size > 0n && expected.size <= maximum, "invalid local input size");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const same = other => ["dev", "ino", "uid", "mode", "size", "mtimeNs", "ctimeNs", "nlink"]
      .every(key => other[key] === expected[key]);
    check(same(fs.fstatSync(fd, { bigint: true })), "local input replaced");
    const bytes = read(fd);
    check(bytes.length === Number(expected.size) && same(fs.fstatSync(fd, { bigint: true })) && same(direct(file)),
      "local input changed during read");
    return bytes;
  } finally { fs.closeSync(fd); }
}

function plist(file) {
  return JSON.parse(success(command("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], "/", {
    input: ownedBytes(file, 1 << 20),
  }), "invalid managed plist"));
}

export function layout(root) {
  const support = path.join(root, "Library/Application Support/CodingLights");
  return { root, support, installedApp: path.join(root, "Applications/Coding Lights.app"),
    launchDir: path.join(root, "Library/LaunchAgents"), journal: path.join(support, "single-app-transactions") };
}

function checkLegacyAgent(value, role, support) {
  const dir = value.WorkingDirectory;
  check(typeof dir === "string" && path.dirname(dir) === path.join(support, "runtime-releases")
    && releaseName.test(path.basename(dir)) && path.normalize(dir) === dir, "unbound legacy service directory");
  if (exists(dir)) privateDirectory(dir, false);
  const args = role === "claude-watcher"
    ? [path.join(dir, "python/bin/python3.13"), "-I", "-B", "-S", path.join(dir, "adapters/claude-code/watcher.py")]
    : [path.join(dir, "bin/node"), path.join(dir, role === "monitor"
      ? "packages/platform/src/macos/monitor-supervisor.mjs" : "packages/daemon/dist/server.js")];
  check(!Object.hasOwn(value, "Program") && JSON.stringify(args) === JSON.stringify(value.ProgramArguments),
    "legacy LaunchAgent executable or arguments differ from the managed service");
}

function agentsAt({ launchDir, support }) {
  return [...roles, "login"].map(role => {
    const file = path.join(launchDir, labels[role] + ".plist");
    if (!exists(file)) return { role, file, identity: null };
    const before = identity(file);
    const value = plist(file);
    check(value.Label === labels[role] && before === identity(file), "unexpected LaunchAgent identity");
    if (role !== "login") checkLegacyAgent(value, role, support);
    return { role, file, identity: before };
  });
}

export function legacyInputs(support) {
  const releases = path.join(support, "runtime-releases");
  const fixed = path.join(support, "claude-hook-dispatcher.py");
  if (exists(fixed)) direct(fixed);
  const legacy = { claude_dispatcher: fixed, claude_interpreters: [], claude_scripts: [], grok_build_nodes: [], grok_build_scripts: [] };
  const scripts = ["session_end", "cwd_changed", "notification", "permission_request", "user_prompt_submit",
    "post_tool_use", "post_tool_use_failure", "autonomous_lifecycle", "stop", "stop_failure"];
  if (exists(releases)) {
    privateDirectory(releases, false);
    for (const name of fs.readdirSync(releases).filter(name => releaseName.test(name))) {
      const dir = path.join(releases, name);
      privateDirectory(dir, false);
      for (const [key, relative] of [["claude_interpreters", "python/bin/python3.13"], ["grok_build_nodes", "bin/node"],
        ["grok_build_scripts", "adapters/grok-build/hooks/status.mjs"], ["grok_build_scripts", "adapters/grok-build/hooks/workspace-wake.mjs"],
        ...scripts.map(script => ["claude_scripts", "adapters/claude-code/hooks/" + script + ".py"])]) {
        const file = path.join(dir, relative);
        if (exists(file)) { direct(file); legacy[key].push(file); }
      }
    }
  }
  return legacy;
}

function baselineArchive(loc) {
  const current = path.join(loc.installedApp, RUNTIME_SUBTREE, VSIX_PATH);
  if (exists(current)) { direct(current); return current; }
  const pointer = path.join(loc.support, "active-runtime.json");
  if (!exists(pointer)) return null;
  const name = JSON.parse(ownedBytes(pointer, 8192)).release;
  check(typeof name === "string" && releaseName.test(name), "legacy release pointer escapes managed releases");
  const file = path.join(loc.support, "runtime-releases", name, "adapters/grok-build/coding-lights-workspace.vsix");
  if (!exists(file)) return null;
  direct(file);
  return file;
}

function isNormalizedAbsolutePosixPath(dir) {
  if (typeof dir !== "string" || !dir.startsWith("/") || dir === "/" || dir.endsWith("/")) return false;
  if (Buffer.byteLength(dir) > 4096 || /[\x00-\x1f\x7f:]/u.test(dir) || dir.includes("//")) return false;
  return !dir.split("/").slice(1).some(segment => segment === "." || segment === "..");
}

function assertPhysicalAncestors(dir) {
  let cursor = path.posix.dirname(dir);
  while (true) {
    let info;
    try {
      info = fs.lstatSync(cursor);
    } catch (error) {
      if (error?.code === "ENOENT" && cursor !== "/") {
        cursor = path.posix.dirname(cursor);
        continue;
      }
      throw error;
    }
    check(!info.isSymbolicLink() && info.isDirectory() && fs.realpathSync(cursor) === cursor,
      "expected distinct absolute physical project directories");
    return;
  }
}

function validateSearchRootsBytes(bytes) {
  assertUniqueJsonObjectKeys(bytes.toString());
  const config = JSON.parse(bytes);
  const roots = config.project_search_roots;
  check(bytes.length <= 32768 && Object.keys(config).length === 2 && config.schema_version === 1 &&
    Array.isArray(roots) && roots.length && roots.length <= 32 && new Set(roots).size === roots.length &&
    roots.every(isNormalizedAbsolutePosixPath),
  "expected distinct absolute physical project directories");
  const missing = [];
  for (const dir of roots) {
    let info;
    try {
      info = fs.lstatSync(dir);
    } catch (error) {
      if (error?.code === "ENOENT") {
        assertPhysicalAncestors(dir);
        missing.push(dir);
        continue;
      }
      throw error;
    }
    check(!info.isSymbolicLink() && info.isDirectory() && fs.realpathSync(dir) === dir,
      "expected distinct absolute physical project directories");
  }
  return { roots, missing };
}

export function searchRoots(loc, explicit) {
  const file = path.join(loc.support, "native-hook-roots.json");
  if (exists(file)) {
    check((direct(file).mode & 0o7777n) === 0o600n, "unsafe search roots permissions");
    const existingBytes = ownedBytes(file, 32768);
    const { missing } = validateSearchRootsBytes(existingBytes);
    if (missing.length === 0) return existingBytes;
    check(typeof explicit === "string" && explicit.length,
      "saved project search roots contain missing directories; pass --project-search-roots to update");
  }
  const old = path.join(loc.launchDir, labels["claude-watcher"] + ".plist");
  const value = explicit ?? (exists(old) ? plist(old).EnvironmentVariables?.CODING_LIGHT_PROJECT_SEARCH_ROOTS : null);
  check(typeof value === "string" && value.length, "supply --project-search-roots for the first installation");
  const bytes = Buffer.from(JSON.stringify({ schema_version: 1, project_search_roots: value.split(":") }) + "\n");
  const { missing } = validateSearchRootsBytes(bytes);
  check(missing.length === 0, "expected distinct absolute physical project directories");
  return bytes;
}

export async function daemonRequest(endpoint, token, transport = directLoopbackFetch) {
  check(endpoint === "health" || endpoint === "projects", "unexpected live endpoint");
  const response = await transport("http://127.0.0.1:8765/" + endpoint, { redirect: "error",
    headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(5000) });
  check(response.status === 200, "daemon " + endpoint + " rejected the local credential");
  return response.json();
}

function findGrokBuildInstall() {
  for (const app of grokBuildApps) {
    if (!exists(app)) continue;
    const cli = grokBuildCliRelPaths.map(rel => path.join(app, rel)).find(candidate => exists(candidate)) ?? null;
    return { app, cli };
  }
  return null;
}

function systemPorts(loc) {
  const { root, launchDir, installedApp } = loc;
  const quietGrokBuild = () => check(!processRows(root).some(row =>
    row.exe.endsWith("/Cursor.app/Contents/MacOS/Cursor")
    || row.exe.endsWith("/Grok Build.app/Contents/MacOS/Cursor"),
  ), "quit Grok Build before changing its managed extension");
  const ports = hostOperations(root, null, { labels, launchDir, extensions: path.join(root, ".cursor/extensions"),
    cli(args) {
      quietGrokBuild();
      const found = findGrokBuildInstall();
      const grokBuildCli = found?.cli;
      check(typeof grokBuildCli === "string" && fs.realpathSync(grokBuildCli) === grokBuildCli && fs.statSync(grokBuildCli).isFile(),
        "invalid Grok Build CLI");
      return command(grokBuildCli, args, root);
    } });
  return { ...ports,
    hasGrokBuild() {
      const found = findGrokBuildInstall();
      if (!found) return false;
      check(typeof found.cli === "string", "Grok Build installation lacks its CLI");
      quietGrokBuild();
      return true;
    },
    running(executable, login) {
      const listing = success(command("/bin/launchctl", ["print", "gui/" + process.getuid() + "/" + labels.login], root),
        "single App job unavailable");
      const pid = Number(/^\s*pid = (\d+)$/mu.exec(listing)?.[1]);
      const executablePath = path.join(installedApp, "Contents/MacOS", executable);
      const rows = processRows(root).filter(row => row.exe === executablePath);
      return matchesEnrolledLaunchdJob(listing, login, executablePath) && rows.length === 1 && rows[0].pid === pid;
    },
    verifyConfig(helper) { success(command(helper, ["verify-hook-config"], root), "native Hook configuration failed"); },
    request: daemonRequest,
  };
}

function validateLogin(loc, proof) {
  const login = path.join(loc.launchDir, labels.login + ".plist");
  const value = plist(login);
  check(Object.keys(value).sort().join() === "KeepAlive,Label,ProgramArguments,RunAtLoad"
    && value.Label === labels.login && value.RunAtLoad === true && value.KeepAlive === false
    && Array.isArray(value.ProgramArguments) && value.ProgramArguments.length === 1
    && value.ProgramArguments[0] === path.join(loc.installedApp, "Contents/MacOS", proof.executable), "invalid single App login item");
  return login;
}

export async function checkLive(loc, proof, ports, tx) {
  const login = validateLogin(loc, proof);
  for (const role of roles) {
    check(!exists(path.join(loc.launchDir, labels[role] + ".plist")) && await ports.absent(labels[role]), "legacy service remains: " + role);
  }
  check(await ports.running(proof.executable, login), "installed App is not running from the login item");
  const tokenFile = path.join(loc.support, "daemon-access-token");
  check((direct(tokenFile).mode & 0o7777n) === 0o600n, "unsafe daemon credential");
  const token = resolveDaemonAccessToken({ env: { CODING_LIGHT_ACCESS_TOKEN_FILE: tokenFile } });
  const health = await ports.request("health", token);
  check(health.ok === true && health.data?.status === "running", "daemon is not running");
  const projects = await ports.request("projects", token);
  check(projects.ok === true && Array.isArray(projects.data), "invalid projects response");
  const fixed = path.join(loc.support, "native-hook-bin", path.basename(HELPER_PATH));
  check((direct(fixed).mode & 0o7777n) === 0o500n && identity(fixed).endsWith(":" + proof.helperSha256), "installed helper changed");
  await ports.verifyConfig(fixed);
  const legacy = legacyInputs(loc.support);
  const input = JSON.parse(ownedBytes(path.join(tx, "inputs"), 65536));
  const auditInputs = input.grokBuildHooks === undefined && exists(path.join(tx, "grok-build"))
    ? { ...input, grokBuildHooks: true }
    : input;
  for (const { client, receipt } of managedSettings(auditInputs)) {
    settingsCommand({ root: loc.root, fixed, bundled: fixed, helperSha256: proof.helperSha256, tx, legacy },
      "audit", client, receipt);
  }
}

function ensureDirs(loc, { codexHooks, grokBuildHooks }) {
  // Check each parent before creating its child. Never follow a redirect at
  // a missing leaf or recursively create an unchecked account path.
  for (const [relative, strict] of [["Library", false], ["Library/Application Support", false],
    ["Library/Application Support/CodingLights", true], ["Library/Application Support/CodingLights/native-hook-bin", true],
    ["Library/Application Support/CodingLights/single-app-transactions", true], ["Library/LaunchAgents", false],
    ["Applications", false], [".claude", true], ...(grokBuildHooks ? [[".cursor", true]] : []),
    ...(codexHooks ? [[".codex", false]] : [])]) {
    const dir = path.join(loc.root, relative);
    if (!exists(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    privateDirectory(dir, strict);
  }
}

function journalState(journal) {
  if (!exists(journal)) return { next: 1 };
  privateDirectory(journal);
  let installed, pending, next = 1;
  for (const name of fs.readdirSync(journal).sort()) {
    check(!pending && /^\d{8}$/u.test(name) && Number(name) === next++, "unexpected install journal");
    const tx = path.join(journal, name);
    privateDirectory(tx);
    if (exists(path.join(tx, "rolled-back"))) continue;
    if (!exists(path.join(tx, "installed"))) {
      check(!exists(path.join(tx, "switching")), "service switch started; preserve the transaction for sealed recovery");
      pending = tx;
      continue;
    }
    installed = exists(path.join(tx, "uninstalled")) ? null : tx;
  }
  return { next, installed, pending };
}

async function authenticated(app, manifest, digest, options) {
  check(sha256(manifest) === digest && JSON.parse(manifest).app?.variant === "official", "unapproved official candidate");
  const proof = await verifyCandidate(app, manifest, digest, options);
  check(proof.bundleIdentifier === officialId, "wrong official App identity");
  return proof;
}

export async function localTransaction({ root, action, candidate, candidateDigest, explicit, codexHooks = false, host }) {
  check(["install", "uninstall", "smoke"].includes(action), "invalid local action");
  let manifest, proof, app;
  if (action === "install") {
    check(path.isAbsolute(candidate) && fs.realpathSync(candidate) === candidate, "candidate must be a direct physical directory");
    privateDirectory(candidate, false);
    manifest = ownedBytes(path.join(candidate, "candidate.json"), 65536);
    app = path.join(candidate, "Coding Lights.app");
    proof = await authenticated(app, manifest, candidateDigest);
  }
  privateDirectory(root, false);
  const loc = layout(root);
  const ports = host ?? systemPorts(loc);
  return withInstallLock(root, async () => {
    const state = journalState(loc.journal);
    check(!state.pending || action === "install", "resume preparation with the same approved candidate");
    let previous;
    let previousInputs;
    if (state.installed) {
      const bytes = ownedBytes(path.join(state.installed, "candidate.json"), 65536);
      const input = JSON.parse(ownedBytes(path.join(state.installed, "inputs"), 65536));
      const digest = input.candidateDigest;
      codexHooks ||= input.codexHooks === true;
      previousInputs = {
        ...input,
        ...(input.grokBuildHooks === undefined && exists(path.join(state.installed, "grok-build"))
          ? { previousGrokBuildReceipt: true }
          : {}),
      };
      const removing = exists(path.join(state.installed, "uninstalling"));
      check(!removing || action === "uninstall", "resume the interrupted uninstall before installing again");
      const installed = removing && !exists(loc.installedApp) ? path.join(state.installed, "uninstalled.app") : loc.installedApp;
      previous = await authenticated(installed, bytes, digest, { allowHistoricalArtifacts: action !== "smoke" });
      if (action !== "install") {
        proof = previous; app = installed; manifest = bytes; candidateDigest = digest;
      }
    }
    if (action !== "install") check(previous, "no recorded single App installation");
    if (action === "smoke") return checkLive(loc, proof, ports, state.installed);
    await ports.quiet();
    const hasGrokBuild = await ports.hasGrokBuild();
    const agents = agentsAt(loc);
    const oldLogin = agents.pop();
    if (oldLogin.identity) {
      const executable = plist(path.join(loc.installedApp, "Contents/Info.plist")).CFBundleExecutable;
      check(typeof executable === "string" && /^[a-zA-Z0-9_-]+$/u.test(executable), "invalid old App executable");
      validateLogin(loc, { executable });
    }
    let oldAppSha256 = previous?.appTreeSha256 ?? null;
    if (!previous && exists(loc.installedApp)) {
      check(plist(path.join(loc.installedApp, "Contents/Info.plist")).CFBundleIdentifier === officialId, "foreign installed App");
      success(command("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=identifier \"" + officialId + "\"", loc.installedApp], root),
        "legacy App signature failed");
      oldAppSha256 = (await fingerprintArtifactTree(loc.installedApp, { requireSealed: false })).sha256;
    }
    let previousHelper = previous?.helperSha256;
    if (!previous && oldLogin.identity) {
      const helper = path.join(loc.installedApp, RUNTIME_SUBTREE, HELPER_PATH);
      previousHelper = sha256(ownedBytes(helper, 128 << 20));
    }
    const legacy = legacyInputs(loc.support);
    const rootsBytes = action === "install" ? searchRoots(loc, explicit) : null;
    const oldVsix = hasGrokBuild && action === "install" ? (baselineArchive(loc) ?? path.join(app, RUNTIME_SUBTREE, VSIX_PATH)) : null;
    const tx = action === "install" ? path.join(loc.journal, String(state.next).padStart(8, "0")) : state.installed;
    await ports.quiet();
    if (action === "install") ensureDirs(loc, { codexHooks, grokBuildHooks: hasGrokBuild });
    async function confirmStartup() {
      const until = performance.now() + 20000;
      while (true) {
        try { await checkLive(loc, proof, ports, tx); return; }
        catch (error) {
          if (performance.now() >= until) throw error;
          await delay(250);
        }
      }
    }
    const transaction = { ...loc, action, app, manifest, proof, candidateDigest, bindings: { candidateDigest }, tx,
      loginLabel: labels.login, oldLogin, agents, legacy, oldVsix, rootsBytes, oldAppSha256,
      codexHooks, previousHelper, previousInputs, hasGrokBuild, ports, official: true, confirmStartup };
    if (state.pending) {
      await runTransaction({ ...transaction, tx: state.pending, action: "rollback" });
    }
    return runTransaction(transaction);
  });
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

function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function formatInstallCommand(candidateDir, manifestSha256, { roots, codexHooks = false } = {}) {
  const rootsArg = roots ? shellSingleQuote(roots) : '"/absolute/path/to/projects"';
  const codexArg = codexHooks ? " --codex-hooks" : "";
  return `./run install --candidate ${shellSingleQuote(candidateDir)} --manifest-sha256 ${manifestSha256} --project-search-roots ${rootsArg}${codexArg}`;
}

export function parseInstallLocalArgs(args) {
  let explicit;
  let codexHooks = false;
  let yes = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--project-search-roots") {
      const value = args[i + 1];
      check(explicit === undefined && typeof value === "string" && value.length > 0 && !value.startsWith("-"),
        "Expected install-local [--project-search-roots <paths>] [--codex-hooks] [--yes].");
      explicit = value;
      i += 1;
    } else if (arg === "--codex-hooks") {
      check(!codexHooks, "Duplicate --codex-hooks option.");
      codexHooks = true;
    } else if (arg === "--yes") {
      check(!yes, "Duplicate --yes option.");
      yes = true;
    } else {
      throw new Error("Expected install-local [--project-search-roots <paths>] [--codex-hooks] [--yes].");
    }
  }
  return { explicit, codexHooks, yes };
}

async function promptLineOnStderr(question) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function priorCodexHooksEnabled(loc) {
  try {
    const state = journalState(loc.journal);
    if (!state.installed) return false;
    const input = JSON.parse(ownedBytes(path.join(state.installed, "inputs"), 65536));
    return input?.codexHooks === true;
  } catch {
    return false;
  }
}

function resolveInstallLocalRoots(loc, explicit) {
  const bytes = searchRoots(loc, explicit);
  const roots = JSON.parse(bytes.toString("utf8")).project_search_roots;
  if (explicit !== undefined) {
    const requested = explicit.split(":");
    const matchesSaved = requested.length === roots.length && requested.every((dir, i) => dir === roots[i]);
    check(
      matchesSaved,
      `saved project search roots already exist and remain valid (${roots.join(":")}); omit --project-search-roots to reuse them`,
    );
  }
  return roots;
}

export async function preflightLocalInstall({
  root,
  explicit,
  yes = false,
  interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  promptRoots = () => promptLineOnStderr("Project directories to monitor (colon-separated absolute paths): "),
} = {}) {
  check(yes || interactive, "Interactive confirmation is required (or pass --yes to install non-interactively).");
  const loc = layout(root);
  let resolvedExplicit = explicit;
  let roots;
  try {
    roots = resolveInstallLocalRoots(loc, resolvedExplicit);
  } catch (error) {
    const canPrompt = resolvedExplicit === undefined && interactive
      && (error.message.includes("supply --project-search-roots")
        || error.message.includes("saved project search roots contain missing directories"));
    if (!canPrompt) throw error;
    const answer = await promptRoots();
    check(typeof answer === "string" && answer.length > 0, "Project search roots are required for installation.");
    resolvedExplicit = answer;
    roots = resolveInstallLocalRoots(loc, resolvedExplicit);
  }
  return {
    explicit: resolvedExplicit,
    roots,
  };
}

export async function installLocalFlow({
  root,
  builtApp,
  output,
  explicit,
  codexHooks = false,
  yes = false,
  interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
  assemble = async ({ builtApp: app, output: out }) => {
    const signingIdentity = optionalLocalSigningIdentity(root);
    return assembleCandidate({
      builtApp: app,
      output: out,
      node: process.execPath,
      variant: "official",
      helper: process.env.CODING_LIGHT_NATIVE_HELPER,
      helperSha256: process.env.CODING_LIGHT_NATIVE_HELPER_SHA256,
      signingIdentity,
    });
  },
  install = (options) => localTransaction(options),
  smoke = (options) => localTransaction(options),
  confirm = async () => {
    const reply = await promptLineOnStderr("Quit Claude, cursor-agent, and Grok Build before continuing. Proceed with installation? [y/N] ");
    return /^(?:y|yes)$/iu.test(reply);
  },
  logger = (line) => console.error(line),
} = {}) {
  check(yes || interactive, "Interactive confirmation is required (or pass --yes to install non-interactively).");
  const loc = layout(root);
  const roots = resolveInstallLocalRoots(loc, explicit);
  const retainedCodexHooks = !codexHooks && priorCodexHooksEnabled(loc);
  const effectiveCodexHooks = codexHooks || retainedCodexHooks;
  const digest = await assemble({ builtApp, output });
  check(typeof digest === "string" && /^[0-9a-f]{64}$/u.test(digest), "assembled candidate returned an invalid SHA-256 digest");
  const installCommand = formatInstallCommand(output, digest, { roots: roots.join(":"), codexHooks: effectiveCodexHooks });
  logger(`\nPrepared sealed candidate:\n  candidate: ${output}\n  manifestSha256: ${digest}`);
  logger("Planned local installation:");
  logger("  - App: ~/Applications/Coding Lights.app + user Login Item");
  logger(`  - Project search roots: ${roots.join(":")}`);
  logger(
    "  - Managed hooks: ~/.claude/settings.json"
    + (effectiveCodexHooks ? (retainedCodexHooks ? ", ~/.codex/hooks.json (retained from previous install)" : ", ~/.codex/hooks.json") : "")
    + " (plus ~/.cursor/hooks.json if Grok Build / Cursor is detected)",
  );
  if (!yes) {
    const approved = await confirm({ candidate: output, manifestSha256: digest, roots, codexHooks: effectiveCodexHooks });
    if (!approved) {
      logger(`\nInstallation cancelled; no system files were changed.\nTo install this candidate later:\n  ${installCommand}\n`);
      return { installed: false, cancelled: true, candidate: output, manifestSha256: digest, installCommand };
    }
  }
  const installResult = await install({
    root,
    action: "install",
    candidate: output,
    candidateDigest: digest,
    explicit,
    codexHooks,
  });
  try {
    await smoke({ root, action: "smoke" });
  } catch (error) {
    throw new Error(`Installation completed, but live smoke verification failed: ${error.message}`, { cause: error });
  }
  return { installed: true, cancelled: false, candidate: output, manifestSha256: digest, installCommand, installResult };
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    const [action, ...args] = process.argv.slice(2);
    check(process.platform === "darwin" && process.getuid() !== 0, "macOS non-root user account is required");
    if (action === "assemble") {
      const [builtApp, output, nodeArchive] = args;
      check((args.length === 2 || args.length === 3) && fs.realpathSync(path.dirname(output)) === path.dirname(output), "invalid candidate output");
      const signingIdentity = optionalLocalSigningIdentity(os.userInfo().homedir);
      const digest = await assembleCandidate({ builtApp, output, nodeArchive, node: process.execPath, variant: "official",
        helper: process.env.CODING_LIGHT_NATIVE_HELPER, helperSha256: process.env.CODING_LIGHT_NATIVE_HELPER_SHA256,
        signingIdentity });
      const installCommand = formatInstallCommand(output, digest);
      console.log(JSON.stringify({ candidate: output, manifestSha256: digest, installCommand }));
      console.error(`\nNext step (replace project path, then run):\n  ${installCommand}\n`);
    } else if (action === "preflight-local") {
      const parsed = parseInstallLocalArgs(args);
      const result = await preflightLocalInstall({ root: os.userInfo().homedir, ...parsed });
      console.log(JSON.stringify(result));
    } else if (action === "install-local") {
      const [builtApp, output, ...rest] = args;
      check(typeof builtApp === "string" && typeof output === "string" && fs.realpathSync(path.dirname(output)) === path.dirname(output), "invalid candidate output");
      const parsed = parseInstallLocalArgs(rest);
      const outcome = await installLocalFlow({
        root: os.userInfo().homedir,
        builtApp,
        output,
        ...parsed,
      });
      if (outcome.installed) {
        const targets = ["~/.claude/settings.json (Claude)"];
        if (outcome.installResult?.grokBuildHooks) targets.push("~/.cursor/hooks.json (Grok Build / Cursor)");
        if (outcome.installResult?.codexHooks) targets.push("~/.codex/hooks.json (Codex)");
        console.log("Managed host hooks: " + targets.join(", "));
        if (outcome.installResult?.codexHooks) console.log("Configured ~/.codex/hooks.json; review and trust it in Codex Settings -> Hooks (or /hooks in CLI).");
        console.log("install-local passed (live smoke verified)");
      }
    } else {
      const result = await localTransaction({ root: os.userInfo().homedir, action, candidate: args[1], candidateDigest: args[3], explicit: args[4] === "--project-search-roots" ? args[5] : undefined,
        codexHooks: action === "install" && args.at(-1) === "--codex-hooks" });
      if (action === "install") {
        const targets = ["~/.claude/settings.json (Claude)"];
        if (result?.grokBuildHooks) targets.push("~/.cursor/hooks.json (Grok Build / Cursor)");
        if (result?.codexHooks) targets.push("~/.codex/hooks.json (Codex)");
        console.log("Managed host hooks: " + targets.join(", "));
        if (result?.codexHooks) console.log("Configured ~/.codex/hooks.json; review and trust it in Codex Settings -> Hooks (or /hooks in CLI).");
      }
      console.log(action + " passed");
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
