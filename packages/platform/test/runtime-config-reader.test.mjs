import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readPrivateRuntimeConfig } from "../../shared/dist/private-config.js";

test("private runtime reader requires exact protected file and strict opt-in schema", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lights-runtime-reader-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filename = path.join(dir, "runtime.json");
  const env = {CODING_LIGHT_RUNTIME_CONFIG_FILE: filename};
  const read = () => readPrivateRuntimeConfig({env}).grokBuildConversationMetadataAccessEnabled;
  assert.equal(read(), false);
  fs.writeFileSync(filename, JSON.stringify({schemaVersion: 1, grokBuild: {conversationMetadataAccessEnabled: true}}), {mode: 0o600});
  assert.equal(read(), true);
  assert.equal(readPrivateRuntimeConfig({env}).videoMuted, false);
  fs.writeFileSync(filename, JSON.stringify({schemaVersion: 1, break: {videoMuted: true}, grokBuild: {conversationMetadataAccessEnabled: true}}));
  assert.equal(readPrivateRuntimeConfig({env}).videoMuted, true);
  fs.chmodSync(filename, 0o644); assert.equal(read(), false); fs.chmodSync(filename, 0o600);
  const link = path.join(dir, "link.json"); fs.symlinkSync(filename, link);
  assert.equal(readPrivateRuntimeConfig({env: {CODING_LIGHT_RUNTIME_CONFIG_FILE: link}}).grokBuildConversationMetadataAccessEnabled, false);
  fs.writeFileSync(filename, '{"schemaVersion":1,"grokBuild":{"conversationMetadataAccessEnabled":true},"unknown":"PRIVATE"}');
  assert.equal(read(), false);
  fs.writeFileSync(filename, '{"schemaVersion":1,"grokBuild":{"conversationMetadataAccessEnabled":true,"conversationMetadataAccessEnabled":false}}');
  assert.equal(read(), false);
});

test("runtime configuration inode replacement is rejected before any bytes read", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lights-runtime-race-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const filename = path.join(dir, "runtime.json");
  fs.writeFileSync(filename, '{"schemaVersion":1}', {mode: 0o600});
  let reads = 0;
  const fake = {...fs, fstatSync: fd => ({...fs.fstatSync(fd), ino: -1}), readSync() { reads++; throw Error("never read"); }};
  const config = readPrivateRuntimeConfig({env: {CODING_LIGHT_RUNTIME_CONFIG_FILE: filename}, fsImpl: fake});
  assert.equal(config.grokBuildConversationMetadataAccessEnabled, false);
  assert.equal(reads, 0);
});
