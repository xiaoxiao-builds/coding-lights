import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { releaseDmg } from "../scripts/packaging/release-dmg.mjs";
import { noticesPath } from "../scripts/packaging/binary-license-gate.mjs";
import { FONT_NOTICE_PATH, RUNTIME_BINARIES, RUNTIME_SUBTREE } from "../scripts/packaging/runtime-app-integrity.mjs";
import { sha256 } from "../scripts/packaging/sealed-app.mjs";
import { scanWorkflowSecurity } from "../scripts/public_source_audit.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const posix = { skip: process.platform === "win32" };
const appName = "Coding Lights.app";
const image = "Coding-Lights-0.2.0-arm64.dmg";
const read = file => fs.readFileSync(file, "utf8");
function write(file, bytes = "fixture") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}
function temp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cl-release-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, fault, detachFault) {
  const dir = temp(t);
  const dist = path.join(dir, "dist"), outDir = path.join(dir, "release");
  write(path.join(dist, "index.html"));
  const calls = [];
  let stage, mount, signed;
  const gate = ({ appRoot, dist: frontend }) => {
    calls.push("gate");
    assert.equal(frontend, dist);
    if (fault === "license") throw new Error("missing license");
    const noticeHashes = {};
    for (const name of [noticesPath, FONT_NOTICE_PATH,
      ...["LICENSE", "NOTICE", "TRADEMARKS.md", "ASSET_LICENSES.md", "LICENSES/CC-BY-4.0.txt",
        "LICENSES/CODING-LIGHTS-BRAND-ASSETS.md", "assets/brand-asset-manifest.json"].map(f => "Contents/Resources/licenses/" + f)]) {
      write(path.join(appRoot, name), name);
      noticeHashes[name] = sha256(name);
    }
    return { noticeHashes, optionalMedia: false, components: [{ name: "fixture", license: "MIT" }] };
  };
  const assemble = async ({ output, beforeSign, signingIdentity, variant, publicBundle }) => {
    stage = output;
    assert.equal(signingIdentity, "-");
    assert.equal(variant, "official");
    assert.equal(publicBundle, true);
    const appRoot = path.join(stage, appName);
    const exe = path.join(appRoot, "Contents/MacOS/CodingLights");
    write(exe, "unsigned");
    for (const bin of RUNTIME_BINARIES) write(path.join(appRoot, RUNTIME_SUBTREE, bin), "unsigned-helper");
    if (fault !== "skipped") await beforeSign({ appRoot });
    if (fault === "candidate-media") write(path.join(appRoot, "Contents/Resources/eye.motion"));
    calls.push("sign");
    if (fault === "sign") throw new Error("sign failed");
    write(exe, fault === "personal-path" ? `signed /Users/${path.basename(os.homedir())}/.cargo/registry/src/crate` : "signed");
    for (const bin of RUNTIME_BINARIES) write(path.join(appRoot, RUNTIME_SUBTREE, bin), "signed-helper");
    signed = appRoot;
    const manifest = JSON.stringify({ app: { version: "0.2.0", executable: "CodingLights", variant } });
    write(path.join(stage, "candidate.json"), manifest);
    return fault === "manifest" ? "invalid" : sha256(manifest);
  };
  const verify = async (app, manifest, digest, options) => {
    assert.equal(sha256(manifest), digest);
    assert.equal(options?.publicBundle, true);
    const step = app === signed ? "candidate" : "mounted";
    calls.push(step);
    if (fault === step) throw new Error(step + " signature failed");
    assert.equal(read(path.join(app, "Contents/MacOS/CodingLights")).startsWith("signed"), true);
    assert.equal(fs.existsSync(path.join(app, "Applications")), false);
  };
  const run = (tool, args) => {
    if (tool === "lipo") return fault === "architecture" ? "x86_64" : "arm64\n";
    assert.equal(tool, "hdiutil");
    const op = args[0];
    calls.push(op === "detach" && args[1] === "-force" ? "detach -force" : op);
    if (fault === op) throw new Error(op + " failed");
    switch (op) {
      case "create":
        assert.deepEqual(fs.readdirSync(stage).sort(), ["Applications", appName]);
        assert.equal(fs.readlinkSync(path.join(stage, "Applications")), "/Applications");
        assert.equal(fs.statSync(stage).mode & 0o777, 0o755);
        assert.equal(args[args.indexOf("-srcfolder") + 1], stage);
        assert.equal(args[args.indexOf("-format") + 1], "UDZO");
        write(args.at(-1), "simulated image bytes");
        return;
      case "verify":
        assert.equal(read(args[1]), "simulated image bytes");
        return;
      case "attach": {
        assert.ok(args.includes("-readonly") && args.includes("-nobrowse"));
        mount = args[args.indexOf("-mountpoint") + 1];
        t.after(() => fs.rmSync(mount, { recursive: true, force: true }));
        const mounted = path.join(mount, appName);
        fs.cpSync(signed, mounted, { recursive: true });
        fs.symlinkSync(fault === "link" ? "/wrong" : "/Applications", path.join(mount, "Applications"));
        if (fault === "file") write(path.join(mounted, "extra"));
        if (fault === "notice") write(path.join(mounted, noticesPath), "changed");
        return;
      }
      case "detach": {
        const forced = args[1] === "-force";
        assert.deepEqual(args, forced ? ["detach", "-force", mount] : ["detach", mount]);
        if (detachFault && !forced) throw new Error("mount busy");
        if (detachFault === "stuck") throw new Error("forced detach failed");
        fs.unlinkSync(path.join(mount, "Applications"));
        fs.rmSync(path.join(mount, appName), { recursive: true });
        fs.rmdirSync(mount);
        return;
      }
      default: throw new Error("unhandled command");
    }
  };
  return { calls, dist, dir, outDir, start: () => releaseDmg({ builtApp: "stub", dist, outDir }, { assemble, verify, gate, run }) };
}

