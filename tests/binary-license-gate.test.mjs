import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bundleNotices, cargoComponents, checkLicense, lightweightFiles, noticesPath, reviewedFonts, scanDependencies,
  verifyAppLayout, verifyDependencyEvidence, verifyFrontend, verifyNotices, verifyRuntime, verifyRuntimePackages,
} from "../scripts/packaging/binary-license-gate.mjs";
import {
  CONNECT_PATH,
  DATABASE_READER_PATH,
  FONT_NOTICE_PATH,
  HELPER_PATH,
  RUNTIME_SUBTREE,
} from "../scripts/packaging/runtime-app-integrity.mjs";
import { runtimeSources, sha256 } from "../scripts/packaging/sealed-app.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const mac = { skip: process.platform !== "darwin" || process.arch !== "arm64" };
const read = fs.readFileSync;
function temp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cl-notices-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(dir, file, data) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), data);
}

test("unknown terms, unsupported obligations, broken choices and missing licenses stop distribution", () => {
  for (const license of [null, "", "GPL-3.0", "MIT OR AGPL-3.0", "MIT AND Proprietary", "MIT OR", "MIT ()", "MIT ISC",
    "SEE LICENSE IN terms", "CC-BY-4.0", "OFL-1.1", "MPL-2.0", "(MIT OR BSD-3-Clause", "Apache-2.0 WITH Unknown-exception"]) {
    assert.throws(() => checkLicense({ name: "unknown", ecosystem: "npm", license }), /unreviewed license/u);
  }
  for (const license of [
    "(MIT OR Apache-2.0) AND Unicode-3.0",
    "MIT/Apache-2.0",
    "BSD-3-Clause AND MIT",
    "BSL-1.0",
    "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
  ]) {
    checkLicense({ name: "example", ecosystem: "cargo", license });
  }
});

test("Cargo target metadata must resolve the locked version and registry source", () => {
  const graph = { resolve: { root: "app", nodes: [{ id: "app" }, { id: "dep" }] }, packages: [
    { id: "app", name: "app", version: "1", manifest_path: "Cargo.toml", license: "Apache-2.0" },
    { id: "dep", name: "dep", version: "1", manifest_path: "dep/Cargo.toml", license: "MPL-2.0",
      source: "registry+https://github.com/rust-lang/crates.io-index" },
  ] };
  const lock = '[[package]]\nname = "app"\nversion = "1"\n[[package]]\nname = "dep"\nversion = "1"\nchecksum = "' + "a".repeat(64) + '"\n';
  assert.equal(cargoComponents(graph, lock)[1].entry.checksum, "a".repeat(64));
  assert.throws(() => cargoComponents(graph, lock.replace("dep", "other")), /unlocked/u);
  graph.packages[1].source = null;
  assert.throws(() => cargoComponents(graph, lock), /unverified/u);
  assert.throws(
    () => cargoComponents(graph, lock, new Map([["app", "Cargo.toml"], ["other-local", "other/Cargo.toml"]])),
    /unverified/u,
  );
  const allowed = new Map([["app", "Cargo.toml"], ["dep", "dep/Cargo.toml"]]);
  graph.packages[1].license = "Apache-2.0";
  assert.equal(cargoComponents(graph, lock, allowed)[1].entry.checksum, undefined);
  graph.packages[1].license = null;
  assert.throws(() => cargoComponents(graph, lock), /license/u);
});

