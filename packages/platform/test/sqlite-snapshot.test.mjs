import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  supportsZeroDataCopySqliteSnapshots,
  withStableReadonlySqliteSnapshot,
} from "../src/shared/sqlite-snapshot.mjs";

const MODULE_URL = new URL("../src/shared/sqlite-snapshot.mjs", import.meta.url).href;

function runInTmp(tmpDir, source, { args = [], env = {} } = {}) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, MODULE_URL, ...args], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: tmpDir, ...env },
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

test("external SQLite inspection never falls back to byte copies on unsupported platforms", () => {
  assert.equal(supportsZeroDataCopySqliteSnapshots("linux"), false);
  assert.equal(supportsZeroDataCopySqliteSnapshots("win32"), false);
  assert.equal(supportsZeroDataCopySqliteSnapshots("darwin"), true);
});

test("startup recovery does not create a missing snapshot container", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-sqlite-missing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  runInTmp(root, `
    const { recoverStaleReadonlySqliteSnapshots } = await import(process.argv[1]);
    recoverStaleReadonlySqliteSnapshots();
  `);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("external SQLite inspection reads WAL without modifying source and discards results on drift", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-sqlite-drift-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, "source.db");
  const writer = new DatabaseSync(databasePath);
  try {
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE proof(value TEXT); INSERT INTO proof VALUES ('before');");
    const familyState = () => ["", "-wal", "-shm"].map((suffix) => {
      const file = databasePath + suffix;
      const { ino, mode, size, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
      return { bytes: fs.readFileSync(file), ino, mode, size, mtimeNs, ctimeNs };
    });
    const before = familyState();
    assert.equal(
      withStableReadonlySqliteSnapshot(databasePath, (db) => db.prepare("SELECT value FROM proof").get().value),
      "before",
    );
    assert.deepEqual(familyState(), before);

    assert.throws(() => {
      withStableReadonlySqliteSnapshot(databasePath, (db) => {
        writer.exec("INSERT INTO proof VALUES ('after');");
        return db.prepare("SELECT value FROM proof").get().value;
      });
    }, /changed while it was being inspected/u);
  } finally {
    writer.close();
  }
});