test("license → ad hoc seal → verified stage → read-only disk image → detached release evidence", posix, async t => {
  const f = fixture(t);
  fs.mkdirSync(f.outDir);
  const result = await f.start();
  assert.deepEqual(f.calls, ["gate", "sign", "candidate", "create", "verify", "attach", "mounted", "detach"]);
  assert.equal(result.dmg, path.join(f.outDir, image));
  assert.deepEqual(fs.readdirSync(f.outDir).sort(), [image, image + ".sha256", "THIRD-PARTY-NOTICES.txt", "binary-inventory.json"]);
  assert.equal(read(result.dmg + ".sha256"), sha256("simulated image bytes") + "  " + image + "\n");
  const inventory = JSON.parse(read(path.join(f.outDir, "binary-inventory.json")));
  assert.equal(inventory.candidateFiles["Contents/MacOS/CodingLights"], sha256("signed"));
  assert.equal(inventory.noticeHashes[noticesPath], sha256(read(path.join(f.outDir, "THIRD-PARTY-NOTICES.txt"))));
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ["dist", "release"]);
});

test("a busy mount is detached with one forced retry before publishing", posix, async t => {
  const f = fixture(t, undefined, "busy");
  const result = await f.start();
  assert.deepEqual(f.calls.slice(-3), ["mounted", "detach", "detach -force"]);
  assert.equal(read(result.dmg), "simulated image bytes");
});

test("failed normal and forced detach block publication and preserve a mounted verification error", posix, async t => {
  for (const fault of [undefined, "mounted"]) {
    const f = fixture(t, fault, "stuck");
    await assert.rejects(f.start(), fault ? /mounted signature failed/u : /forced detach failed/u);
    assert.deepEqual(f.calls.slice(-3), ["mounted", "detach", "detach -force"]);
    assert.deepEqual(fs.readdirSync(f.dir), ["dist"]);
  }
});

test("failed assembly or verification never publishes partial output", posix, async t => {
  for (const [fault, pattern] of Object.entries({
    license: /missing license/u, skipped: /skipped binary license/u, sign: /sign failed/u,
    manifest: /manifest changed/u, candidate: /candidate signature/u, "candidate-media": /optional media/u,
    architecture: /arm64/u, "personal-path": /personal build path/u, create: /create failed/u, verify: /verify failed/u, attach: /attach failed/u,
    mounted: /mounted signature/u, link: /Applications link/u, notice: /SHA-256 mismatch/u,
    file: /mounted app files changed/u,
  })) {
    const f = fixture(t, fault);
    await assert.rejects(f.start(), pattern, fault);
    assert.deepEqual(fs.readdirSync(f.dir), ["dist"], fault);
    if (fault === "license") assert.deepEqual(f.calls, ["gate"]);
    if (["link", "mounted", "notice", "file"].includes(fault)) assert.equal(f.calls.at(-1), "detach", fault);
  }
});

