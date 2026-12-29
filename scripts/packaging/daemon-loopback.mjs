// Minimal authenticated loopback HTTP and private access-token reader for local
// macOS installation verification (`scripts/packaging/local-install.mjs`).
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/u;
const DEFAULT_DAEMON_REQUEST_TIMEOUT_MS = 2000;
export const DEFAULT_DAEMON_RESPONSE_MAX_BYTES = 256 * 1024;
const ACCESS_TOKEN_FILE_MAX_BYTES = 130;

function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

export function daemonAccessTokenPath({
  env = process.env,
  platform = process.platform,
  homeDir = env.HOME || os.homedir(),
} = {}) {
  const explicitPath = env.CODING_LIGHT_ACCESS_TOKEN_FILE;
  if (explicitPath) return explicitPath;
  if (platform === "darwin") {
    return path.posix.join(homeDir, "Library", "Application Support", "CodingLightsSource", "daemon-access-token");
  }
  if (platform === "win32") {
    const appData = env.LOCALAPPDATA || env.APPDATA;
    if (!appData) {
      throw new Error("Coding Lights daemon access token path requires LOCALAPPDATA or APPDATA");
    }
    return path.win32.join(appData, "CodingLightsSource", "daemon-access-token");
  }
  return path.posix.join(homeDir, ".coding-lights-source", "daemon-access-token");
}

function validateAccessToken(token, source) {
  if (!ACCESS_TOKEN_PATTERN.test(token)) {
    throw new Error(`${source} is invalid`);
  }
  return token;
}

function accessTokenFileIdentityFromStats(stats, platform) {
  if (
    stats.isSymbolicLink()
    || !stats.isFile()
    || stats.size < 0n
    || stats.size > BigInt(ACCESS_TOKEN_FILE_MAX_BYTES)
    || stats.nlink !== 1n
  ) {
    throw new Error("Daemon access token path must be a small regular file");
  }
  if (platform !== "win32") {
    if (typeof process.getuid !== "function" || stats.uid !== BigInt(process.getuid())) {
      throw new Error("Daemon access token file must be owned by the current user");
    }
    if ((stats.mode & 0o777n) !== 0o600n) {
      throw new Error("Daemon access token file permissions must be 0600");
    }
  }
  return {
    device: stats.dev,
    inode: stats.ino,
    size: stats.size,
    modifiedAtNs: stats.mtimeNs,
    changedAtNs: stats.ctimeNs,
    mode: stats.mode,
    owner: stats.uid,
    links: stats.nlink,
  };
}

function sameAccessTokenFileIdentity(left, right) {
  return left.device === right.device
    && left.inode === right.inode
    && left.size === right.size
    && left.modifiedAtNs === right.modifiedAtNs
    && left.changedAtNs === right.changedAtNs
    && left.mode === right.mode
    && left.owner === right.owner
    && left.links === right.links;
}

function readAccessTokenFile(tokenPath, platform) {
  const pathBefore = accessTokenFileIdentityFromStats(fs.lstatSync(tokenPath, { bigint: true }), platform);
  let flags = fs.constants.O_RDONLY;
  if (platform !== "win32") {
    const noFollow = fs.constants.O_NOFOLLOW;
    if (typeof noFollow !== "number") {
      throw new Error("Daemon access token no-follow reads are unavailable");
    }
    flags |= noFollow;
  }
  const descriptor = fs.openSync(tokenPath, flags);
  try {
    const descriptorBefore = accessTokenFileIdentityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      platform,
    );
    if (!sameAccessTokenFileIdentity(pathBefore, descriptorBefore)) {
      throw new Error("Daemon access token file changed before it could be read");
    }
    const bytes = Buffer.alloc(ACCESS_TOKEN_FILE_MAX_BYTES + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = fs.readSync(descriptor, bytes, total, bytes.length - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total > ACCESS_TOKEN_FILE_MAX_BYTES) {
      throw new Error("Daemon access token file is too large");
    }
    const descriptorAfter = accessTokenFileIdentityFromStats(
      fs.fstatSync(descriptor, { bigint: true }),
      platform,
    );
    const pathAfter = accessTokenFileIdentityFromStats(fs.lstatSync(tokenPath, { bigint: true }), platform);
    if (
      !sameAccessTokenFileIdentity(descriptorBefore, descriptorAfter)
      || !sameAccessTokenFileIdentity(descriptorAfter, pathAfter)
    ) {
      throw new Error("Daemon access token file changed while it was being read");
    }
    return bytes.subarray(0, total).toString("utf8");
  } finally {
    fs.closeSync(descriptor);
  }
}

