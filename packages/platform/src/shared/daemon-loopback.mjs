import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const DEFAULT_DAEMON_REQUEST_TIMEOUT_MS = 2000;
export const DEFAULT_DAEMON_RESPONSE_MAX_BYTES = 256 * 1024;
const ACCESS_TOKEN_FILE_MAX_BYTES = 130;
const DAEMON_EVENT_URL_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):([0-9]{1,5})\/event$/u;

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

export function resolveDaemonAccessToken({
  env = process.env,
  platform = process.platform,
  homeDir = env.HOME || os.homedir(),
  afterTokenRead,
  onTokenRead,
} = {}) {
  const directToken = env.CODING_LIGHT_ACCESS_TOKEN;
  if (directToken) return validateAccessToken(directToken, "CODING_LIGHT_ACCESS_TOKEN");
  const tokenPath = daemonAccessTokenPath({ env, platform, homeDir });
  let raw;
  try {
    raw = readAccessTokenFile(tokenPath, platform, { afterTokenRead, onTokenRead }).raw;
  } catch (error) {
    throw new Error(`Coding Lights daemon access token is unavailable at ${tokenPath}`, { cause: error });
  }
  return validateAccessToken(raw.replace(/(?:\r\n|\n)$/, ""), "Daemon access token file");
}

export function createDaemonAccessTokenCache() {
  let cached = null;
  return {
    get({
      env = process.env,
      platform = process.platform,
      homeDir = env.HOME || os.homedir(),
      afterTokenRead,
      onTokenRead,
    } = {}) {
      const directToken = env.CODING_LIGHT_ACCESS_TOKEN;
      if (directToken) {
        cached = null;
        return validateAccessToken(directToken, "CODING_LIGHT_ACCESS_TOKEN");
      }
      const tokenPath = daemonAccessTokenPath({ env, platform, homeDir });
      let before;
      try {
        before = accessTokenFileIdentity(tokenPath, platform);
      } catch (error) {
        cached = null;
        throw new Error(`Coding Lights daemon access token is unavailable at ${tokenPath}`, { cause: error });
      }
      if (
        cached
        && cached.path === tokenPath
        && sameAccessTokenFileIdentity(cached.identity, before)
      ) {
        return cached.token;
      }
      try {
        const { raw, identity } = readAccessTokenFile(tokenPath, platform, {
          afterTokenRead,
          onTokenRead,
        });
        const token = validateAccessToken(
          raw.replace(/(?:\r\n|\n)$/, ""),
          "Daemon access token file",
        );
        cached = { path: tokenPath, identity, token };
        return token;
      } catch (error) {
        cached = null;
        throw new Error(`Coding Lights daemon access token is unavailable at ${tokenPath}`, { cause: error });
      }
    },
    invalidate() {
      cached = null;
    },
  };
}

export function normalizeDaemonEventUrl(value) {
  const match = DAEMON_EVENT_URL_PATTERN.exec(String(value || ""));
  if (!match) throw new Error("Coding Lights daemon event URL must be an exact loopback /event URL");
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Coding Lights daemon event URL port is invalid");
  }
  return `http://${match[1]}:${port}/event`;
}

export function daemonProjectsUrl(eventUrl) {
  return new URL("/projects", normalizeDaemonEventUrl(eventUrl)).href;
}

export function daemonMonitorHealthUrl(eventUrl) {
  return new URL("/monitor-health", normalizeDaemonEventUrl(eventUrl)).href;
}

// Derive both routes from one checked endpoint. No caller supplies a destination
// after credentials have been read, including on the single rotation retry.
export function createWatcherClient({
  daemonEventUrl, fetchImpl = directLoopbackFetch, tokenCache = createDaemonAccessTokenCache(),
  env, platform, homeDir, afterTokenRead, onTokenRead, requestTimeoutMs,
}) {
  const endpoint = normalizeDaemonEventUrl(daemonEventUrl).replace("://localhost:", "://127.0.0.1:");
  const projectsUrl = daemonProjectsUrl(endpoint);
  const monitorHealthUrl = daemonMonitorHealthUrl(endpoint);
  if (typeof fetchImpl !== "function") throw new TypeError("Watcher requires a fetch implementation");
  const access = { env, platform, homeDir, afterTokenRead, onTokenRead };
  async function request(url, init, signal) {
    async function send() {
      signal?.throwIfAborted();
      const token = tokenCache.get(access);
      if (!token) throw new Error("Missing watcher credential");
      signal?.throwIfAborted();
      return fetchImpl(url, {
        ...init, signal, timeoutMs: requestTimeoutMs,
        headers: { ...init.headers, Authorization: `Bearer ${token}` },
      });
    }
    const response = await send();
    signal?.throwIfAborted();
    if (response.status !== 401) return response;
    tokenCache.invalidate();
    const retried = await send();
    signal?.throwIfAborted();
    return retried;
  }
  return {
    projects(lease, signal) {
      const headers = lease ? { "X-Coding-Lights-Watcher-Lease": lease } : {};
      return request(projectsUrl, { method: "GET", headers }, signal);
    },
    post(body, signal) {
      return request(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      }, signal);
    },
    monitorHealth(body, signal) {
      return request(monitorHealthUrl, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      }, signal);
    },
  };
}

