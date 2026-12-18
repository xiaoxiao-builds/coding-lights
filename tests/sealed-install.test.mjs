import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assembleResources, sealApp, copySealedApp, sha256, verifyCandidate } from "../scripts/packaging/sealed-app.mjs";
import { fingerprintArtifactTree, HELPER_PATH, RUNTIME_SUBTREE } from "../scripts/packaging/runtime-app-integrity.mjs";
import { buildGrokBuildVsix } from "../scripts/packaging/grok-build-vsix.mjs";
import { checkLive, layout, localTransaction } from "../scripts/packaging/local-install.mjs";
import { hostOperations, requireReleasedPorts, transact } from "../scripts/packaging/isolated-install.mjs";

const helper = process.env.CODING_LIGHT_NATIVE_HELPER;
const helperSha256 = process.env.CODING_LIGHT_NATIVE_HELPER_SHA256;
const read = fs.readFileSync;
const mkdir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const write = (file, data, mode = 0o600) => fs.writeFileSync(file, data, { mode });
const temp = () => fs.mkdtempSync("/private/tmp/cl-install-");
function cleanup(root) {
  // The candidate and baseline were deliberately sealed. Make only the
  // directories of this freshly minted fixture removable again.
  assert.match(root, /^\/private\/tmp\/cl-install-[A-Za-z0-9]{6}$/u);
  function writable(dir) {
    fs.chmodSync(dir, 0o700);
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory()) writable(path.join(dir, item.name));
    }
  }
  writable(root);
  fs.rmSync(root, { recursive: true });
}

async function candidate(parent, executable, instrument, variant = "source") {
  const app = path.join(parent, "Coding Lights.app");
  const contents = path.join(app, "Contents");
  mkdir(path.join(contents, "MacOS"));
  fs.copyFileSync(executable, path.join(contents, "MacOS/CodingLights"));
  fs.chmodSync(path.join(contents, "MacOS/CodingLights"), 0o700);
  const plist = { CFBundleIdentifier: variant === "official" ? "com.coding-lights.desktop" : "dev.coding-lights.source", CFBundleShortVersionString: "0.1.0",
    CFBundleVersion: "1", CFBundleExecutable: "CodingLights", CFBundlePackageType: "APPL",
    NSAppleEventsUsageDescription: "用于跳转到你主动点击的 Terminal 或 iTerm 对话标签页。" };
  write(path.join(contents, "Info.plist"), execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"],
    { input: JSON.stringify(plist) }));
  const notice = "licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt";
  const font = path.join(contents, "Resources", notice);
  mkdir(path.dirname(font));
  fs.copyFileSync(fileURLToPath(new URL("../apps/desktop/src-tauri/resources/" + notice, import.meta.url)), font);
  const facts = await assembleResources(app, { node: process.execPath, helper, helperSha256, allowHostNode: true,
    license: Buffer.from("Synthetic distribution notice for offline assembly tests.\n") });
  if (instrument) instrument(path.join(app, RUNTIME_SUBTREE));
  const manifest = await sealApp(app, facts, variant);
  write(path.join(parent, "candidate.json"), manifest, 0o400);
  return { app, manifest, digest: sha256(manifest) };
}

