import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import net from "node:net";
import dgram from "node:dgram";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { copySealedApp, sha256, verifyCandidate } from "./sealed-app.mjs";
import { fingerprintArtifactTree, HELPER_PATH, readOwnedRuntimeConfig, RUNTIME_SUBTREE, VSIX_PATH } from "./runtime-app-integrity.mjs";
import { createGrokBuildInstallPlan, GROK_BUILD_EXTENSION_ID, parseGrokBuildCliVersion, readInstalledGrokBuildFiles,
  verifyGrokBuildInstallReceipt, verifyGrokBuildPreActivation } from "./grok-build-vsix.mjs";

const read = fs.readFileSync;
const check = (ok, message) => { if (!ok) throw new Error(message); };
const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");


export function privateDirectory(dir, strict = true) {
  const stat = fs.lstatSync(dir);
  check(fs.realpathSync(dir) === dir && stat.isDirectory() && stat.uid === process.getuid()
    && (strict ? (stat.mode & 0o7777) === 0o700 : (stat.mode & 0o7022) === 0), "unsafe isolation directory");
}
export function direct(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  check(fs.realpathSync(file) === file && stat.isFile() && stat.nlink === 1n
    && stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o7022n), "unsafe transaction file");
  return stat;
}
function syncDirectory(dir) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function moveDirectory(from, to) {
  const stat = fs.lstatSync(from);
  check(stat.isDirectory() && !stat.isSymbolicLink(), "expected direct directory for atomic swap");
  const mode = stat.mode & 0o7777;
  // Cross-directory rename updates the moved directory's ".." entry on macOS/POSIX.
  if ((mode & 0o200) === 0) fs.chmodSync(from, mode | 0o200);
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((mode & 0o200) === 0) try { fs.chmodSync(from, mode); } catch { /* preserve primary error */ }
    throw error;
  }
  if ((mode & 0o200) === 0) fs.chmodSync(to, mode);
}
function record(dir, name, value) {
  privateDirectory(dir);
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
  syncDirectory(dir);
}
export function checkedJson(file, digest) {
  direct(file);
  const bytes = read(file);
  check(sha256(bytes) === digest, "unapproved transaction input");
  return JSON.parse(bytes);
}
export function command(program, args, root, options = {}) {
  return spawnSync(program, args, { cwd: "/", env: { HOME: root, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
    timeout: 30000, maxBuffer: 1 << 20, encoding: "utf8", ...options });
}
export function success(result, label) {
  check(result.status === 0 && !result.error, label);
  return result.stdout;
}
export function identity(file, expectedBytes) {
  const stat = direct(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stable = other => ["dev", "ino", "size", "mode", "uid", "nlink", "mtimeNs", "ctimeNs"]
      .every(key => stat[key] === other[key]);
    check(stable(fs.fstatSync(fd, { bigint: true })), "transaction object changed at open");
    const digest = sha256(read(fd));
    check(stable(direct(file)) && stable(fs.fstatSync(fd, { bigint: true })), "transaction object changed at read");
    if (expectedBytes) check(digest === sha256(expectedBytes), "unexpected transaction object content");
    return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, digest].join(":");
  } finally { fs.closeSync(fd); }
}

// File publication is no-clobber unless replacement is explicitly permitted.
// The staged inode (and any replaced original) is journalled before replacing
// the visible path so a crash on either side is recoverable on rollback.
export function publish(tx, name, file, bytes, mode, privateParent = true, { allowReplace = false } = {}) {
  privateDirectory(path.dirname(file), privateParent);
  if (fs.existsSync(file)) {
    const stat = direct(file);
    check(Number(stat.mode & 0o7777n) === mode, "occupied install destination");
    const existing = read(file);
    if (existing.equals(bytes)) {
      record(tx, name, { keep: true, identity: identity(file, bytes) });
      return;
    }
    check(allowReplace, "occupied install destination");
    const previousIdentity = identity(file, existing);
    const previous = path.join(tx, name + ".previous");
    fs.writeFileSync(previous, existing, { mode, flag: "wx", flush: true });
    const stage = path.join(tx, name + ".staged");
    fs.writeFileSync(stage, bytes, { mode, flag: "wx", flush: true });
    record(tx, name, { keep: false, replaced: true, previousIdentity, identity: identity(stage, bytes) });
    check(identity(file) === previousIdentity, "transaction destination changed before replacement");
    fs.renameSync(stage, file);
    syncDirectory(path.dirname(file));
    syncDirectory(tx);
    return;
  }
  const stage = path.join(tx, name + ".staged");
  fs.writeFileSync(stage, bytes, { mode, flag: "wx", flush: true });
  record(tx, name, { keep: false, identity: identity(stage) });
  fs.linkSync(stage, file);
  fs.unlinkSync(stage);
  syncDirectory(path.dirname(file));
  syncDirectory(tx);
}

