import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function installNativeHookFixture(parent, projectRoots, port, token = "c".repeat(48)) {
  const managed = process.env.CODING_LIGHT_NATIVE_HELPER;
  const digest = process.env.CODING_LIGHT_NATIVE_HELPER_SHA256;
  const name = process.platform === "win32"
    ? "coding-lights-native-helper.exe" : "coding-lights-native-helper";
  assert.ok(managed && path.isAbsolute(managed) && path.basename(managed) === name,
    "root wrapper must supply the managed native helper before this fixture");
  assert.match(digest ?? "", /^[0-9a-f]{64}$/u);
  assert.ok(fs.lstatSync(managed).isFile(), "managed helper must be a regular file");

  const support = path.join(parent, "native-hook-fixture");
  const bin = path.join(support, "native-hook-bin");
  fs.mkdirSync(support, { mode: 0o700 });
  fs.mkdirSync(bin, { mode: 0o700 });
  const bytes = fs.readFileSync(managed);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest,
    "managed helper changed after build attestation");
  const binary = path.join(bin, name);
  fs.writeFileSync(binary, bytes, { flag: "wx", mode: 0o500 });
  fs.chmodSync(binary, 0o500);
  const writePrivate = (name, text) => fs.writeFileSync(path.join(support, name), text, {
    flag: "wx", mode: 0o600,
  });
  writePrivate("native-hook-roots.json", JSON.stringify({
    schema_version: 1,
    project_search_roots: projectRoots.map((root) => fs.realpathSync.native(root)),
  }));
  writePrivate("fixture-port", String(port) + "\n");
  writePrivate("daemon-access-token", token + "\n");

  // Only fixture-owned roots and the Windows system executable search authority are inherited.
  const env = { HOME: parent, USERPROFILE: parent, TMPDIR: os.tmpdir() };
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return { binary, env, token };
}