async function relocated(executable) {
  const build = temp(), isolated = temp();
  let child, closed;
  try {
    const staged = await candidate(build, executable, runtime => {
      // Only instrument the copied fixture. Both child programs, all four lane
      // factories, artifact checks, publisher lock, and native clone remain real.
      const file = path.join(runtime, "packages/platform/src/macos/monitor-supervisor.mjs");
      let code = read(file, "utf8");
      assert.equal(code.split('import path from "node:path";').length, 2);
      assert.equal(code.split("else supervisor.start();").length, 2);
      code = code.replace('import path from "node:path";', 'import fs from "node:fs";\nimport path from "node:path";');
      code = code.replace("else supervisor.start();", `else {
        supervisor.start();
        const inspect = setInterval(() => {
          const lanes = supervisor.status();
          if (["codex","grok-build","claude"].every(name => lanes[name] === "running")) {
            clearInterval(inspect);
            fs.writeFileSync(path.join(env.HOME, "lanes.json"), JSON.stringify({
              lanes,
              node: process.execPath,
              helper: process.env.CODING_LIGHT_NATIVE_HELPER,
              helperSha256: process.env.CODING_LIGHT_NATIVE_HELPER_SHA256,
            }));
          }
        }, 30);
      }`);
      // Give the collector a minimal synthetic process table with no AI tools.
      // No vendor process discovery, source path, loader stub or development helper is supplied.
      code = code.replace("runMacosMonitorSupervisorCli().then", `runMacosMonitorSupervisorCli({
        execFileImpl(command, args, options, callback) {
          if (command !== "/bin/ps") throw new Error("unexpected fixture process discovery");
          callback(null, "  1 0 Thu Jan  1 00:00:00 2026 Ss ?? /sbin/launchd\\n", "");
        }
      }).then`);
      write(file, code);
    });
    const app = path.join(isolated, "Moved.app");
    fs.chmodSync(staged.app, 0o700);
    fs.renameSync(staged.app, app);
    fs.chmodSync(app, 0o500);
    const runtime = path.join(app, RUNTIME_SUBTREE);
    assert.equal(JSON.parse(read(path.join(runtime, "packages/platform/package.json"))).name, "@coding-lights/platform");
    assert(fs.existsSync(path.join(runtime, "node_modules/@coding-lights/shared/dist/index.js")));
    assert(!fs.existsSync(path.join(runtime, ".cache")));
    assert(!fs.existsSync(path.join(runtime, ".toolchain")));
    const support = path.join(isolated, "Library", "Application Support", "CodingLightsSource");
    mkdir(support);
    mkdir(path.join(isolated, "projects"));
    write(path.join(support, "native-hook-roots.json"), JSON.stringify({
      schema_version: 1, project_search_roots: [path.join(isolated, "projects")],
    }));
    const db = new DatabaseSync(path.join(isolated, "sample.sqlite"));
    db.exec("CREATE TABLE sample(v INTEGER); INSERT INTO sample VALUES(73)");
    db.close();
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1"); await once(probe, "listening");
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const checkout = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
    const isolation = ["-D", "CHECKOUT=" + checkout, "-D", "NODE=" + path.join(runtime, "bin/node"),
      "-p", '(version 1)(allow default)(deny file-read* (subpath (param "CHECKOUT")))'
        + '(deny process-exec (require-all (regex #"/node$") (require-not (literal (param "NODE")))))'];
    const denied = spawnSync("/usr/bin/sandbox-exec", [...isolation, "/bin/cat", path.join(checkout, "package.json")],
      { cwd: "/", env: { PATH: "", LC_ALL: "C" }, encoding: "utf8" });
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /package\.json: (?:Operation not permitted|Permission denied)/u);
    const connect = (...args) => execFileSync("/usr/bin/sandbox-exec",
      [...isolation, path.join(runtime, "connect"), ...args], {
        cwd: "/", env: { HOME: isolated, PATH: "", NODE_OPTIONS: "--invalid-helper-option" },
        encoding: "utf8", timeout: 15000,
      });
    assert.match(connect("guide"), /opencode enable/u);
    const mappingCheck = connect("check");
    assert.match(mappingCheck, /ReplyReady waiting_confirm yellow/u);
    assert.match(mappingCheck, /replay quiet, next reply yellow, stale receipt rejected/u);
    assert.ok(fs.statSync(path.join(runtime, "scripts/connectors/reporter.mjs")).isFile());
    const example = path.join(runtime, "skills/coding-lights-platform-parity/references/connector.example.json");
    assert.match(connect("sender", example), /export function bind/u);
    assert.match(connect("opencode", "check"), /reply waiting_confirm yellow/u);
    assert.match(connect("hardware", "guide"), /hardware watch installed/u);
    const signals = connect("hardware", "simulate").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(signals.map(frame => frame.signal), ["green", "yellow", "red", "offline", "green", "offline"]);
    for (const frame of signals) {
      assert.deepEqual(Object.keys(frame).sort(), ["expires_at_ms", "signal", "simulated", "version"]);
      assert.equal(frame.version, 1);
      assert.equal(frame.simulated, true);
      assert.ok(Number.isSafeInteger(frame.expires_at_ms));
    }
    const preview = execFileSync("/usr/bin/sandbox-exec", [...isolation, path.join(runtime, "connect"), "hardware", "preview"], {
      cwd: "/", env: {HOME: isolated, PATH: ""}, encoding: "utf8", timeout: 15000,
      input: JSON.stringify({...signals[0], expires_at_ms: Date.now() + 3000}) + "\n",
    });
    assert.match(preview, /green \(simulation\)[\s\S]*off\s*$/u);
    child = spawn("/usr/bin/sandbox-exec", [...isolation, path.join(app, "Contents/MacOS/CodingLights"),
      "--ignored", "--exact", "backend_supervisor::tests::isolated_app_host", "--nocapture"], {
        cwd: "/", env: { HOME: isolated, TMPDIR: isolated, PATH: "", CL_FIXTURE_PORT: String(port),
          CL_FIXTURE_LEASE: "127.0.0.1:0" }, stdio: ["pipe", "ignore", "inherit"],
      });
    closed = once(child, "close");
    const evidence = path.join(isolated, "lanes.json");
    for (let i = 0; i < 400 && !fs.existsSync(evidence) && child.exitCode === null; i++) await delay(50);
    assert(fs.existsSync(evidence), "relocated App must run all five lanes inside checkout-denied sandbox");
    const observed = JSON.parse(read(evidence));
    assert.equal(observed.node, path.join(runtime, "bin/node"));
    assert.equal(observed.helper, path.join(runtime, HELPER_PATH));
    assert.equal(observed.helperSha256, read(path.join(runtime, "config/native-helper.sha256"), "utf8").trim());
    assert.deepEqual(observed.lanes, { codex: "running", "grok-build": "running", antigravity: "running", claude: "running" });
    const token = read(path.join(support, "daemon-access-token"), "utf8").trim();
    const health = await fetch("http://127.0.0.1:" + port + "/health", { headers: { Authorization: "Bearer " + token } });
    assert.equal((await health.json()).status, "running");
    child.stdin.end("quit\n");
    assert.deepEqual(await Promise.race([closed, delay(12000, "timeout", { ref: false })]), [0, null]);
    // macOS sandbox-exec unconditionally blocks setuid /bin/ps used for snapshot
    // process-identity leases. Run the full APFS CoW snapshot query directly via
    // the relocated App's bundled Node from cwd=/ with zero checkout env vars.
    const snapshotRun = spawnSync(path.join(runtime, "bin/node"), [
      "--input-type=module", "-e",
      `import { withStableReadonlySqliteSnapshot } from ${JSON.stringify(path.join(runtime, "packages/platform/src/shared/sqlite-snapshot.mjs"))};
       const v = withStableReadonlySqliteSnapshot(${JSON.stringify(path.join(isolated, "sample.sqlite"))},
         db => db.prepare("select v from sample").get().v);
       process.stdout.write(String(v));`,
    ], { cwd: "/", env: { HOME: isolated, TMPDIR: isolated, PATH: "", CODING_LIGHT_PS_BIN: "/bin/ps" }, encoding: "utf8" });
    assert.equal(snapshotRun.status, 0, snapshotRun.stderr);
    assert.equal(snapshotRun.stdout, "73");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await closed; }
    cleanup(build); cleanup(isolated);
  }
}

const roles = ["monitor", "claude-watcher", "daemon"];
// This isolated CLI expands the actual VSIX and reports the files it installed.
// The installer uses its normal CLI arguments and reads the directory back.
const fixtureCli = `#!/bin/sh
set -eu
test "$1" = --user-data-dir && test "$3" = --extensions-dir
data=$2
extensions=$4
shift 4
id=coding-lights.coding-lights-workspace
case "$1" in
--list-extensions)
  for dir in "$extensions/$id"-*; do
    test -d "$dir" || continue
    name=\${dir##*/}
    printf '%s@%s\\n' "$id" "\${name#"$id"-}"
  done ;;
--install-extension)
  work=$(/usr/bin/mktemp -d "$data/vsix.XXXXXX")
  /usr/bin/unzip -qq "$2" 'extension/*' -d "$work"
  version=$(/usr/bin/plutil -extract version raw "$work/extension/package.json")
  for prior in "$extensions/$id"-*; do
    test -d "$prior" || continue
    /bin/mv "$prior" "$work/prior"
  done
  /bin/mv "$work/extension" "$extensions/$id-$version" ;;
--uninstall-extension)
  test "$2" = "$id"
  work=$(/usr/bin/mktemp -d "$data/remove.XXXXXX")
  /bin/mv "$extensions/$id"-* "$work/prior" ;;
*) exit 64 ;;
esac
`;