export function withdraw(tx, name, file, privateParent = true) {
  const receipt = path.join(tx, name);
  if (!fs.existsSync(receipt)) return;
  direct(receipt);
  const prior = JSON.parse(read(receipt));
  if (prior.keep) return;
  privateDirectory(path.dirname(file), privateParent);
  if (prior.replaced) {
    const previous = path.join(tx, name + ".previous");
    const previousBytes = read(previous);
    const previousDigest = prior.previousIdentity.split(":").at(-1);
    check(sha256(previousBytes) === previousDigest, "saved original transaction file changed");
    const stage = path.join(tx, name + ".staged");
    if (fs.lstatSync(stage, { throwIfNoEntry: false })) fs.unlinkSync(stage);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      const currentId = identity(file);
      if (currentId === prior.previousIdentity || currentId.endsWith(":" + previousDigest)) return;
      check(currentId === prior.identity, "transaction file changed; retained");
    } else {
      throw new Error("transaction file missing; retained");
    }
    const restore = path.join(tx, name + ".restore");
    if (fs.lstatSync(restore, { throwIfNoEntry: false })) fs.unlinkSync(restore);
    const mode = Number(BigInt(prior.previousIdentity.split(":")[2]) & 0o7777n);
    fs.writeFileSync(restore, previousBytes, { mode, flag: "wx", flush: true });
    fs.renameSync(restore, file);
    syncDirectory(path.dirname(file));
    syncDirectory(tx);
    return;
  }
  const stage = path.join(tx, name + ".staged");
  if (fs.existsSync(stage) && fs.existsSync(file)) {
    const a = fs.lstatSync(stage), b = fs.lstatSync(file);
    if (a.dev === b.dev && a.ino === b.ino) fs.unlinkSync(stage);
  }
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  check(identity(file) === prior.identity, "transaction file changed; retained");
  const saved = path.join(tx, name + ".removed");
  check(!fs.existsSync(saved), "quarantine already occupied");
  fs.renameSync(file, saved);
  if (identity(saved) !== prior.identity) {
    fs.linkSync(saved, file);
    fs.unlinkSync(saved);
    throw new Error("concurrent file save; retained");
  }
  syncDirectory(path.dirname(file));
  syncDirectory(tx);
}

export function processRows(root) {
  const output = success(command("/bin/ps", ["-ww", "-U", String(process.getuid()), "-o", "pid=,comm="], root),
    "cannot establish process quiescence");
  const rows = output.trim().split("\n").map(line => /^\s*(\d+)\s+(.+)$/u.exec(line));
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

function enrolledPlistProgram(plist, label) {
  if (!exists(plist)) return null;
  const stat = direct(plist);
  check(stat.size > 0n && stat.size <= (1n << 20n), "invalid enrolled LaunchAgent plist");
  const parsed = JSON.parse(success(command("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], "/", {
    input: read(plist),
  }), "invalid enrolled LaunchAgent plist"));
  return parsed?.Label === label
    && Array.isArray(parsed.ProgramArguments)
    && typeof parsed.ProgramArguments[0] === "string"
    && parsed.ProgramArguments[0]
    ? parsed.ProgramArguments[0]
    : null;
}

// macOS Background Task Management (smd) can take ownership of an enrolled LaunchAgent
// after login/reboot, reporting `path = (submitted by smd.<pid>)` instead of the plist path.
// Only recognize that form when ServiceManagement owns it and `program` matches our verified executable.
export function matchesEnrolledLaunchdJob(listing, plist, expectedProgram = null) {
  const lines = String(listing).split("\n").map(line => line.trim());
  if (lines.includes("path = " + plist)) return true;
  if (!expectedProgram) return false;
  return lines.some(line => /^path = \(submitted by smd\.\d+\)$/u.test(line))
    && lines.includes("managed_by = com.apple.xpc.ServiceManagement")
    && lines.includes("program = " + expectedProgram);
}

