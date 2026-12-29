import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stopApp } from "../scripts/packaging/local-install.mjs";
import {
  CONNECT_PATH,
  DATABASE_READER_PATH,
  HELPER_BINDING_PATH,
  RUNTIME_BINARIES,
  RUNTIME_SUBTREE,
} from "../scripts/packaging/runtime-app-integrity.mjs";
import { assembleResources, sealApp, sha256, verifyCandidate } from "../scripts/packaging/sealed-app.mjs";

const helper = process.env.CODING_LIGHT_NATIVE_HELPER;
const helperSha256 = process.env.CODING_LIGHT_NATIVE_HELPER_SHA256;
const databaseReader = process.env.CODING_LIGHT_DATABASE_READER_BIN;
const databaseReaderSha256 = process.env.CODING_LIGHT_DATABASE_READER_SHA256;
const connectBin = process.env.CODING_LIGHT_CONNECT_BIN;
const connectSha256 = process.env.CODING_LIGHT_CONNECT_SHA256;
const read = fs.readFileSync;
const mkdir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const write = (file, data, mode = 0o600) => fs.writeFileSync(file, data, { mode });
const temp = () => fs.mkdtempSync("/private/tmp/cl-install-");

function cleanup(root) {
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

async function candidate(parent, executable, variant = "source", { publicBundle = false } = {}) {
  const app = path.join(parent, "Coding Lights.app");
  const contents = path.join(app, "Contents");
  mkdir(path.join(contents, "MacOS"));
  fs.copyFileSync(executable, path.join(contents, "MacOS/CodingLights"));
  fs.chmodSync(path.join(contents, "MacOS/CodingLights"), 0o700);
  const plist = {
    CFBundleIdentifier: variant === "official" ? "com.coding-lights.desktop" : "dev.coding-lights.source",
    CFBundleShortVersionString: "0.1.0",
    CFBundleVersion: "1",
    CFBundleExecutable: "CodingLights",
    CFBundlePackageType: "APPL",
    NSAppleEventsUsageDescription: "用于跳转到你主动点击的 Terminal 或 iTerm 对话标签页。",
  };
  write(
    path.join(contents, "Info.plist"),
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(plist) }),
  );
  const notice = "licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt";
  const font = path.join(contents, "Resources", notice);
  mkdir(path.dirname(font));
  fs.copyFileSync(fileURLToPath(new URL("../apps/desktop/src-tauri/resources/" + notice, import.meta.url)), font);
  const facts = await assembleResources(app, {
    helper,
    helperSha256,
    databaseReader,
    databaseReaderSha256,
    connect: connectBin,
    connectSha256,
  });
  const manifest = await sealApp(app, facts, variant, { publicBundle });
  write(path.join(parent, "candidate.json"), manifest, 0o400);
  return { app, manifest, digest: sha256(manifest) };
}

test("verifyCandidate rejects tampered bundled native-helper, database-reader, or connect", async t => {
  const build = temp();
  t.after(() => cleanup(build));
  const staged = await candidate(build, helper);
  for (const name of RUNTIME_BINARIES) {
    const file = path.join(staged.app, RUNTIME_SUBTREE, name);
    const original = read(file), mode = fs.statSync(file).mode & 0o777;
    fs.chmodSync(file, 0o600);
    write(file, Buffer.concat([original, Buffer.from("x")]));
    fs.chmodSync(file, mode);
    await assert.rejects(verifyCandidate(staged.app, staged.manifest, staged.digest), /content closure/u);
    fs.chmodSync(file, 0o600);
    write(file, original);
    fs.chmodSync(file, mode);
  }
});