async function installation(t, root, staged, withPriorExtension) {
  for (const dir of ["baseline", "candidate", "Applications", "LaunchAgents", ".cursor", ".claude",
    "extensions", "cursor-data", "support/native-hook-bin", "projects"]) mkdir(path.join(root, dir));
  const app = path.join(root, "candidate/Coding Lights.app");
  copySealedApp(staged.app, app);
  write(path.join(root, "candidate/candidate.json"), staged.manifest);
  const baseline = path.join(root, "baseline");
  const label = "dev.coding-lights.isolated." + sha256(root).slice(0, 16);
  for (const role of roles) {
    const bytes = Buffer.from("isolated prior service " + role);
    write(path.join(baseline, role + ".plist"), bytes, 0o400);
    write(path.join(root, "LaunchAgents", label + "." + role + ".plist"), bytes);
  }
  write(path.join(baseline, "cursor-cli"), fixtureCli, 0o500);
  const legacy = { claude_dispatcher: "baseline/dispatcher.py", claude_interpreters: ["baseline/python3.13"],
    claude_scripts: [], grok_build_nodes: ["baseline/node"], grok_build_scripts: ["baseline/status.mjs"] };
  for (const name of ["dispatcher.py", "python3.13", "node", "status.mjs"]) write(path.join(baseline, name), "old", 0o400);
  let priorVersion;
  if (withPriorExtension) {
    const inputs = path.join(root, "previous-extension-source");
    for (const name of ["adapters/grok-build/workspace-extension", "packages/platform/src/shared"]) {
      const destination = path.join(inputs, name); mkdir(path.dirname(destination));
      fs.cpSync(fileURLToPath(new URL("../" + name, import.meta.url)), destination, { recursive: true });
    }
    fs.appendFileSync(path.join(inputs, "adapters/grok-build/workspace-extension/extension.cjs"), "\n// synthetic earlier build\n");
    const archive = path.join(baseline, "grok-build-workspace.vsix");
    priorVersion = (await buildGrokBuildVsix({ sourceRoot: inputs, outputFile: archive })).version;
    hostOperations(root, baseline).activate(archive);
  }
  fs.chmodSync(baseline, 0o500);
  const oldApp = path.join(root, "Applications/Coding Lights.app");
  mkdir(oldApp); write(path.join(oldApp, "old-build"), "enrolled old App");
  const oldAppSha256 = (await fingerprintArtifactTree(oldApp, { requireSealed: false })).sha256;
  const enrollment = JSON.stringify({ oldAppSha256, treeSha256: (await fingerprintArtifactTree(baseline)).sha256, legacy });
  write(path.join(root, "baseline.json"), enrollment);
  const settings = path.join(root, ".claude/settings.json"), hooks = path.join(root, ".cursor/hooks.json");
  const foreign = { type: "command", command: "third-party" };
  const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: path.join(baseline, "python3.13"),
    args: ["-I", "-B", "-S", path.join(baseline, "dispatcher.py"), "Stop"] }, foreign] }] }, allow: true });
  write(settings, original);
  write(hooks, JSON.stringify({ version: 1, hooks: { stop: [{ command: "'" + path.join(baseline, "node") + "' '"
    + path.join(baseline, "status.mjs") + "'" }, foreign] } }));
  const stopped = [];
  let quiet = 0, loginUnloaded = false;
  const services = new Map();
  t.after(async () => {
    for (const { child, closed } of services.values()) {
      if (child.exitCode === null && child.signalCode === null) child.stdin.end();
      await closed;
    }
  });
  for (const role of [...roles, "ui"]) {
    const program = `const done = resource => {
      console.log(resource?.address().port ?? 0);
      process.stdin.resume().on('end', () => resource ? resource.close() : process.exit(0));
    };
    const role = process.argv[1];
    if (role === 'daemon') {
      const tcp = (await import('node:net')).createServer(); tcp.listen(0, '127.0.0.1', () => done(tcp));
    } else if (role === 'ui') {
      const udp = (await import('node:dgram')).createSocket('udp4'); udp.bind(0, '127.0.0.1', () => done(udp));
    } else done();`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, role], {
      cwd: "/", env: { HOME: root, PATH: "" }, stdio: ["pipe", "pipe", "inherit"],
    });
    const service = { child, closed: once(child, "close"), port: 0 };
    services.set(role, service);
    const [output] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
    service.port = Number(output.toString().trim());
  }
  const host = { ...hostOperations(root, baseline), quiet() { quiet++; },
    async stop(role) {
      const service = services.get(role);
      service.child.stdin.end();
      assert.deepEqual(await service.closed, [0, null]);
      stopped.push(role);
    },
    unloadLogin(plist) { assert(fs.existsSync(plist)); loginUnloaded = true; },
    async released() {
      assert.deepEqual(stopped, [...roles, "ui"]);
      await requireReleasedPorts(services.get("daemon").port, services.get("ui").port);
    } };
  const run = (action, checkpoint) => transact({ action, root, host, candidateDigest: staged.digest,
    baselineDigest: sha256(enrollment), checkpoint });
  return { run, stopped, services, settings, hooks, original, priorVersion, loginUnloaded: () => loginUnloaded, quiet: () => quiet, login: path.join(root, "LaunchAgents", label + ".login.plist") };
}