test("real offline frontend edges, browser credits and unified locked Cargo workspace have reviewed texts with zero backend npm deps", mac, () => {
  const { components, texts, evidence, lockfiles } = scanDependencies();
  assert.deepEqual(Object.keys(lockfiles).sort(), ["Cargo.lock", "pnpm-lock.yaml"]);
  // Zero backend Node runtime npm dependencies in the shipped dependency graph.
  assert.equal(components.some(c => c.ecosystem === "npm" && c.name === "fastify"), false);
  assert.equal(components.some(c => c.scopes.includes("runtime")), false);
  for (const name of [
    "react", "scheduler", "vite",
    "coding-lights-native-helper", "coding-lights",
    "coding-lights-core", "coding-lights-os-lite", "coding-lights-database-reader",
    "coding-lights-engine", "coding-lights-collector", "coding-lights-connect",
  ]) {
    assert.ok(components.some(c => c.name === name), name);
  }
  // Per-binary dependency isolation (checks ALL versions of each crate via .filter(), not just .find()):
  // - native-helper, core, os-lite, connect stay pure sync without tokio/axum/rusqlite/reqwest.
  for (const crateName of ["tokio", "axum", "rusqlite", "libsqlite3-sys", "reqwest"]) {
    const matches = components.filter(c => c.ecosystem === "cargo" && c.name === crateName);
    for (const dep of matches) {
      for (const thinScope of ["packages/native-helper", "crates/core", "crates/os-lite", "crates/connect"]) {
        assert.ok(!dep.scopes.includes(thinScope), `${thinScope} must not depend on ${crateName}@${dep.version}`);
      }
    }
  }
  // - rusqlite / libsqlite3-sys are strictly isolated to database-reader, which has zero async/HTTP crates.
  for (const sqliteCrate of ["rusqlite", "libsqlite3-sys"]) {
    const matches = components.filter(c => c.ecosystem === "cargo" && c.name === sqliteCrate);
    assert.ok(matches.length > 0, `${sqliteCrate} must be present in Cargo graph`);
    for (const dep of matches) {
      assert.deepEqual(dep.scopes, ["crates/database-reader"], `${sqliteCrate}@${dep.version} must only be linked into database-reader`);
    }
  }
  for (const netCrate of ["tokio", "axum", "reqwest"]) {
    const matches = components.filter(c => c.ecosystem === "cargo" && c.name === netCrate);
    for (const dep of matches) {
      assert.ok(!dep.scopes.includes("crates/database-reader"), `database-reader must not depend on ${netCrate}@${dep.version}`);
    }
  }
  assert.deepEqual(components.filter(c => c.source).map(c => c.name).sort(),
    ["cssparser", "cssparser-macros", "dtoa-short", "option-ext", "selectors"]);
  assert.ok(components.some(c => c.name === "caniuse-lite" && c.attribution && c.scopes.includes("build")));
  assert.equal(components.filter(c => c.license === "OFL-1.1").length, 3);
  for (const c of components) {
    assert.ok(c.noticeSha256.length);
    for (const sha of c.noticeSha256) assert.equal(sha256(texts.get(sha)), sha);
  }
  verifyDependencyEvidence(evidence);
  for (const key of Object.keys(evidence)) assert.throws(() => verifyDependencyEvidence({ ...evidence, [key]: "changed" }), /unreviewed/u);
});

function runtimeFixture(appRoot) {
  const runtime = path.join(appRoot, RUNTIME_SUBTREE);
  write(runtime, HELPER_PATH, "helper-binary");
  write(runtime, DATABASE_READER_PATH, "reader-binary");
  write(runtime, CONNECT_PATH, "connect-binary");
  return {
    appRoot,
    runtime,
    helperSha256: sha256("helper-binary"),
    databaseReaderSha256: sha256("reader-binary"),
    connectSha256: sha256("connect-binary"),
  };
}

test("a tampered runtime binary or leaked Node.js runtime file fails before signing", t => {
  const fixture = runtimeFixture(temp(t));
  assert.equal(verifyRuntime(fixture.appRoot, fixture).helperSha256, fixture.helperSha256);
  for (const file of [HELPER_PATH, DATABASE_READER_PATH, CONNECT_PATH]) {
    const original = read(path.join(fixture.runtime, file));
    write(fixture.runtime, file, original.subarray(0, -1));
    assert.throws(() => verifyRuntime(fixture.appRoot, fixture), /mismatch/u);
    write(fixture.runtime, file, original);
  }
  for (const forbidden of ["bin/node", "licenses/node-LICENSE", "node_modules/x/package.json", "config/runtime.json"]) {
    const f = runtimeFixture(temp(t));
    write(f.runtime, forbidden, "retired");
    assert.throws(() => verifyRuntime(f.appRoot, f), /retired Node\.js runtime file forbidden/u);
  }
});