test("preflight refuses media, nonempty destinations and directory aliases without overwriting files", posix, async t => {
  const f = fixture(t);
  write(path.join(f.dist, "media/dance-break.mp4"));
  await assert.rejects(f.start(), /optional media/u);
  const g = fixture(t);
  const prior = path.join(g.outDir, "previous");
  write(prior, "keep");
  await assert.rejects(g.start(), /new or empty/u);
  assert.equal(read(prior), "keep");
  const h = fixture(t);
  fs.symlinkSync(g.outDir, h.outDir);
  await assert.rejects(h.start(), /new or empty/u);
  assert.deepEqual([...f.calls, ...g.calls, ...h.calls], []);
});

test("a copied root runner forces the lightweight official build and bypasses local installation", { skip: process.platform !== "darwin" }, t => {
  const dir = temp(t);
  const runner = path.join(dir, "run");
  fs.copyFileSync(path.join(root, "run"), runner);
  // Every compiler and interpreter is a fixture. No real app or image is built.
  for (const [tool, stub] of Object.entries({
    node: 'if [ "$1" = -p ]; then case "$2" in process.arch) echo arm64;; *) echo 24;; esac; else echo "$CODING_LIGHTS_LIGHTWEIGHT $*" >> calls; fi',
    cargo: 'printf "%s\\n" "$CARGO_ENCODED_RUSTFLAGS" > cargo.rustflags; mkdir -p "$CARGO_TARGET_DIR/release"; echo helper > "$CARGO_TARGET_DIR/release/coding-lights-native-helper"; echo reader > "$CARGO_TARGET_DIR/release/database-reader"; echo connect > "$CARGO_TARGET_DIR/release/connect"',
    pnpm: 'printf "%s\\n" "$CARGO_ENCODED_RUSTFLAGS" > pnpm.rustflags; echo "$CODING_LIGHTS_LIGHTWEIGHT $*" >> calls',
  })) {
    write(path.join(dir, tool), "#!/bin/bash\n" + stub + "\n");
    fs.chmodSync(path.join(dir, tool), 0o700);
  }
  const options = { cwd: dir, env: { PATH: dir + ":/usr/bin:/bin", HOME: dir, CODING_LIGHTS_LIGHTWEIGHT: "0" }, encoding: "utf8" };
  assert.equal(spawnSync(runner, ["release-dmg", "--output", "oops"], options).status, 64);
  const result = spawnSync(runner, ["release-dmg", "--out-dir", "images"], options);
  assert.equal(result.status, 0, result.stderr);
  const calls = read(path.join(dir, "calls"));
  assert.match(calls, /1 .*tauri build .*tauri\.official\.conf\.json .*official-branding .*--no-sign .*--locked/u);
  assert.match(calls, /1 .*release-dmg\.mjs .*Coding Lights\.app --out-dir images/u);
  assert.doesNotMatch(calls, /local-install/u);
  for (const file of ["cargo.rustflags", "pnpm.rustflags"]) {
    const flags = read(path.join(dir, file));
    assert.match(flags, new RegExp(`--remap-path-prefix=${dir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}=/home/builder`, "u"));
    assert.match(flags, /--remap-path-prefix=[^=]+=\/cargo/u);
    assert.match(flags, /--remap-path-prefix=[^=]+=\/workspace/u);
  }
});

test("release automation passes the public workflow checks and keeps artifact upload last", () => {
  const file = ".github/workflows/release-dmg.yml";
  const text = read(path.join(root, file));
  const errors = [];
  scanWorkflowSecurity(file, text, errors);
  assert.deepEqual(errors, []);
  assert.ok(text.indexOf("run: ./run release-dmg") > text.indexOf("run: ./run public-audit"));
  assert.ok(text.indexOf("uses: actions/upload-artifact@") > text.indexOf("run: ./run docs-check"));
});