export function hostOperations(root, baseline, local = null) {
  const domain = "gui/" + process.getuid();
  const namespace = "dev.coding-lights.isolated." + sha256(root).slice(0, 16);
  const cli = args => local ? local.cli(args) : command(path.join(baseline, "cursor-cli"), ["--user-data-dir", path.join(root, "cursor-data"),
    "--extensions-dir", path.join(root, "extensions"), ...args], root);
  async function unload(label, plist, allowAbsent) {
    const job = domain + "/" + label;
    const observation = command("/bin/launchctl", ["print", job], root);
    if (allowAbsent && observation.status !== 0 && /Could not find service/u.test(observation.stderr)) return;
    const listing = success(observation, "enrolled service unavailable");
    check(matchesEnrolledLaunchdJob(listing, plist, local ? enrolledPlistProgram(plist, label) : null), "foreign launchd job");
    const pid = Number(/^\s*pid = (\d+)$/mu.exec(listing)?.[1]);
    success(command("/bin/launchctl", ["bootout", job], root), "enrolled service stop failed");
    for (let i = 0; i < 100; i++) {
      const absent = command("/bin/launchctl", ["print", job], root);
      if (absent.status !== 0 && /Could not find service/u.test(absent.stderr)
        && (!pid || !processRows(root).some(row => row.pid === pid))) return;
      await delay(50);
    }
    throw new Error("enrolled service did not exit");
  }
  return {
    quiet() {
      check(!processRows(root).some(({ exe }) => /(?:^|\/)(?:claude(?:-code)?|cursor-agent)$/iu.test(exe)
        || /\/(?:claude|claude-code)\/versions\/[^/]+$/iu.test(exe)
        || /\/Claude\.app\/Contents\/MacOS\//iu.test(exe)), "Claude or cursor-agent is active");
    },
    async absent(label) {
      const result = command("/bin/launchctl", ["print", domain + "/" + label], root);
      if (result.status === 0) return false;
      check(result.status !== null && /Could not find service/u.test(result.stderr), "cannot establish launchd state");
      return true;
    },
    start(plist) {
      success(command("/bin/launchctl", ["bootstrap", domain, plist], root), "single App bootstrap failed");
    },
    async stop(role) {
      if (role === "ui") {
        const oldApp = path.join(root, "Applications/Coding Lights.app");
        // NSRunningApplication retains the OS application instance across PID
        // reuse. Select only the enrolled bundle, never a process by basename.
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
        success(command("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, oldApp], root), "old UI did not exit");
        return;
      }
      if (local) {
        const label = local.labels[role];
        return unload(label, path.join(local.launchDir, label + ".plist"), true);
      }
      const label = namespace + "." + role;
      const plist = path.join(root, "LaunchAgents", label + ".plist");
      const archived = path.join(baseline, role + ".plist");
      direct(plist);
      check(read(plist).equals(read(archived)), "old LaunchAgent differs from the sealed baseline");
      await unload(label, plist, false);
    },
    unloadLogin(plist) { return unload(local?.labels.login ?? namespace + ".login", plist, true); },
    released: requireReleasedPorts,
    async extension() {
      const result = cli(["--list-extensions", "--show-versions"]);
      const installedVersion = parseGrokBuildCliVersion({ exitCode: result.status, stdout: result.stdout });
      const extensions = local?.extensions ?? path.join(root, "extensions");
      if (!fs.existsSync(extensions) && !installedVersion && local) return { installedVersion, installedFiles: null };
      privateDirectory(extensions, !local);
      let managed = fs.readdirSync(extensions).filter(name => name.startsWith(GROK_BUILD_EXTENSION_ID + "-"));
      const active = GROK_BUILD_EXTENSION_ID + "-" + installedVersion;
      // Grok Build can keep retired versions until its next start. Only its own
      // explicit tombstones can explain an inactive directory left by the CLI.
      const obsolete = path.join(extensions, ".obsolete");
      if (local && managed.some(name => name !== active) && exists(obsolete)) {
        const metadata = direct(obsolete);
        check(metadata.size <= 1048576n, "oversized extension retirement metadata");
        const tombstones = JSON.parse(read(obsolete));
        managed = managed.filter(name => name === active || tombstones[name] !== true);
      }
      check(installedVersion ? managed.length === 1 && managed[0] === active : !managed.length, "ambiguous installed extension");
      return { installedVersion, installedFiles: installedVersion
        ? await readInstalledGrokBuildFiles(path.join(extensions, active)) : null };
    },
    activate(file) {
      success(cli(file ? ["--install-extension", file, "--force"] : ["--uninstall-extension", GROK_BUILD_EXTENSION_ID]),
        "Grok Build extension command failed");
    },
  };
}

export async function withInstallLock(root, task) {
  const directory = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    success(command("/usr/bin/lockf", ["-s", "-t", "0", "3"], root, {
      stdio: ["ignore", "pipe", "pipe", directory],
    }), "another transaction holds this isolation root");
    return await task();
  } finally { fs.closeSync(directory); }
}

export const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });

export function loginPlist(label, executable, isolation) {
  const environment = isolation ? '<key>EnvironmentVariables</key><dict><key>HOME</key><string>' + xml(isolation.root)
    + '</string><key>CODING_LIGHT_APP_SUPPORT_DIR</key><string>' + xml(isolation.support) + '</string></dict>' : '';
  return Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>' + xml(label)
    + '</string><key>ProgramArguments</key><array><string>' + xml(executable) + '</string></array>' + environment
    + '<key>RunAtLoad</key><true/><key>KeepAlive</key><false/></dict></plist>\n');
}