export const STALE_GENERATION_CONFLICT_CODE = "stale_generation";
export const STALE_ACKNOWLEDGEMENT_CONFLICT_CODE = "stale_acknowledgement";

export function isStaleGenerationConflict(status, data) {
  if (status !== 409 || !data || typeof data !== "object") return false;
  return (
    data.code === STALE_GENERATION_CONFLICT_CODE
    || data.code === STALE_ACKNOWLEDGEMENT_CONFLICT_CODE
  );
}

export async function reportWatcherEvent(client, event, { signal, body, includeData = false } = {}) {
  const response = await client.post(body ?? JSON.stringify(event), signal);
  let data = null;
  try {
    data = await response.json();
  } catch {
    // A malformed acknowledgement is never a successful delivery.
  }
  const status = response.status ?? null;
  const ok = Boolean(response.ok) && data?.ok === true;
  const staleConflict = !ok && isStaleGenerationConflict(status, data);
  const result = { ok, staleConflict, status, event };
  if (includeData) result.data = data;
  return result;
}

export function directLoopbackFetch(input, init = {}) {
  return requestLoopbackJson(input, init, {
    port: value => value ? Number(value) : undefined,
    decode: bytes => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  });
}

// Share request limits and cleanup. Each client keeps its response decoding rules.
export function requestLoopbackJson(input, init, { port, decode, limit = DEFAULT_DAEMON_RESPONSE_MAX_BYTES }) {
  return new Promise((resolve, reject) => {
    const url = new URL(input);
    if (url.protocol !== "http:" || url.username || url.password
      || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")) {
      throw new Error("Expected a local daemon URL");
    }
    const timeoutMs = positiveInteger(init.timeoutMs, DEFAULT_DAEMON_REQUEST_TIMEOUT_MS);
    const maxResponseBytes = Math.min(
      positiveInteger(init.maxResponseBytes, limit), limit,
    );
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
        json: async () => JSON.parse(decode(body.subarray(0, length))),
      });
    };
    const request = http.request({
      protocol: "http:",
      hostname: "127.0.0.1",
      port: port(url.port),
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
      // Most replies are tiny. Do not reserve the full snapshot limit for each event.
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

export function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function validateAccessToken(token, source) {
  if (!ACCESS_TOKEN_PATTERN.test(token)) {
    throw new Error(`${source} is invalid`);
  }
  return token;
}

function accessTokenFileIdentity(tokenPath, platform) {
  return accessTokenFileIdentityFromStats(
    fs.lstatSync(tokenPath, { bigint: true }),
    platform,
  );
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

function tokenOpenFlags(platform) {
  let flags = fs.constants.O_RDONLY;
  if (platform !== "win32") {
    const noFollow = fs.constants.O_NOFOLLOW;
    if (typeof noFollow !== "number") {
      throw new Error("Daemon access token no-follow reads are unavailable");
    }
    flags |= noFollow;
  }
  return flags;
}

function readAccessTokenFile(tokenPath, platform, { afterTokenRead, onTokenRead } = {}) {
  const pathBefore = accessTokenFileIdentity(tokenPath, platform);
  const descriptor = fs.openSync(tokenPath, tokenOpenFlags(platform));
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
    onTokenRead?.(total);
    if (total > ACCESS_TOKEN_FILE_MAX_BYTES) {
      throw new Error("Daemon access token file is too large");
    }
    afterTokenRead?.();

    let descriptorAfter;
    let pathAfter;
    try {
      descriptorAfter = accessTokenFileIdentityFromStats(
        fs.fstatSync(descriptor, { bigint: true }),
        platform,
      );
      pathAfter = accessTokenFileIdentity(tokenPath, platform);
    } catch (error) {
      throw new Error("Daemon access token file changed while it was being read", { cause: error });
    }
    if (
      !sameAccessTokenFileIdentity(descriptorBefore, descriptorAfter)
      || !sameAccessTokenFileIdentity(descriptorAfter, pathAfter)
    ) {
      throw new Error("Daemon access token file changed while it was being read");
    }
    return {
      raw: bytes.subarray(0, total).toString("utf8"),
      identity: descriptorAfter,
    };
  } finally {
    fs.closeSync(descriptor);
  }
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