test("a SIGKILL snapshot lease is reclaimed by one startup cleanup pass while live leases survive", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-sqlite-sigkill-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const databasePath = path.join(root, "source.db");
  const writer = new DatabaseSync(databasePath);
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE proof(value TEXT); INSERT INTO proof VALUES ('ok');");
  writer.close();

  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
       const { withStableReadonlySqliteSnapshot } = await import(process.argv[1]);
       withStableReadonlySqliteSnapshot(process.argv[2], () => {
         fs.writeSync(1, "READY\\n");
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
       });`,
      MODULE_URL,
      databasePath,
    ],
    { env: { ...process.env, TMPDIR: root }, stdio: ["ignore", "pipe", "pipe"] },
  );

  await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      out += chunk;
      if (out.includes("READY")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`child exited early: ${code}`)));
  });

  const container = path.join(fs.realpathSync(root), "coding-lights-sqlite-snapshots-v1");
  const liveEntries = fs.readdirSync(container);
  assert.equal(liveEntries.length, 1);

  // While the owner process is alive, startup recovery must preserve its lease.
  runInTmp(root, `
    const { recoverStaleReadonlySqliteSnapshots } = await import(process.argv[1]);
    recoverStaleReadonlySqliteSnapshots();
  `);
  assert.deepEqual(fs.readdirSync(container), liveEntries);

  // Once SIGKILL terminates the owner, one recovery pass removes both lease and empty container.
  child.kill("SIGKILL");
  await once(child, "exit");
  runInTmp(root, `
    const { recoverStaleReadonlySqliteSnapshots } = await import(process.argv[1]);
    recoverStaleReadonlySqliteSnapshots();
  `);
  assert.equal(fs.existsSync(container), false);
});

test("stale recovery preserves symlinks, hardlinks, permissive files, unexpected names, and oversized containers", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-sqlite-safe-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const container = path.join(fs.realpathSync(root), "coding-lights-sqlite-snapshots-v1");
  fs.mkdirSync(container, { mode: 0o700 });

  const deadPid = 999_999_991;
  const external = path.join(root, "keep.txt");
  fs.writeFileSync(external, "keep", { mode: 0o600 });

  const symlinkLease = path.join(container, `lease-${deadPid}-${randomBytes(16).toString("hex")}`);
  fs.mkdirSync(symlinkLease, { mode: 0o700 });
  fs.symlinkSync(external, path.join(symlinkLease, "snapshot.db"));

  const hardlinkLease = path.join(container, `lease-${deadPid}-${randomBytes(16).toString("hex")}`);
  fs.mkdirSync(hardlinkLease, { mode: 0o700 });
  fs.linkSync(external, path.join(hardlinkLease, "snapshot.db"));

  const permissiveLease = path.join(container, `lease-${deadPid}-${randomBytes(16).toString("hex")}`);
  fs.mkdirSync(permissiveLease, { mode: 0o700 });
  fs.writeFileSync(path.join(permissiveLease, "snapshot.db"), "x", { mode: 0o644 });

  const unexpectedLease = path.join(container, `lease-${deadPid}-${randomBytes(16).toString("hex")}`);
  fs.mkdirSync(unexpectedLease, { mode: 0o700 });
  fs.writeFileSync(path.join(unexpectedLease, "notes.txt"), "x", { mode: 0o600 });

  const malformedLease = path.join(container, `lease-v1-${deadPid}-${randomBytes(16).toString("hex")}-${randomBytes(16).toString("hex")}`);
  fs.mkdirSync(malformedLease, { mode: 0o700 });
  fs.writeFileSync(path.join(malformedLease, "snapshot.db"), "keep", { mode: 0o600 });

  const removableLease = path.join(container, `lease-${deadPid}-${randomBytes(16).toString("hex")}`);
  fs.mkdirSync(removableLease, { mode: 0o700 });
  fs.writeFileSync(path.join(removableLease, "snapshot.db"), "stale", { mode: 0o600 });

  runInTmp(root, `
    const { recoverStaleReadonlySqliteSnapshots } = await import(process.argv[1]);
    recoverStaleReadonlySqliteSnapshots();
  `);

  assert.equal(fs.existsSync(removableLease), false);
  assert.equal(fs.existsSync(malformedLease), true);
  assert.equal(fs.existsSync(symlinkLease), true);
  assert.equal(fs.existsSync(hardlinkLease), true);
  assert.equal(fs.existsSync(permissiveLease), true);
  assert.equal(fs.existsSync(unexpectedLease), true);
  assert.equal(fs.readFileSync(external, "utf8"), "keep");

  // Also verify >64 container entries fails closed without deleting anything.
  const hugeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cl-sqlite-huge-"));
  t.after(() => fs.rmSync(hugeRoot, { recursive: true, force: true }));
  const hugeContainer = path.join(fs.realpathSync(hugeRoot), "coding-lights-sqlite-snapshots-v1");
  fs.mkdirSync(hugeContainer, { mode: 0o700 });
  for (let i = 0; i < 65; i += 1) {
    fs.mkdirSync(path.join(hugeContainer, `lease-${deadPid}-${String(i).padStart(32, "0")}`), { mode: 0o700 });
  }
  runInTmp(hugeRoot, `
    const { recoverStaleReadonlySqliteSnapshots } = await import(process.argv[1]);
    recoverStaleReadonlySqliteSnapshots();
  `);
  assert.equal(fs.readdirSync(hugeContainer).length, 65);
});

test("external SQLite inspection rejects an untrusted helper override", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-sqlite-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "source.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE t(x INT);");
  db.close();
  const fakeHelper = path.join(root, "fake-helper");
  fs.writeFileSync(fakeHelper, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

  runInTmp(root, `
    const { withStableReadonlySqliteSnapshot } = await import(process.argv[1]);
    try {
      withStableReadonlySqliteSnapshot(process.argv[2], () => null);
      process.exitCode = 2;
    } catch (error) {
      if (!/managed native helper/u.test(error.message)) throw error;
    }
  `, { args: [dbPath], env: { CODING_LIGHT_NATIVE_HELPER: fakeHelper } });
});

test("managed native CoW clone preserves source identity and rejects unsafe output", (t) => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const helper = process.env.CODING_LIGHT_NATIVE_HELPER;
  assert.ok(helper && fs.existsSync(helper), "native clone requires the managed binary");
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cl-sqlite-cow-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source.db");
  fs.writeFileSync(source, "payload", { mode: 0o600 });
  const destination = path.join(root, "cloned.db");
  const ok = spawnSync(helper, ["clone", source, destination], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.readFileSync(destination, "utf8"), "payload");
  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  assert.notEqual(fs.statSync(destination).ino, fs.statSync(source).ino);

  // Refuses overwriting an existing destination.
  const dup = spawnSync(helper, ["clone", source, destination], { encoding: "utf8" });
  assert.notEqual(dup.status, 0);
});