function quarantine(tx, name, file, privateParent = true) {
  record(tx, name, { keep: false, identity: identity(file) });
  withdraw(tx, name, file, privateParent);
}

function exchangeHelper(tx, fixed, bytes, previous, bundled) {
  const stageDir = path.join(tx, "native-hook-bin");
  fs.mkdirSync(stageDir, { mode: 0o700 });
  const staged = path.join(stageDir, path.basename(fixed));
  fs.writeFileSync(staged, bytes, { mode: 0o500, flag: "wx", flush: true });
  syncDirectory(stageDir);
  record(tx, "helper", { previous: identity(fixed), identity: identity(staged) });
  success(command(bundled, ["exchange-helper", staged, fixed, sha256(bytes), previous], "/"), "helper exchange failed");
}

function rollbackHelper(tx, fixed, bundled) {
  if (!exists(path.join(tx, "helper"))) return;
  const receipt = JSON.parse(read(path.join(tx, "helper")));
  if (!receipt.previous) return withdraw(tx, "helper", fixed);
  const staged = path.join(tx, "native-hook-bin", path.basename(fixed));
  if (identity(fixed) === receipt.previous && identity(staged) === receipt.identity) return;
  check(identity(fixed) === receipt.identity && identity(staged) === receipt.previous, "helper exchange conflict");
  success(command(bundled, ["exchange-helper", staged, fixed, receipt.previous.split(":").at(-1),
    receipt.identity.split(":").at(-1)], "/"), "helper rollback failed");
}

// The receipt name stays stable when Claude also manages the quota line.
// Only native clients with an ownership-aware helper belong here.
const settingsTargets = {
  claude: { directory: ".claude" },
  "grok-build": { directory: ".cursor", permission: "grokBuildHooks" },
  codex: { directory: ".codex", permission: "codexHooks" },
  antigravity: { directory: ".gemini/config", permission: "antigravityHookAccessEnabled" },
  "antigravity-cli": { directory: ".gemini/antigravity-cli", permission: "antigravityCliStatusLineQuotaAccessEnabled" },
};

function settingsClient(receipt, inputs) {
  return receipt === "claude" && inputs.claudeStatusLineQuotaAccessEnabled === true ? "claude-quota" : receipt;
}

export function managedSettings(inputs, previous = {}) {
  const plan = [];
  for (const [receipt, { permission }] of Object.entries(settingsTargets)) {
    const enabled = !permission || inputs[permission] === true;
    if (!enabled && previous[permission] !== true) continue;
    plan.push({ receipt, client: settingsClient(receipt, inputs), op: enabled ? "install" : "uninstall" });
  }
  return plan;
}