export function resolveDaemonAccessToken({
  env = process.env,
  platform = process.platform,
  homeDir = env.HOME || os.homedir(),
} = {}) {
  const directToken = env.CODING_LIGHT_ACCESS_TOKEN;
  if (directToken) return validateAccessToken(directToken, "CODING_LIGHT_ACCESS_TOKEN");
  const tokenPath = daemonAccessTokenPath({ env, platform, homeDir });
  let raw;
  try {
    raw = readAccessTokenFile(tokenPath, platform);
  } catch (error) {
    throw new Error(`Coding Lights daemon access token is unavailable at ${tokenPath}`, { cause: error });
  }
  return validateAccessToken(raw.replace(/(?:\r\n|\n)$/u, ""), "Daemon access token file");
}

export function directLoopbackFetch(input, init = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(input);
    if (url.protocol !== "http:" || url.username || url.password
      || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")) {
      throw new Error("Expected a local daemon URL");
    }
    const timeoutMs = positiveInteger(init.timeoutMs, DEFAULT_DAEMON_REQUEST_TIMEOUT_MS);
    const maxResponseBytes = Math.min(
      positiveInteger(init.maxResponseBytes, DEFAULT_DAEMON_RESPONSE_MAX_BYTES),
      DEFAULT_DAEMON_RESPONSE_MAX_BYTES,
    );
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let response;
    let settled = false;
    let deadlineTimer;
    let terminalError;
    const cleanup = () => {
      clearTimeout(deadlineTimer);
      if (response) {
        response.off("error", onResponseError);
        response.off("data", onResponseData);
        response.off("end", onResponseEnd);
      }
    };
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const fail = (error) => settle(reject, terminalError ?? error);
    const onRequestError = (error) => fail(error);
    const onRequestClose = () => {
      request.off("error", onRequestError);
      request.off("close", onRequestClose);
    };
    const onResponseError = (error) => fail(error);
    let body;
    let length = 0;
    const onResponseData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.length > maxResponseBytes - length) {
        terminalError = new Error("Coding Lights daemon response is too large");
        response.destroy();
        request.destroy();
        fail(terminalError);
        return;
      }
      if (length + buffer.length > body.length) {
        const size = Math.max(body.length * 2, length + buffer.length);
        const grown = Buffer.allocUnsafe(Math.min(size, maxResponseBytes));
        body.copy(grown, 0, 0, length);
        body = grown;
      }
      buffer.copy(body, length);
      length += buffer.length;
    };
    const onResponseEnd = () => {
      const status = response.statusCode ?? 0;
      settle(resolve, {
        ok: status >= 200 && status < 300,
        status,
        json: async () => JSON.parse(decoder.decode(body.subarray(0, length))),
      });
    };
    const request = http.request({
      protocol: "http:",
      hostname: "127.0.0.1",
      port: url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      method: init.method || "GET",
      headers: init.headers,
      signal: init.signal,
      agent: false,
    }, (incomingResponse) => {
      if (settled) {
        incomingResponse.destroy();
        return;
      }
      response = incomingResponse;
      const contentLength = Number(response.headers["content-length"]);
      if (Number.isSafeInteger(contentLength) && contentLength > maxResponseBytes) {
        terminalError = new Error("Coding Lights daemon response is too large");
        response.destroy();
        request.destroy();
        fail(terminalError);
        return;
      }
      body = Buffer.allocUnsafe(Number.isSafeInteger(contentLength) && contentLength >= 0
        ? contentLength : Math.min(4096, maxResponseBytes));
      response.once("error", onResponseError);
      response.on("data", onResponseData);
      response.once("end", onResponseEnd);
    });
    request.once("error", onRequestError);
    request.once("close", onRequestClose);
    deadlineTimer = setTimeout(() => {
      terminalError = new Error("Coding Lights daemon request timed out");
      response?.destroy();
      request.destroy();
      fail(terminalError);
    }, timeoutMs);
    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}
