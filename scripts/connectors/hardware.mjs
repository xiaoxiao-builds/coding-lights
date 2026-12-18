import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {setTimeout as delay} from "node:timers/promises";
import {directLoopbackFetch, resolveDaemonAccessToken} from "../../packages/platform/src/shared/daemon-loopback.mjs";

const intervalMs = 1000;
const lifetimeMs = 3000;
const simulation = ["green", "yellow", "red", "offline", "green", "offline"];

// Only the trusted producer authenticates. Device code reads the pipe, never the daemon.
export async function readSignal(support, port) {
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return "offline";
    const token = resolveDaemonAccessToken({env: {CODING_LIGHT_ACCESS_TOKEN_FILE: path.join(support, "daemon-access-token")}});
    const response = await directLoopbackFetch("http://127.0.0.1:" + port + "/global-color", {
      headers: {Authorization: "Bearer " + token}, timeoutMs: 750, maxResponseBytes: 1024,
    });
    if (response.status !== 200) return "offline";
    const body = await response.json();
    const color = body?.data?.color;
    if (body?.ok === true && ["green", "yellow", "red"].includes(color)) return color;
  } catch {
    // Missing credentials, restarts and bad replies all invalidate the last reading.
  }
  return "offline";
}

async function* frames(support, stop) {
  const simulated = support === undefined;
  for (let i = 0; !simulated || i < simulation.length; i++) {
    const start = Date.now();
    const signal = simulated ? simulation[i] : await readSignal(support, 8765);
    const expires = start + lifetimeMs;
    const now = Date.now();
    yield JSON.stringify({
      version: 1, simulated, signal: now < start || now >= expires ? "offline" : signal, expires_at_ms: expires,
    }) + "\n";
    if (!simulated || i + 1 < simulation.length) {
      const elapsed = Math.max(0, Date.now() - start);
      try {
        await delay(Math.max(0, intervalMs - elapsed), undefined, {signal: stop});
      } catch (error) {
        if (stop?.aborted) return;
        throw error;
      }
    }
  }
}

export async function hardware(action, profile) {
  if (action === "watch" && profile === "installed" && process.platform === "darwin") {
    const support = path.join(os.userInfo().homedir, "Library/Application Support/CodingLights");
    return pipeline(frames(support), process.stdout);
  }
  if (profile !== undefined) throw new Error();
  if (action === "simulate") return pipeline(frames(), process.stdout);
  if (action === "guide") {
    process.stdout.write(fs.readFileSync(new URL("../../docs/HARDWARE.md", import.meta.url)));
    return;
  }
  if (action === "demo" || (action === "preview" && !process.stdin.isTTY)) {
    const {preview} = await import("../../examples/hardware/indicator.mjs");
    if (action === "preview") return preview();
    const demo = new AbortController();
    const input = Readable.from(frames(undefined, demo.signal));
    try {
      await preview(input);
    } finally {
      demo.abort();
      input.destroy();
    }
    return;
  }
  throw new Error();
}