export function settingsCommand({ root, bundled, fixed, helperSha256, legacy, tx }, op, client, receipt) {
  check(identity(bundled).endsWith(":" + helperSha256), "candidate helper changed");
  const key = client === "claude-quota" ? "claude" : client;
  check(Object.hasOwn(settingsTargets, key), "unknown managed settings target");
  const directory = path.join(root, settingsTargets[key].directory);
  success(command(bundled, ["settings", op, client, directory, fixed,
    helperSha256, JSON.stringify(legacy), path.join(tx, receipt)], root), "managed " + client + " settings conflict");
  if ((op === "install" || op === "audit") && (client === "claude-quota" || client === "antigravity-cli")
    && JSON.parse(read(path.join(tx, receipt))).status_line_connected === false) {
    console.warn(client + " 官方额度尚未接入，已保留现有状态栏设置");
  }
}

export async function runTransaction({ root, action, app, manifest, proof, candidateDigest, bindings, tx,
  installedApp, support, loginLabel, launchDir, legacy, oldVsix, oldAppSha256, agents, oldLogin, rootsBytes,
  hasGrokBuild, ports, codexHooks = false, official = false, previousHelper, previousInputs = {},
  confirmStartup, checkpoint = () => {} }) {
  const stagedApp = path.join(tx, "Coding Lights.app");
  const runtime = path.join(action === "install" ? stagedApp : app, RUNTIME_SUBTREE);
  const bundled = path.join(runtime, HELPER_PATH);
  const fixed = path.join(support, "native-hook-bin", path.basename(bundled));
  const roots = path.join(support, "native-hook-roots.json");
  const login = path.join(launchDir, loginLabel + ".plist");
  const vsix = path.join(runtime, VSIX_PATH);
  const vsixBytes = read(path.join(app, RUNTIME_SUBTREE, VSIX_PATH));
  check(sha256(vsixBytes) === proof.vsixSha256, "candidate VSIX changed");
  const baselineBytes = oldVsix && exists(oldVsix) ? read(oldVsix) : undefined;
  const hook = (op, client, receipt) => settingsCommand({ root, bundled, fixed, helperSha256: proof.helperSha256,
    legacy, tx }, op, client, receipt);
  function retire(agent) {
    check((exists(agent.file) ? identity(agent.file) : null) === agent.identity, "old agent changed");
    if (agent.identity) quarantine(tx, "retire-" + agent.role + "-" + randomUUID(), agent.file, !official);
  }

  const phase = file => fs.existsSync(path.join(tx, file));
  const extPlan = () => JSON.parse(read(path.join(tx, "vsix.json")));
  function finishRemoval() {
    if (official) {
      if (!phase("uninstalled-helper")) {
        check(identity(fixed).endsWith(":" + proof.helperSha256), "managed helper changed during uninstall");
        record(tx, "uninstalled-helper", { keep: false, identity: identity(fixed) });
      }
      withdraw(tx, "uninstalled-helper", fixed);
    }
    if (!phase("uninstalled")) record(tx, "uninstalled", bindings);
  }
  const before = async plan => plan && verifyGrokBuildPreActivation({ plan, vsixBytes, baselineBytes,
    ...await ports.extension(), attempted: false, committed: false });
  const after = async plan => plan && verifyGrokBuildInstallReceipt({ plan, vsixBytes, cliExitCode: 0, ...await ports.extension() });
  async function rollback(inputs) {
    check(!phase("switching"), "service switch started; use independent sealed baseline recovery");
    const conflicts = [];
    if (phase("vsix.json")) {
      const plan = extPlan();
      try {
        try { await before(plan); }
        catch {
          await after(plan);
          if (plan.baseline_vsix) check(sha256(read(oldVsix)) === plan.before_vsix_sha256, "baseline archive changed");
          await ports.activate(plan.baseline_vsix);
          await before(plan);
        }
      } catch { conflicts.push("VSIX"); }
    }
    // A revoked integration also has a receipt to undo, even though it is now disabled.
    const priorConflicts = conflicts.length;
    for (const receipt of Object.keys(settingsTargets).reverse()) {
      try { if (phase(receipt)) hook("rollback", settingsClient(receipt, inputs), receipt); }
      catch { conflicts.push(receipt); }
    }
    if (conflicts.length === priorConflicts) {
      for (const [name, file] of [["roots", roots], ["helper", fixed]]) {
        try {
          if (name === "helper") rollbackHelper(tx, file, bundled);
          else withdraw(tx, name, file);
        } catch { conflicts.push(name); }
      }
    }
    check(!conflicts.length, "rollback conflict: " + conflicts.join(", "));
    if (!phase("rolled-back")) record(tx, "rolled-back", bindings);
  }
  if (action !== "install") {
    privateDirectory(tx);
    const pinned = JSON.parse(read(path.join(tx, "inputs")));
    check(pinned.candidateDigest === candidateDigest && pinned.baselineDigest === bindings.baselineDigest, "wrong transaction");
    if (action === "rollback") { await ports.quiet(); if (!phase("rolled-back")) await rollback(pinned); return; }
    check(phase("installed"), "installation has not committed");
    await ports.quiet();
    if (official && !phase("uninstalling")) record(tx, "uninstalling", bindings);
    if (official && app === path.join(tx, "uninstalled.app")) {
      check(!exists(installedApp) && !exists(login), "installation destination changed during uninstall");
      finishRemoval();
      return;
    }
    if (pinned.codexHooks === true) check(phase("codex"), "missing managed Codex install receipt");
    const uninstallInputs = pinned.grokBuildHooks === undefined && phase("grok-build")
      ? { ...pinned, grokBuildHooks: true }
      : pinned;
    for (const { receipt, client } of managedSettings(uninstallInputs)) {
      if (settingsTargets[receipt].permission && !phase(receipt)) continue;
      if (receipt === "grok-build" && !exists(path.join(root, ".cursor", "hooks.json"))) continue;
      hook("uninstall", client, "remove-" + receipt + "-" + randomUUID());
    }
    const plan = hasGrokBuild ? createGrokBuildInstallPlan({ candidatePath: vsix, candidateBytes: vsixBytes,
      baselinePath: vsix, baselineBytes: vsixBytes, ...await ports.extension() }) : null;
    if (plan?.before_version) {
      await after(plan);
      record(tx, "remove-vsix-" + randomUUID(), { digest: plan.desired_vsix_sha256 });
      await ports.activate(null);
    }
    check(!hasGrokBuild || (await ports.extension()).installedVersion === null, "managed VSIX remains");
    if (exists(login)) check(identity(login) === JSON.parse(read(path.join(tx, "login"))).identity, "login agent changed");
    if (official) await ports.stop("ui");
    await ports.unloadLogin(login);
    if (phase("login") && exists(login)) withdraw(tx, "login", login, !official);
    if (official) {
      for (const agent of agents) {
        await ports.stop(agent.role);
        retire(agent);
      }
      await ports.released();
      check((await fingerprintArtifactTree(installedApp)).sha256 === proof.appTreeSha256, "installed App changed");
      moveDirectory(installedApp, path.join(tx, "uninstalled.app"));
      syncDirectory(path.dirname(installedApp));
      syncDirectory(tx);
    }
    finishRemoval();
    return;
  }

  const priorApp = async () => exists(installedApp)
    ? (await fingerprintArtifactTree(installedApp, { requireSealed: false })).sha256 : null;
  const baselineIntact = async () => {
    check(await priorApp() === oldAppSha256, "old App changed");
    for (const agent of [...agents, oldLogin]) {
      check((exists(agent.file) ? identity(agent.file) : null) === agent.identity, "LaunchAgent changed");
    }
  };
  const runtimeConfig = path.join(support, "runtime.json");
  const config = exists(runtimeConfig) ? await readOwnedRuntimeConfig(runtimeConfig) : {};
  const grokBuildHooks = hasGrokBuild === true;
  const cursorHooksPresent = exists(path.join(root, ".cursor", "hooks.json"));
  const priorManagedGrokBuild = previousInputs.grokBuildHooks === true
    || (previousInputs.grokBuildHooks === undefined && (previousInputs.previousGrokBuildReceipt === true || legacy.grok_build_scripts.length > 0));
  const effectivePreviousInputs = !grokBuildHooks && priorManagedGrokBuild && cursorHooksPresent
    ? { ...previousInputs, grokBuildHooks: true }
    : (!grokBuildHooks && !cursorHooksPresent && previousInputs.grokBuildHooks === true
      ? { ...previousInputs, grokBuildHooks: false }
      : previousInputs);
  const inputs = { ...bindings, codexHooks, grokBuildHooks,
    claudeStatusLineQuotaAccessEnabled: config.claudeStatusLineQuotaAccessEnabled === true,
    antigravityHookAccessEnabled: config.antigravityHookAccessEnabled === true,
    antigravityCliStatusLineQuotaAccessEnabled: config.antigravityCliStatusLineQuotaAccessEnabled === true };
  const settings = managedSettings(inputs, effectivePreviousInputs);
  await baselineIntact();
  await ports.quiet();
  const plan = hasGrokBuild ? createGrokBuildInstallPlan({ candidatePath: vsix, candidateBytes: vsixBytes,
    baselinePath: oldVsix, baselineBytes, ...await ports.extension() }) : null;
  await ports.quiet();
  // Publish the journal entry only after its recovery inputs are durable.
  // An interruption before the rename leaves no transaction for a retry to resume.
  const preparing = fs.mkdtempSync(path.join(support, ".preparing-"));
  record(preparing, "inputs", inputs);
  await checkpoint("prepared");
  check(!exists(tx), "transaction already exists");
  fs.renameSync(preparing, tx);
  syncDirectory(path.dirname(tx));
  syncDirectory(support);
  try {
    fs.writeFileSync(path.join(tx, "candidate.json"), manifest, { flag: "wx", mode: 0o400, flush: true });
    copySealedApp(app, stagedApp);
    await verifyCandidate(stagedApp, manifest, candidateDigest);
    if (previousHelper && exists(fixed) && sha256(read(fixed)) !== proof.helperSha256) {
      check(sha256(read(fixed)) === previousHelper, "fixed helper differs from verified old App");
      exchangeHelper(tx, fixed, read(bundled), previousHelper, bundled);
    } else publish(tx, "helper", fixed, read(bundled), 0o500);
    publish(tx, "roots", roots, rootsBytes, 0o600, true, { allowReplace: true });
    for (const { op, client, receipt } of settings) {
      hook(op, client, receipt);
      await checkpoint(receipt);
    }
    if (plan) record(tx, "vsix.json", plan);
    else record(tx, "grok-build-absent", { skipped: true });
    await before(plan);
    if (plan && plan.before_version !== plan.desired_version) {
      check(sha256(read(vsix)) === plan.desired_vsix_sha256, "candidate archive changed before activation");
      await ports.activate(vsix);
    }
    await after(plan);
    await checkpoint("vsix");
    await baselineIntact();
    for (const [name, file] of [["helper", fixed], ["roots", roots]]) {
      check(identity(file) === JSON.parse(read(path.join(tx, name))).identity, "published Hook input changed");
    }
    for (const { client, receipt } of settings) hook("verify", client, receipt);
    await after(plan);
    await ports.quiet();
    record(tx, "switching", bindings);
    for (const { role } of agents) {
      await ports.stop(role);
      await checkpoint(role);
    }
    await ports.stop("ui");
    if (official) await ports.unloadLogin(login);
    await checkpoint("ui");
    for (const agent of [...agents, oldLogin]) retire(agent);
    await ports.released();
    check(await priorApp() === oldAppSha256, "old App changed at switch");
    success(command(bundled, ["publish-app", tx, path.dirname(installedApp), oldAppSha256 ? "exchange" : "new"], root),
      "atomic App publication failed");
    if (oldAppSha256) {
      const saved = path.join(tx, "previous.app");
      moveDirectory(stagedApp, saved);
      syncDirectory(tx);
      check((await fingerprintArtifactTree(saved, { requireSealed: false })).sha256 === oldAppSha256,
        "old App changed during custody transfer");
    }
    await verifyCandidate(installedApp, manifest, candidateDigest);
    check(!exists(login), "login agent already present");
    publish(tx, "login", login, loginPlist(loginLabel, path.join(installedApp, "Contents/MacOS", proof.executable),
      official ? null : { root, support }), 0o600, !official);
    if (official) {
      await ports.start(login);
      await confirmStartup();
    }
    record(tx, "installed", bindings);
    return { codexHooks, grokBuildHooks };
  } catch (error) {
    if (!phase("switching")) {
      try { await rollback(inputs); } catch (conflict) { throw new AggregateError([error, conflict], conflict.message); }
    }
    throw error;
  }
}
