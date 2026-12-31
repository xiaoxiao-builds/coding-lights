import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { preview, receive } from "../examples/hardware/indicator.mjs";

test("the standalone hardware receiver reads a pipe and turns off at EOF", () => {
  const file = fileURLToPath(new URL("../examples/hardware/indicator.mjs", import.meta.url));
  const input = JSON.stringify({ version: 1, simulated: true, signal: "yellow", expires_at_ms: Date.now() + 3000 });
  const result = spawnSync(process.execPath, [file], { input: input + "\n", encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /off\n.*yellow.*\n.*off\n$/u);
});

test("hardware preview clears a broken or expired signal, recovers and goes dark at EOF", async () => {
  const sample = { version: 1, simulated: false, signal: "green", expires_at_ms: 4000 };
  const line = patch => JSON.stringify({ ...sample, ...patch });
  assert.equal(receive(line({}), 1000).remaining, 3000);
  assert.equal(receive(line({}), 4000), null);
  assert.equal(receive(line({}), 999), null);
  for (const patch of [{ version: 2 }, { simulated: "no" }, { signal: "offline" }, { signal: "unknown" }]) {
    assert.equal(receive(line(patch), 1500), null);
  }
  const fresh = signal => line({ signal, expires_at_ms: Date.now() + 3000 }) + "\n";
  const seen = [];
  await preview(Readable.from([fresh("green"), "{\n", fresh("yellow"), fresh("offline"), fresh("red")]),
    frame => seen.push(frame?.signal ?? "off"));
  assert.deepEqual(seen, ["off", "green", "off", "yellow", "off", "red", "off"]);
});

test("interrupting the pure-Rust connect hardware demo turns it off without waiting for later frames", {
  skip: process.platform !== "darwin" || !process.env.CODING_LIGHT_CONNECT_BIN,
  timeout: 8000,
}, async t => {
  const connectBin = process.env.CODING_LIGHT_CONNECT_BIN;
  const child = spawn(connectBin, ["hardware", "demo"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
  let output = "";
  let interrupted;
  child.stdout.setEncoding("utf8").on("data", chunk => {
    output += chunk;
    if (!interrupted && output.includes("green")) {
      interrupted = performance.now();
      child.kill("SIGINT");
    }
  });
  const [status] = await once(child, "close");
  assert.equal(status, 0);
  assert.match(output, /green.*\n.*off\n$/u);
  assert.ok(performance.now() - interrupted < 800, "demo stayed alive until the next frame");
});

test("pure-Rust connect draft and sender generate an executable Node sender projecting only allowlisted fields in order", {
  skip: process.platform !== "darwin" || !process.env.CODING_LIGHT_CONNECT_BIN,
  timeout: 10000,
}, async t => {
  const connectBin = process.env.CODING_LIGHT_CONNECT_BIN;
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cl-sender-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (args, input) => spawnSync(connectBin, args, { input, encoding: "utf8", cwd: dir, timeout: 10000 });

  const draft = ["draft", "tiny-cli", "Tiny CLI"];
  for (const input of ['{"read":"confirmed"}', '{"x":"failed","x":"running"}', '{"x":"running","url":"other"}']) {
    const rejected = run(draft, input);
    assert.notEqual(rejected.status, 0);
    assert.equal(rejected.stdout, "");
  }
  const events = { start: "running", finish: "waiting_confirm", exit: "inactive" };
  const drafted = run(draft, JSON.stringify(events));
  assert.equal(drafted.status, 0, drafted.stderr);
  assert.deepEqual(JSON.parse(drafted.stdout), { id: "tiny-cli", name: "Tiny CLI", version: 1, events });
  assert.match(drafted.stderr, /Not mapped.*waiting_approval/u);
  assert.match(drafted.stderr, /stale receipt rejected/u);
  assert.deepEqual(fs.readdirSync(dir), []);

  const manifest = path.join(dir, "tool.json");
  fs.writeFileSync(manifest, drafted.stdout);
  const generated = run(["sender", manifest]);
  assert.equal(generated.status, 0, generated.stderr);
  const modulePath = path.join(dir, "producer.mjs");
  fs.writeFileSync(modulePath, generated.stdout);

  const { bind } = await import(pathToFileURL(modulePath).href);
  const helper = path.join(dir, "capture");
  const log = path.join(dir, "events");
  fs.writeFileSync(
    helper,
    '#!/bin/sh\n[ "$*" = "send tiny-cli installed" ] || exit 1\n'
      + 'cd "$(/usr/bin/dirname "$0")" || exit 1\n/bin/cat >>events\necho >>events\n',
    { mode: 0o700 },
  );
  const callbacks = bind(helper);
  assert.deepEqual(Object.keys(callbacks).sort(), Object.keys(events).sort());
  const turn = { session: "s1", cwd: dir, tty: "ttys001" };
  callbacks.start({ ...turn, event: "other", completion: "stale", extra: true });
  callbacks.start(null);
  callbacks.finish(turn);
  callbacks.finish({ ...turn, completion: { id: "not-scalar" } });
  callbacks.start({ ...turn, session: "x".repeat(16384) });
  callbacks.finish({ ...turn, completion: "c1" });
  callbacks.exit(turn);

  const rows = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").slice(0, -1) : []);
  for (let i = 0; i < 150 && rows().length < 3; i++) await delay(20);
  assert.deepEqual(
    rows().map(row => JSON.parse(row)),
    [
      { ...turn, event: "start" },
      { ...turn, event: "finish", completion: "c1" },
      { ...turn, event: "exit" },
    ],
  );
});
