#!/usr/bin/env node
// This endpoint carries no Grok Build metadata and has no daemon credential access.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const GROK_BUILD_WORKSPACE_WAKE_BYTE = 0x01;
export const GROK_BUILD_WORKSPACE_WAKE_MAX_BYTES = 64 * 1024;
export const GROK_BUILD_WORKSPACE_WAKE_DEADLINE_MS = 500;

export function resolveGrokBuildWorkspaceWakePath({ home = os.homedir(), env = process.env } = {}) {
  const appSupport = env.CODING_LIGHT_APP_SUPPORT_DIR;
  const support = env.CODING_LIGHT_SUPPORT_DIR;
  if (appSupport && support && path.resolve(appSupport) !== path.resolve(support)) {
    throw new Error("Conflicting support directories");
  }
  const directory = appSupport || support || path.join(home, "Library", "Application Support", "CodingLights");
  if (!path.isAbsolute(directory) || /[\u0000-\u001f\u007f]/u.test(directory)) {
    throw new Error("Invalid support directory");
  }
  const endpoint = path.join(path.resolve(directory), "grok-wake-v2", "w.sock");
  // Keep the conservative macOS path budget for both fixed names, including UTF-8 bytes.
  if ([endpoint, path.join(path.dirname(endpoint), "b.sock")].some((value) => Buffer.byteLength(value) > 102)) {
    throw new Error("Wake endpoint path is too long");
  }
  return endpoint;
}

function safeEndpoint(socketPath, uid) {
  if (uid === null) return false;
  const ancestors = [];
  let current = path.parse(socketPath).root;
  for (const part of path.dirname(socketPath).slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    ancestors.push(info);
  }
  const directory = fs.lstatSync(path.dirname(socketPath));
  const socket = fs.lstatSync(socketPath);
  const alias = fs.lstatSync(path.join(path.dirname(socketPath), "b.sock"));
  const valid = directory.uid === uid && (directory.mode & 0o7777) === 0o700
    && [socket, alias].every((entry) => entry.uid === uid && entry.isSocket() && !entry.isSymbolicLink()
      && (entry.mode & 0o7777) === 0o600 && entry.nlink === 2)
    && socket.dev === alias.dev && socket.ino === alias.ino;
  return valid ? { directory, socket, alias, ancestors } : null;
}

function sameEndpoint(before, after) {
  return before && after && before.ancestors.length === after.ancestors.length
    && before.ancestors.every((entry, index) => {
      const other = after.ancestors[index];
      return entry.dev === other.dev && entry.ino === other.ino && entry.uid === other.uid && entry.mode === other.mode;
    }) && ["directory", "socket", "alias"].every((key) =>
    before[key].dev === after[key].dev && before[key].ino === after[key].ino
    && before[key].ctimeMs === after[key].ctimeMs);
}

export function discardWorkspaceWakeInput(input, { signal, maxBytes = GROK_BUILD_WORKSPACE_WAKE_MAX_BYTES } = {}) {
  return new Promise((resolve) => {
    let bytes = 0;
    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      input.removeListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
      input.pause?.();
      resolve(accepted);
    };
    const onData = (chunk) => {
      bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
      if (bytes > maxBytes) finish(false);
    };
    const onEnd = () => finish(true);
    const onError = () => finish(false);
    const onClose = () => finish(false);
    const onAbort = () => finish(false);
    if (signal?.aborted || input.destroyed) { finish(false); return; }
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
    input.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
    input.resume?.();
  });
}

export async function sendGrokBuildWorkspaceWake({
  input = process.stdin,
  home = process.env.HOME || os.homedir(),
  env = process.env,
  deadlineMs = GROK_BUILD_WORKSPACE_WAKE_DEADLINE_MS,
  expectedUid = typeof process.getuid === "function" ? process.getuid() : null,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(Math.max(deadlineMs, 1), GROK_BUILD_WORKSPACE_WAKE_DEADLINE_MS));
  try {
    if (!await discardWorkspaceWakeInput(input, { signal: controller.signal })) return false;
    const socketPath = resolveGrokBuildWorkspaceWakePath({ home, env });
    const endpoint = safeEndpoint(socketPath, expectedUid);
    if (controller.signal.aborted || !endpoint) return false;
    return await new Promise((resolve) => {
      const socket = net.createConnection({ path: socketPath });
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(socketTimer);
        controller.signal.removeEventListener("abort", onAbort);
        socket.destroy();
        resolve(ok);
      };
      const onAbort = () => finish(false);
      const socketTimer = setTimeout(onAbort, 250);
      controller.signal.addEventListener("abort", onAbort, { once: true });
      socket.once("connect", () => {
        if (controller.signal.aborted) { finish(false); return; }
        // Detect known pathname replacements; this is not an atomic peer-credential protocol.
        try { if (!sameEndpoint(endpoint, safeEndpoint(socketPath, expectedUid))) { finish(false); return; } }
        catch { finish(false); return; }
        socket.end(Buffer.from([GROK_BUILD_WORKSPACE_WAKE_BYTE]), () => finish(true));
      });
      socket.once("error", () => finish(false));
      socket.once("close", () => finish(false));
    });
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

if (pathToFileURL(process.argv[1] || "").href === import.meta.url) {
  sendGrokBuildWorkspaceWake().finally(() => {
    process.stdin.destroy();
    process.stdout.write("{}\n");
  });
}