function frontend(dist) {
  write(dist, "index.html", "<html></html>");
  for (const font of Object.keys(reviewedFonts())) {
    const pkg = font.split("-latin-")[0];
    write(dist, "assets/" + font, read(path.join(root, "apps/desktop/node_modules/@fontsource", pkg, "files", font)));
  }
}

test("the lightweight frontend requires the reviewed fonts and excludes all eight media files", t => {
  const dist = temp(t);
  frontend(dist);
  const { fonts } = verifyFrontend(dist);
  assert.equal(Object.keys(fonts).length, 14);
  write(dist, "assets/" + Object.keys(fonts)[0], "changed");
  assert.throws(() => verifyFrontend(dist), /unexpected font/u);
  for (const file of ["dance-break.mp4", "dance.motion", "eye-break.mp4", "eye-break.en.mp4",
    "eye-guide.mp4", "eye-guide.en.mp4", "eye.motion", "flight.motion"]) {
    const dir = temp(t);
    write(dir, "nested/media/" + file, "unexpected");
    assert.throws(() => lightweightFiles(dir), /optional media/u);
  }
});

test("zero-Node runtime copy plan and temporary unsigned app produce repeatable notices, with tampering rejected", mac, t => {
  const dist = temp(t);
  frontend(dist);
  let prior;
  for (let i = 0; i < 2; i++) {
    const fixture = runtimeFixture(temp(t));
    const { appRoot, runtime } = fixture;
    const executable = "CodingLights";
    write(appRoot, "Contents/MacOS/" + executable, "desktop");
    write(appRoot, "Contents/Info.plist", "plist");
    fs.cpSync(path.join(root, "apps/desktop/src-tauri/resources"), path.join(appRoot, "Contents/Resources"), { recursive: true });
    write(appRoot, "Contents/Resources/icon.icns", read(path.join(root, "apps/desktop/src-tauri/icons/icon.icns")));
    const tree = lightweightFiles(appRoot);
    assert.throws(() => verifyAppLayout({ ...tree, "Contents/Resources/unknown.bin": "unknown" }, executable), /unreviewed/u);
    assert.throws(() => verifyAppLayout({ ...tree, [FONT_NOTICE_PATH]: "changed" }, executable), /resource/u);
    for (const file of runtimeSources) fs.cpSync(path.join(root, file), path.join(runtime, file), { recursive: true });
    const inventory = bundleNotices({ ...fixture, executable, dist });
    const txt = read(path.join(appRoot, noticesPath), "utf8");
    assert.match(txt, /optional break videos.*excluded/u);
    assert.match(txt, /Mozilla Public License Version 2\.0/u);
    assert.match(txt, /selectors\/0\.36\.1\/download/u);
    assert.match(txt, /caniuse-lite by Ben Briggs/u);
    assert.doesNotMatch(txt, /Node\.js includes third-party/u);
    assert.equal(txt.includes(root), false);
    if (prior) assert.deepEqual(inventory, prior);
    prior = inventory;
    verifyNotices(appRoot, inventory.noticeHashes);
    for (const file of Object.keys(inventory.noticeHashes)) {
      const original = read(path.join(appRoot, file));
      write(appRoot, file, "edited");
      assert.throws(() => verifyNotices(appRoot, inventory.noticeHashes), /mismatch/u);
      write(appRoot, file, original);
    }
    write(runtime, "docs/CONNECT.md", "tampered");
    assert.throws(() => verifyRuntimePackages(runtime), /unexpected or changed runtime file/u);
  }
});