if (process.argv[2] === "--app-host") {
  await relocated(process.argv[3]);
} else {
  test("local single App transaction migrates a three-job host, upgrades in place and removes just its own entries", async t => {
    const root = temp(), build = temp(), loc = layout(root);
    t.after(() => cleanup(root)); t.after(() => cleanup(build));
    const ui = path.join(build, "synthetic-ui");
    execFileSync("/usr/bin/clang", ["-x", "c", "-o", ui, "-"], { cwd: build,
      env: { HOME: build, TMPDIR: build, PATH: "/usr/bin:/bin", DEVELOPER_DIR: process.env.DEVELOPER_DIR },
      input: 'const char flavor[]="coding-lights-build-flavor:official"; int main(void){return flavor[0];}' });
    const staged = await candidate(build, ui, null, "official");
    const project = path.join(root, "projects"); mkdir(project); mkdir(loc.launchDir); mkdir(loc.support);
    const tokenFile = path.join(loc.support, "daemon-access-token"), token = "f".repeat(43);
    write(tokenFile, token);
    const config = path.join(loc.support, "runtime.json"), video = path.join(loc.support, "user.mp4");
    write(config, '{"schemaVersion":1}'); write(video, "unchanged");
    for (const client of [".claude", ".cursor"]) mkdir(path.join(root, client));
    const legacy = path.join(loc.support, "runtime-releases/release-20260101T120000Z-abcdef123456");
    mkdir(path.join(legacy, "python/bin")); mkdir(path.join(legacy, "adapters/grok-build/hooks")); mkdir(path.join(legacy, "bin"));
    const interpreter = path.join(legacy, "python/bin/python3.13"), node = path.join(legacy, "bin/node");
    const dispatcher = path.join(loc.support, "claude-hook-dispatcher.py"), wake = path.join(legacy, "adapters/grok-build/hooks/workspace-wake.mjs");
    for (const file of [interpreter, node, dispatcher, wake]) write(file, "legacy");
    const settings = path.join(root, ".claude/settings.json"), hooks = path.join(root, ".cursor/hooks.json");
    const foreign = { type: "command", command: "third-party" };
    write(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [foreign, { type: "command", command: interpreter,
      args: ["-I", "-B", "-S", dispatcher, "Stop"] }] }] } }));
    write(hooks, JSON.stringify({ version: 1, hooks: { workspaceOpen: [foreign, { command: "'" + node + "' '" + wake + "'" }] } }));
    const roles = ["monitor", "claude-adapter", "daemon"];
    for (const role of roles) {
      const label = "com.coding-lights." + role;
      const program = role === "claude-adapter" ? [interpreter, "-I", "-B", "-S", path.join(legacy, "adapters/claude-code/watcher.py")]
        : [node, path.join(legacy, role === "monitor" ? "packages/platform/src/macos/monitor-supervisor.mjs" : "packages/daemon/dist/server.js")];
      write(path.join(loc.launchDir, label + ".plist"), JSON.stringify({ Label: label, WorkingDirectory: legacy, ProgramArguments: program,
        EnvironmentVariables: { CODING_LIGHT_PROJECT_SEARCH_ROOTS: project } }));
    }
    const stopped = [], active = new Set(roles);
    let running = false, quiet = 0, configChecks = 0;
    const host = { quiet() { quiet++; }, hasGrokBuild: () => false,
      stop(role) {
        stopped.push(role);
        if (role === "ui") running = false;
        active.delete(role === "claude-watcher" ? "claude-adapter" : role);
      }, unloadLogin() {}, released() { assert(!running && !active.size); },
      start() { running = true; }, absent: label => !active.has(label.split(".").at(-1)), running: () => running,
      verifyConfig() { configChecks++; },
      request(endpoint, credential) {
        if (credential !== token) throw Error("401");
        return { ok: true, data: endpoint === "health" ? { status: "running" } : [] };
      },
    };
    const run = action => localTransaction({ root, action, candidate: build, candidateDigest: staged.digest, host });
    write(config, JSON.stringify({schemaVersion: 1, claude: {statusLineQuotaAccessEnabled: true},
      antigravity: {cliStatusLineQuotaAccessEnabled: true}}));
    const codexDir = path.join(root, ".codex");
    mkdir(codexDir);
    const codexFile = path.join(codexDir, "hooks.json");
    const foreignCodex = JSON.stringify({hooks: {Stop: [{hooks: [foreign]}]}});
    write(codexFile, foreignCodex);
    const options = JSON.parse(read(config));
    options.codex = {sessionAccessEnabled: true};
    write(config, JSON.stringify(options));
    await run("install");
    assert.equal(read(codexFile, "utf8"), foreignCodex);
    assert.deepEqual(stopped, ["monitor", "claude-watcher", "daemon", "ui"]);
    assert(quiet >= 2 && configChecks >= 1);
    const tx = path.join(loc.journal, "00000001");
    assert(fs.existsSync(path.join(tx, "grok-build-absent")));
    const cliSettings = path.join(root, ".gemini/antigravity-cli/settings.json");
    assert.equal(JSON.parse(read(cliSettings)).statusLine.stack_with_default, true);
    assert(!fs.existsSync(path.join(root, ".gemini/config/hooks.json")));
    assert(!read(settings, "utf8").includes(dispatcher) && !read(hooks, "utf8").includes(wake));
    assert(!read(hooks, "utf8").includes("native-hook-bin"));
    assert.deepEqual(JSON.parse(read(hooks)).hooks.workspaceOpen, [foreign]);
    const roots = path.join(loc.support, "native-hook-roots.json"), original = read(roots);
    assert.deepEqual(JSON.parse(original).project_search_roots, [project]);
    const proof = await verifyCandidate(loc.installedApp, staged.manifest, staged.digest);
    await run("smoke");
    active.add("daemon");
    await assert.rejects(checkLive(loc, proof, host, tx), /legacy service/u);
    active.clear();
    write(tokenFile, "z".repeat(43));
    await assert.rejects(checkLive(loc, proof, host, tx), /401/u);
    write(tokenFile, token);
    const originalSettings = read(settings);
    const brokenSettings = JSON.parse(originalSettings);
    brokenSettings.hooks.Stop = [];
    write(settings, JSON.stringify(brokenSettings));
    await assert.rejects(checkLive(loc, proof, host, tx), /settings conflict/u);
    write(settings, originalSettings);
    const updateDir = temp(); t.after(() => cleanup(updateDir));
    const update = await candidate(updateDir, ui, runtime => {
      // Change only the capitalization of a diagnostic in the synthetic build.
      // The normal sealer signs and binds this second working helper.
      const file = path.join(runtime, HELPER_PATH), bytes = read(file);
      const index = bytes.indexOf("settings custody conflict or invalid authority");
      assert(index >= 0); bytes[index] = 0x53; write(file, bytes);
    }, "official");
    write(config, '{"schemaVersion":1}');
    await localTransaction({ root, action: "install", candidate: updateDir, candidateDigest: update.digest, codexHooks: true, host });
    assert.equal(JSON.parse(read(codexFile)).hooks.SessionEnd[0].hooks[0].async, false);
    const codexWithSibling = JSON.parse(read(codexFile));
    codexWithSibling.hooks.Stop.push({hooks: [{type: "command", command: "saved-later"}]});
    write(codexFile, JSON.stringify(codexWithSibling));
    assert(fs.existsSync(path.join(loc.journal, "00000002/previous.app")));
    assert.equal(JSON.parse(read(cliSettings)).statusLine, undefined);
    assert.equal(JSON.parse(read(settings)).statusLine, undefined);
    const previousHelper = path.join(loc.journal, "00000002/native-hook-bin/coding-lights-native-helper");
    assert.equal(sha256(read(previousHelper)), proof.helperSha256);
    assert.deepEqual(read(roots), original);
    const third = JSON.parse(read(settings)); third.hooks.Stop.push({ hooks: [{ type: "command", command: "saved-later" }] });
    write(settings, JSON.stringify(third));
    await run("smoke");
    await run("uninstall");
    assert.deepEqual(JSON.parse(read(codexFile)).hooks.Stop, [{hooks: [foreign]}, {hooks: [{type: "command", command: "saved-later"}]}]);
    assert(!read(codexFile, "utf8").includes("native-hook-bin"));
    assert(!running && !fs.existsSync(loc.installedApp) && !fs.readdirSync(loc.launchDir).length);
    for (const file of [settings, hooks]) {
      assert(read(file, "utf8").includes("third-party") && !read(file, "utf8").includes("native-hook-bin"));
    }
    assert(read(settings, "utf8").includes("saved-later"));
    assert.equal(read(config, "utf8"), '{"schemaVersion":1}');
    assert.equal(read(video, "utf8"), "unchanged"); assert.equal(read(tokenFile, "utf8"), token);
    // Resume a crash after App/helper quarantine but before the last marker.
    const completed = path.join(loc.journal, "00000002/uninstalled");
    fs.renameSync(completed, completed + ".interrupted");
    await run("uninstall");
    assert(fs.existsSync(completed));
    const fresh = temp(); t.after(() => cleanup(fresh));
    const freshLoc = layout(fresh);
    const freshProject = path.join(fresh, "initial-project");
    const replacementProject = path.join(fresh, "replacement-project");
    mkdir(freshProject);
    mkdir(replacementProject);
    const freshHost = { ...host, start() { running = true; write(path.join(freshLoc.support, "daemon-access-token"), token); } };
    await localTransaction({ root: fresh, action: "install", candidate: build, candidateDigest: staged.digest, explicit: freshProject, host: freshHost });
    assert(!fs.existsSync(path.join(freshLoc.journal, "00000001/previous.app")));
    // Delete the previously saved search root and replace it via a real upgrade transaction.
    fs.rmdirSync(freshProject);
    await localTransaction({ root: fresh, action: "install", candidate: build, candidateDigest: staged.digest, explicit: replacementProject, host: freshHost });
    assert.deepEqual(
      JSON.parse(read(path.join(freshLoc.support, "native-hook-roots.json"), "utf8")).project_search_roots,
      [replacementProject],
    );
    await localTransaction({ root: fresh, action: "uninstall", host: freshHost });
  });
  test("sealed App and isolated transaction boundaries", async t => {
    const build = temp();
    t.after(() => cleanup(build));
    const staged = await candidate(build, helper);
    for (const scenario of ["interrupted", "third-party-save", "vsix-restored", "first-stop", "uninstall", "antigravity-conflict", "antigravity-rollback", "quota-rollback", "custom-statusline"]) {
      await t.test(scenario, async tc => {
        const root = temp(); tc.after(() => cleanup(root));
        const state = await installation(tc, root, staged, scenario === "vsix-restored");
        const tx = path.join(root, "transaction");
        const antigravityHooks = path.join(root, ".gemini/config/hooks.json");
        const agConfig = path.join(root, "support/runtime.json");
        const thirdParty = { "third-party": { PreToolUse: [{ type: "command", command: "fixture-third-party" }] } };
        const cliSettings = path.join(root, ".gemini/antigravity-cli/settings.json");
        const quotaConfig = {schemaVersion: 1, claude: {statusLineQuotaAccessEnabled: true},
          antigravity: {hookAccessEnabled: true, cliStatusLineQuotaAccessEnabled: true}};
        if (scenario === "quota-rollback" || scenario === "custom-statusline") {
          mkdir(path.dirname(cliSettings));
          const custom = {type: "command", command: "third-party"};
          const prior = scenario === "custom-statusline" ? {statusLine: custom} : {model: "prior"};
          write(cliSettings, JSON.stringify(prior));
          write(agConfig, JSON.stringify(quotaConfig));
          const before = fs.statSync(cliSettings).ino;
          await assert.rejects(state.run("install", step => {
            if (step !== "antigravity-cli") return;
            const receipt = JSON.parse(read(path.join(tx, "antigravity-cli")));
            assert.equal(receipt.status_line_connected, scenario !== "custom-statusline");
            assert.equal(JSON.parse(read(path.join(tx, "claude"))).status_line_connected, true);
            const line = JSON.parse(read(cliSettings)).statusLine;
            if (scenario === "custom-statusline") assert.deepEqual(line, custom);
            else assert.equal(line.stack_with_default, true);
            throw new Error("after status line fixture");
          }), /after status line fixture/u);
          assert.deepEqual(JSON.parse(read(cliSettings)), prior);
          assert.equal(fs.statSync(cliSettings).ino, before);
          assert.equal(read(state.settings, "utf8"), state.original);
          return;
        }
        if (scenario === "antigravity-conflict" || scenario === "antigravity-rollback") {
          mkdir(path.dirname(antigravityHooks));
          const prior = scenario === "antigravity-conflict"
            ? { ...thirdParty, "coding-lights": { Stop: [{ command: "not-managed" }] } } : thirdParty;
          write(antigravityHooks, JSON.stringify(prior));
          const before = fs.statSync(antigravityHooks);
          write(agConfig, '{"schemaVersion":1,"antigravity":{"hookAccessEnabled":true}}');
          await assert.rejects(state.run("install", step => {
            if (step !== "antigravity") return;
            const managed = JSON.parse(read(antigravityHooks))["coding-lights"];
            assert.deepEqual(Object.keys(managed).sort(), ["PostInvocation", "PostToolUse", "PreInvocation", "SessionStart", "Stop"]);
            assert.equal(managed.PostToolUse[0].matcher, "*");
            throw new Error("after-antigravity fixture failure");
          }), scenario === "antigravity-conflict" ? /managed antigravity settings conflict/u : /after-antigravity/u);
          assert.deepEqual(JSON.parse(read(antigravityHooks)), prior);
          assert.equal(fs.statSync(antigravityHooks).ino, before.ino);
          assert.equal(read(state.settings, "utf8"), state.original);
          assert(fs.existsSync(path.join(tx, "rolled-back")));
          await state.run("rollback");
          assert.equal(fs.statSync(antigravityHooks).ino, before.ino);
          return;
        }
        if (scenario === "uninstall") {
          const media = path.join(root, "support/personal.mp4"), config = path.join(root, "support/runtime.json");
          write(media, "user media");
          write(config, JSON.stringify({...quotaConfig, claude: {...quotaConfig.claude, conversationMetadataAccessEnabled: true}}));
          mkdir(path.dirname(antigravityHooks));
          write(antigravityHooks, JSON.stringify(thirdParty));
          await state.run("install");
          assert(state.quiet() >= 2);
          assert.match(JSON.parse(read(state.settings)).statusLine.command, /statusline/u);
          const cli = JSON.parse(read(cliSettings));
          assert.equal(cli.statusLine.stack_with_default, true);
          cli.model = "chosen-later";
          cli.statusLine.padding = 1;
          write(cliSettings + ".rewritten", JSON.stringify(cli, null, 2));
          fs.renameSync(cliSettings + ".rewritten", cliSettings);
          const installedAg = JSON.parse(read(antigravityHooks));
          assert.deepEqual(installedAg["third-party"], thirdParty["third-party"]);
          assert.equal(installedAg["coding-lights"].Stop[0].timeout, 1);
          assert(!installedAg["coding-lights"].PreToolUse);
          installedAg.later = { Stop: [{ command: "user-added-later" }] };
          write(antigravityHooks, JSON.stringify(installedAg));
          write(config, '{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":true}}');
          assert.equal(read(path.join(tx, "previous.app/old-build"), "utf8"), "enrolled old App");
          assert.equal(fs.statSync(path.join(root, "support/native-hook-bin/coding-lights-native-helper")).mode & 0o777, 0o500);
          for (const filename of [state.settings, state.hooks]) {
            const current = read(filename, "utf8");
            assert(current.includes("third-party") && current.includes("native-hook-bin"));
            assert(!current.includes("dispatcher.py") && !current.includes("status.mjs"));
            const obj = JSON.parse(current);
            obj.hooks.Custom = [{ command: "user-added-later" }];
            if (filename === state.settings) {
              obj.hooks.Stop.push(JSON.parse(state.original).hooks.Stop[0]);
            }
            write(filename, JSON.stringify(obj));
          }
          const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", state.login]));
          assert.equal(plist.RunAtLoad, true); assert.equal(plist.KeepAlive, false);
          assert(!("StandardErrorPath" in plist || "StandardOutPath" in plist));
          assert.deepEqual(fs.readdirSync(path.dirname(state.login)), [path.basename(state.login)]);
          await state.run("uninstall");
          for (const filename of [state.settings, state.hooks]) {
            const current = read(filename, "utf8");
            assert(current.includes("user-added-later") && current.includes("third-party") && !current.includes("native-hook-bin"));
            assert(!current.includes("dispatcher.py"));
          }
          assert.deepEqual(JSON.parse(read(cliSettings)), {model: "chosen-later", statusLine: {padding: 1}});
          assert.equal(JSON.parse(read(state.settings)).statusLine, undefined);
          assert(!fs.existsSync(state.login));
          assert(state.loginUnloaded());
          assert.deepEqual(JSON.parse(read(antigravityHooks)), { ...thirdParty, later: installedAg.later });
          assert.deepEqual(fs.readdirSync(path.join(root, "extensions")), []);
          assert.equal(read(media, "utf8"), "user media");
          assert.deepEqual(JSON.parse(read(config)), { schemaVersion: 1, claude: { conversationMetadataAccessEnabled: true } });
          return;
        }
        if (scenario === "interrupted") {
          await assert.rejects(state.run("install", step => {
            if (step === "prepared") throw new Error("interrupted before publication");
          }), /interrupted before publication/u);
          assert(!fs.existsSync(tx));
          assert.equal(read(state.settings, "utf8"), state.original);
          mkdir(path.dirname(antigravityHooks));
          write(antigravityHooks, JSON.stringify(thirdParty));
        }
        const disabledBefore = scenario === "interrupted" ? fs.statSync(antigravityHooks) : null;
        const boundary = ({ "first-stop": "monitor", "vsix-restored": "vsix" })[scenario] ?? "claude";
        const edited = '{"hooks":{"Other":[{"command":"later save"}]}}';
        await assert.rejects(state.run("install", step => {
          if (step !== boundary) return;
          assert(fs.existsSync(path.join(tx, "claude")));
          assert(read(state.settings, "utf8").includes("native-hook-bin"));
          if (scenario === "third-party-save") {
            write(state.settings + ".saving", edited);
            fs.renameSync(state.settings + ".saving", state.settings);
          }
          if (scenario === "vsix-restored") {
            assert(!fs.readdirSync(path.join(root, "extensions")).some(name => name.endsWith(state.priorVersion)));
          }
          throw new Error("interrupted fixture");
        }), scenario === "third-party-save" ? /rollback conflict: claude/u : /interrupted fixture/u);
        if (disabledBefore) {
          assert.deepEqual(JSON.parse(read(antigravityHooks)), thirdParty);
          assert.equal(fs.statSync(antigravityHooks).ino, disabledBefore.ino);
          assert.equal(fs.statSync(antigravityHooks).mtimeMs, disabledBefore.mtimeMs);
          assert(!fs.existsSync(path.join(tx, "antigravity")));
        }
        if (scenario === "first-stop") {
          assert.deepEqual(state.stopped, ["monitor"]);
          for (const role of ["claude-watcher", "daemon", "ui"]) assert.equal(state.services.get(role).child.exitCode, null);
          assert(fs.existsSync(path.join(tx, "switching")));
          assert(fs.existsSync(path.join(tx, "vsix.json")));
          assert(read(state.settings, "utf8").includes("native-hook-bin"));
          assert(!fs.existsSync(state.login));
          await assert.rejects(state.run("rollback"), /independent sealed baseline recovery/u);
        } else {
          assert.deepEqual(state.stopped, []);
          assert.equal(read(state.settings, "utf8"), scenario === "third-party-save" ? edited : state.original);
          assert.equal(fs.existsSync(path.join(tx, "rolled-back")), scenario !== "third-party-save");
          if (scenario === "vsix-restored") {
            const actual = await hostOperations(root, path.join(root, "baseline")).extension();
            assert.equal(actual.installedVersion, state.priorVersion);
          }
        }
      });
    }
    for (const name of ["packages/daemon/dist/server.js", HELPER_PATH]) {
      const file = path.join(staged.app, RUNTIME_SUBTREE, name);
      const original = read(file), mode = fs.statSync(file).mode & 0o777;
      fs.chmodSync(file, 0o600); write(file, Buffer.concat([original, Buffer.from("x")])); fs.chmodSync(file, mode);
      await assert.rejects(verifyCandidate(staged.app, staged.manifest, staged.digest), /content closure/u);
      fs.chmodSync(file, 0o600); write(file, original); fs.chmodSync(file, mode);
    }
    const histRoot = temp();
    t.after(() => cleanup(histRoot));
    const histApp = path.join(histRoot, "Coding Lights.app");
    copySealedApp(staged.app, histApp);
    (function unseal(dir) {
      fs.chmodSync(dir, 0o700);
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, item.name);
        if (item.isDirectory()) unseal(p);
        else fs.chmodSync(p, (fs.statSync(p).mode & 0o111) ? 0o700 : 0o600);
      }
    })(histApp);
    const histRuntime = path.join(histApp, RUNTIME_SUBTREE);
    fs.unlinkSync(path.join(histRuntime, "packages/daemon/dist/server.js"));
    write(path.join(histRuntime, "scripts/typescript-artifacts.mjs"), "process.exit(0);\n");
    const unseal = (dir) => {
      fs.chmodSync(dir, 0o700);
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, item.name);
        if (item.isDirectory()) unseal(p);
        else fs.chmodSync(p, (fs.statSync(p).mode & 0o111) ? 0o700 : 0o600);
      }
    };
    const reseal = (dir) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, item.name);
        if (item.isDirectory()) reseal(p);
        else fs.chmodSync(p, (fs.statSync(p).mode & 0o111) ? 0o500 : 0o400);
      }
      fs.chmodSync(dir, 0o500);
    };
    for (const bin of ["bin/node", HELPER_PATH]) execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", path.join(histRuntime, bin)]);
    const newHelperSha = sha256(read(path.join(histRuntime, HELPER_PATH)));
    write(path.join(histRuntime, "config/native-helper.sha256"), newHelperSha + "\n");
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", histApp]);
    reseal(histApp);
    const histParsed = JSON.parse(staged.manifest);
    histParsed.runtime.helperSha256 = newHelperSha;
    histParsed.runtime.signedNodeSha256 = sha256(read(path.join(histRuntime, "bin/node")));
    histParsed.app.treeSha256 = (await fingerprintArtifactTree(histApp)).sha256;
    const histManifest = Buffer.from(JSON.stringify(histParsed) + "\n");
    await assert.rejects(verifyCandidate(histApp, histManifest, sha256(histManifest)), /missing a required product file/u);
    // Restore the required entrypoint and verify a historical bundle carrying its own legacy verifier passes.
    unseal(histApp);
    write(path.join(histRuntime, "packages/daemon/dist/server.js"), "// historical server\n", 0o600);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", histApp]);
    reseal(histApp);
    histParsed.app.treeSha256 = (await fingerprintArtifactTree(histApp)).sha256;
    const validHistManifest = Buffer.from(JSON.stringify(histParsed) + "\n");
    await verifyCandidate(histApp, validHistManifest, sha256(validHistManifest), { allowHistoricalArtifacts: true });
  });
  test("hostOperations stop(ui) pumps NSRunLoop to observe real Cocoa accessory app termination", async t => {
    const root = temp();
    let proc, closed;
    t.after(async () => {
      if (proc && proc.exitCode === null && proc.signalCode === null) { proc.kill("SIGKILL"); await closed; }
      cleanup(root);
    });
    const app = path.join(root, "Applications/Coding Lights.app");
    const macos = path.join(app, "Contents/MacOS");
    mkdir(macos);
    const exe = path.join(macos, "CodingLights");
    execFileSync("/usr/bin/clang", ["-framework", "Cocoa", "-x", "objective-c", "-", "-o", exe], {
      cwd: root,
      env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", DEVELOPER_DIR: process.env.DEVELOPER_DIR },
      input: `#include <Cocoa/Cocoa.h>
        int main(void) {
          @autoreleasepool {
            NSApplication *app = [NSApplication sharedApplication];
            [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(20 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
              [app terminate:nil];
            });
            [app run];
          }
          return 0;
        }`,
    });
    const info = { CFBundleIdentifier: "dev.coding-lights.stop-ui-probe", CFBundleExecutable: "CodingLights", CFBundlePackageType: "APPL" };
    write(path.join(app, "Contents/Info.plist"), execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"],
      { input: JSON.stringify(info) }));
    proc = spawn(exe, [], { cwd: "/", env: { HOME: root, TMPDIR: root, PATH: "" }, stdio: "ignore" });
    closed = once(proc, "close");
    const checkRegistered = `ObjC.import("AppKit");
      function run(args) {
        const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
        for (let i = 0; i < apps.count; i++) {
          const a = apps.objectAtIndex(i);
          const u = a.bundleURL;
          if (u && !u.isNil() && ObjC.unwrap(u.path) === args[0]) return "yes";
        }
        return "no";
      }`;
    let registered = false;
    for (let i = 0; i < 60 && proc.exitCode === null; i++) {
      const probe = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", checkRegistered, app], { encoding: "utf8" });
      if (probe.status === 0 && probe.stdout.trim() === "yes") { registered = true; break; }
      await delay(50);
    }
    assert(registered, "accessory Cocoa probe must register with NSWorkspace");
    await hostOperations(root, null).stop("ui");
    assert.deepEqual(await closed, [0, null]);
  });

  test("fresh install without Grok Build does not create ~/.cursor or its hooks", async t => {
    const root = temp(), build = temp(), ui = path.join(build, "synthetic-ui"), loc = layout(root);
    t.after(() => { cleanup(root); cleanup(build); });
    execFileSync("/usr/bin/clang", ["-x", "c", "-o", ui, "-"], { cwd: build,
      env: { HOME: build, TMPDIR: build, PATH: "/usr/bin:/bin", DEVELOPER_DIR: process.env.DEVELOPER_DIR },
      input: 'const char flavor[]="coding-lights-build-flavor:official"; int main(void){return flavor[0];}' });
    const staged = await candidate(build, ui, null, "official");
    const project = path.join(root, "projects"); mkdir(project); mkdir(loc.launchDir); mkdir(loc.support);
    const token = "e".repeat(43);
    write(path.join(loc.support, "daemon-access-token"), token);
    let running = false;
    const host = {
      quiet() {}, hasGrokBuild: () => false, stop() { running = false; }, unloadLogin() {},
      released() {}, start() { running = true; }, absent: () => true, running: () => running,
      verifyConfig() {},
      request(endpoint, credential) {
        if (credential !== token) throw Error("401");
        return { ok: true, data: endpoint === "health" ? { status: "running" } : [] };
      },
    };
    const result = await localTransaction({
      root, action: "install", candidate: build, candidateDigest: staged.digest, explicit: project, host,
    });
    assert.equal(result.grokBuildHooks, false);
    assert.equal(fs.existsSync(path.join(root, ".cursor")), false);
    assert.equal(fs.existsSync(path.join(root, ".claude/settings.json")), true);
    await localTransaction({ root, action: "uninstall", host });
    assert.equal(fs.existsSync(path.join(root, ".cursor")), false);
  });

  test("legacy native Grok Build receipt cleans up on upgrade and direct uninstall without Grok Build, and tolerates removed .cursor", async t => {
    const root = temp(), build = temp(), ui = path.join(build, "synthetic-ui"), loc = layout(root);
    t.after(() => { cleanup(root); cleanup(build); });
    execFileSync("/usr/bin/clang", ["-x", "c", "-o", ui, "-"], { cwd: build,
      env: { HOME: build, TMPDIR: build, PATH: "/usr/bin:/bin", DEVELOPER_DIR: process.env.DEVELOPER_DIR },
      input: 'const char flavor[]="coding-lights-build-flavor:official"; int main(void){return flavor[0];}' });
    const staged = await candidate(build, ui, null, "official");
    const project = path.join(root, "projects");
    const baseline = path.join(root, "baseline");
    for (const dir of [project, baseline, path.join(root, "extensions"), path.join(root, "cursor-data"), loc.launchDir, loc.support]) mkdir(dir);
    write(path.join(baseline, "cursor-cli"), fixtureCli, 0o500);
    const token = "d".repeat(43);
    write(path.join(loc.support, "daemon-access-token"), token);
    let grokPresent = true, running = false;
    const ops = hostOperations(root, baseline);
    const host = {
      quiet() {}, hasGrokBuild: () => grokPresent, stop() { running = false; }, unloadLogin() {},
      released() {}, start() { running = true; }, absent: () => true, running: () => running,
      verifyConfig() {},
      extension: () => ops.extension(),
      activate: (archive) => ops.activate(archive),
      request(endpoint, credential) {
        if (credential !== token) throw Error("401");
        return { ok: true, data: endpoint === "health" ? { status: "running" } : [] };
      },
    };
    const foreign = { command: "/third-party/cursor-hook" };
    mkdir(path.join(root, ".cursor"));
    const hooksFile = path.join(root, ".cursor/hooks.json");
    write(hooksFile, JSON.stringify({ version: 1, hooks: { stop: [foreign] } }));
    // Initial install while Grok Build is present writes native Grok Build hooks.
    await localTransaction({ root, action: "install", candidate: build, candidateDigest: staged.digest, explicit: project, host });
    assert(read(hooksFile, "utf8").includes("native-hook-bin"));
    // Simulate a prior release transaction whose inputs predated the grokBuildHooks flag.
    const tx1Inputs = path.join(loc.journal, "00000001/inputs");
    const priorInputs = JSON.parse(read(tx1Inputs));
    delete priorInputs.grokBuildHooks;
    write(tx1Inputs, JSON.stringify(priorInputs));

    // Case 1: Upgrade after Grok Build is removed cleans up native hooks while keeping third-party entries.
    grokPresent = false;
    await localTransaction({ root, action: "install", candidate: build, candidateDigest: staged.digest, host });
    assert(!read(hooksFile, "utf8").includes("native-hook-bin"));
    assert.deepEqual(JSON.parse(read(hooksFile)).hooks.stop, [foreign]);

    // Case 2: Re-install with Grok Build, strip grokBuildHooks from inputs, then delete ~/.cursor and uninstall directly.
    grokPresent = true;
    await localTransaction({ root, action: "install", candidate: build, candidateDigest: staged.digest, host });
    const tx3Inputs = path.join(loc.journal, "00000003/inputs");
    const legacyInputsObj = JSON.parse(read(tx3Inputs));
    delete legacyInputsObj.grokBuildHooks;
    write(tx3Inputs, JSON.stringify(legacyInputsObj));
    grokPresent = false;
    fs.rmSync(path.join(root, ".cursor"), { recursive: true, force: true });
    await localTransaction({ root, action: "uninstall", host });
    assert.equal(fs.existsSync(path.join(root, ".cursor")), false);
  });
}