test("relocated zero-Node App executes native connect and database-reader with checkout and Node denied", async t => {
  const build = temp(), isolated = temp();
  t.after(() => { cleanup(build); cleanup(isolated); });
  const staged = await candidate(build, helper);
  const app = path.join(isolated, "Moved.app");
  fs.chmodSync(staged.app, 0o700);
  fs.renameSync(staged.app, app);
  fs.chmodSync(app, 0o500);
  const runtime = path.join(app, RUNTIME_SUBTREE);

  // Confirm strictly zero Node.js artifacts in relocated runtime.
  assert.equal(fs.existsSync(path.join(runtime, "bin")), false);
  assert.equal(fs.existsSync(path.join(runtime, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(runtime, "packages")), false);
  assert.equal(fs.existsSync(path.join(runtime, "config/runtime.json")), false);

  const checkout = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
  const isolation = [
    "-D", "CHECKOUT=" + checkout,
    "-p", '(version 1)(allow default)(deny file-read* (subpath (param "CHECKOUT")))'
      + '(deny process-exec (regex #"/node$"))',
  ];
  // Prove the sandbox truly blocks both checkout reads AND any node execution.
  const deniedCheckout = spawnSync("/usr/bin/sandbox-exec", [...isolation, "/bin/cat", path.join(checkout, "package.json")],
    { cwd: "/", env: { PATH: "", LC_ALL: "C" }, encoding: "utf8" });
  assert.notEqual(deniedCheckout.status, 0);
  const deniedNode = spawnSync("/usr/bin/sandbox-exec", [...isolation, process.execPath, "-v"],
    { cwd: "/", env: { PATH: "", LC_ALL: "C" }, encoding: "utf8" });
  assert.notEqual(deniedNode.status, 0);

  // 1. Pure-Rust `connect` binary executes all offline and hardware modes with zero Node.
  const connect = (...args) => execFileSync("/usr/bin/sandbox-exec",
    [...isolation, path.join(runtime, CONNECT_PATH), ...args], {
      cwd: "/", env: { HOME: isolated, PATH: "", NODE_OPTIONS: "--invalid-helper-option" },
      encoding: "utf8", timeout: 15000,
    });
  assert.match(connect("guide"), /enable "\$MANIFEST" installed/u);
  const mappingCheck = connect("check");
  assert.match(mappingCheck, /ReplyReady waiting_confirm yellow/u);
  assert.match(mappingCheck, /replay quiet, next reply yellow, stale receipt rejected/u);
  const example = path.join(runtime, "skills/coding-lights-platform-parity/references/connector.example.json");
  assert.match(connect("sender", example), /export function bind/u);
  assert.throws(() => connect("opencode", "check"));
  assert.match(connect("hardware", "guide"), /hardware watch installed/u);
  const signals = connect("hardware", "simulate").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(signals.map(frame => frame.signal), ["green", "yellow", "red", "offline", "green", "offline"]);
  for (const frame of signals) {
    assert.deepEqual(Object.keys(frame).sort(), ["expires_at_ms", "signal", "simulated", "version"]);
    assert.equal(frame.version, 1);
    assert.equal(frame.simulated, true);
    assert.ok(Number.isSafeInteger(frame.expires_at_ms));
  }
  const preview = execFileSync("/usr/bin/sandbox-exec", [...isolation, path.join(runtime, CONNECT_PATH), "hardware", "preview"], {
    cwd: "/", env: { HOME: isolated, PATH: "" }, encoding: "utf8", timeout: 15000,
    input: JSON.stringify({ ...signals[0], expires_at_ms: Date.now() + 3000 }) + "\n",
  });
  assert.match(preview, /green \(simulation\)[\s\S]*off\s*$/u);

  // 2. Pure-Rust `database-reader` queries a synthetic SQLite DB via APFS CoW snapshot with PATH="" and zero Node.
  const codexDir = path.join(isolated, ".codex");
  mkdir(codexDir);
  const dbPath = path.join(codexDir, "state_5.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      name TEXT,
      creator_account_id TEXT,
      creator_user_id TEXT
    );
    INSERT INTO threads (id, name, creator_account_id, creator_user_id)
    VALUES ('00000001-0000-4000-8000-000000000001', 'Zero Node Title', 'acct-1', 'user-1');
  `);
  db.close();
  const readerRun = spawnSync("/usr/bin/sandbox-exec", [
    ...isolation,
    path.join(runtime, DATABASE_READER_PATH),
  ], {
    cwd: "/",
    env: { HOME: isolated, TMPDIR: isolated, PATH: "" },
    input: JSON.stringify({
      op: "codex_state_db",
      database_path: dbPath,
      expected_identity_key: sha256(JSON.stringify(["chatgpt", "acct-1", "user-1"])),
      title_thread_ids: ["00000001-0000-4000-8000-000000000001"],
    }),
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(readerRun.status, 0, readerRun.stderr);
  const parsed = JSON.parse(readerRun.stdout.trim());
  assert.equal(parsed.op, "codex_state_db");
  assert.equal(parsed.loaded, true);
  assert.equal(parsed.presentations["00000001-0000-4000-8000-000000000001"].title, "Zero Node Title");
});

test("stopApp pumps NSRunLoop to observe real Cocoa accessory app termination", async t => {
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
  await stopApp(app, root);
  assert.deepEqual(await closed, [0, null]);
});

test("public DMG bundle uses Finder-removable modes while keeping runtime binaries and binding read-only", async t => {
  const build = temp(), copyRoot = temp(), ui = path.join(build, "synthetic-ui");
  t.after(() => { cleanup(build); cleanup(copyRoot); });
  execFileSync("/usr/bin/clang", ["-x", "c", "-o", ui, "-"], {
    cwd: build,
    env: { HOME: build, TMPDIR: build, PATH: "/usr/bin:/bin", DEVELOPER_DIR: process.env.DEVELOPER_DIR },
    input: 'const char flavor[]="coding-lights-build-flavor:official"; int main(void){return flavor[0];}',
  });
  const staged = await candidate(build, ui, "official", { publicBundle: true });
  assert.equal(fs.statSync(staged.app).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(staged.app, "Contents/Info.plist")).mode & 0o777, 0o644);
  assert.equal(fs.statSync(path.join(staged.app, "Contents/MacOS/CodingLights")).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(staged.app, RUNTIME_SUBTREE)).mode & 0o777, 0o755);
  assert.equal(fs.existsSync(path.join(staged.app, RUNTIME_SUBTREE, "bin/node")), false);
  assert.equal(fs.existsSync(path.join(staged.app, RUNTIME_SUBTREE, "node_modules")), false);
  for (const bin of RUNTIME_BINARIES) {
    assert.equal(fs.statSync(path.join(staged.app, RUNTIME_SUBTREE, bin)).mode & 0o777, 0o555, bin);
  }
  assert.equal(fs.statSync(path.join(staged.app, RUNTIME_SUBTREE, HELPER_BINDING_PATH)).mode & 0o777, 0o444);

  await verifyCandidate(staged.app, staged.manifest, staged.digest, { publicBundle: true });
  await assert.rejects(verifyCandidate(staged.app, staged.manifest, staged.digest), /artifact is writable/u);

  // Simulating drag-out from a DMG and trashing without pre-chmod must succeed cleanly.
  const copied = path.join(copyRoot, "Coding Lights.app");
  execFileSync("/bin/cp", ["-Rp", staged.app, copied]);
  await verifyCandidate(copied, staged.manifest, staged.digest, { publicBundle: true });
  fs.rmSync(copied, { recursive: true });
  assert.equal(fs.existsSync(copied), false);
});
