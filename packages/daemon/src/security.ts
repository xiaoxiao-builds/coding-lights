import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ACCESS_TOKEN_FILE_NAME = "daemon-access-token";
const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const ACCESS_TOKEN_FILE_MAX_BYTES = 130;

export const PRODUCTION_ORIGINS = new Set([
  "tauri://localhost",
  "http://tauri.localhost",
]);

export const DEVELOPMENT_ORIGINS = new Set([
  "http://localhost:5180",
  "http://127.0.0.1:5180",
]);

export interface AccessTokenOptions {
  accessToken?: string;
  accessTokenFile?: string;
}

interface AccessTokenPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export function isValidAccessToken(token: string): boolean {
  return ACCESS_TOKEN_PATTERN.test(token);
}

export function defaultAccessTokenFile(options: AccessTokenPathOptions = {}): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const support = env.CODING_LIGHT_APP_SUPPORT_DIR;
  if (support) {
    const paths = platform === "win32" ? path.win32 : path.posix;
    if (!paths.isAbsolute(support)) throw new Error("App support directory must be absolute");
    return paths.join(support, ACCESS_TOKEN_FILE_NAME);
  }
  if (platform === "darwin") {
    return path.posix.join(homeDir, "Library", "Application Support", "CodingLightsSource", ACCESS_TOKEN_FILE_NAME);
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || env.APPDATA;
    if (!localAppData) {
      throw new Error("LOCALAPPDATA is required to locate the daemon access token");
    }
    return path.win32.join(localAppData, "CodingLightsSource", ACCESS_TOKEN_FILE_NAME);
  }
  return path.posix.join(homeDir, ".coding-lights-source", ACCESS_TOKEN_FILE_NAME);
}

function normalizeStoredToken(raw: string): string {
  const token = raw.replace(/(?:\r\n|\n)$/, "");
  if (!isValidAccessToken(token)) {
    throw new Error("Daemon access token is invalid");
  }
  return token;
}

interface TokenFileSnapshot {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  uid: bigint;
  nlink: bigint;
}

function tokenFileSnapshot(
  info: fs.BigIntStats,
  platform: NodeJS.Platform,
): TokenFileSnapshot {
  if (
    info.isSymbolicLink()
    || !info.isFile()
    || info.size < 0n
    || info.size > BigInt(ACCESS_TOKEN_FILE_MAX_BYTES)
    || info.nlink !== 1n
  ) {
    throw new Error("Daemon access token must be a small single-link regular file");
  }
  if (platform !== "win32") {
    if (typeof process.getuid !== "function" || info.uid !== BigInt(process.getuid())) {
      throw new Error("Daemon access token must be owned by the current user");
    }
    if ((info.mode & 0o777n) !== 0o600n) {
      throw new Error("Daemon access token permissions must be 0600");
    }
  }
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    mode: info.mode,
    uid: info.uid,
    nlink: info.nlink,
  };
}

function sameTokenFileSnapshot(
  left: TokenFileSnapshot,
  right: TokenFileSnapshot,
): boolean {
  return Object.keys(left).every((key) => (
    left[key as keyof TokenFileSnapshot] === right[key as keyof TokenFileSnapshot]
  ));
}

function tokenOpenFlags(platform: NodeJS.Platform): number {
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

function readTokenFile(
  tokenFile: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathBefore = tokenFileSnapshot(
    fs.lstatSync(tokenFile, { bigint: true }),
    platform,
  );
  const descriptor = fs.openSync(tokenFile, tokenOpenFlags(platform));
  try {
    const descriptorBefore = tokenFileSnapshot(
      fs.fstatSync(descriptor, { bigint: true }),
      platform,
    );
    if (!sameTokenFileSnapshot(pathBefore, descriptorBefore)) {
      throw new Error("Daemon access token changed before it could be read");
    }

    const bytes = Buffer.alloc(ACCESS_TOKEN_FILE_MAX_BYTES + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = fs.readSync(
        descriptor,
        bytes,
        total,
        bytes.length - total,
        null,
      );
      if (count === 0) break;
      total += count;
    }
    if (total > ACCESS_TOKEN_FILE_MAX_BYTES) {
      throw new Error("Daemon access token file is too large");
    }

    let descriptorAfter: TokenFileSnapshot;
    let pathAfter: TokenFileSnapshot;
    try {
      descriptorAfter = tokenFileSnapshot(
        fs.fstatSync(descriptor, { bigint: true }),
        platform,
      );
      pathAfter = tokenFileSnapshot(
        fs.lstatSync(tokenFile, { bigint: true }),
        platform,
      );
    } catch (error) {
      throw new Error("Daemon access token changed while it was being read", {
        cause: error,
      });
    }
    if (
      !sameTokenFileSnapshot(descriptorBefore, descriptorAfter)
      || !sameTokenFileSnapshot(descriptorAfter, pathAfter)
    ) {
      throw new Error("Daemon access token changed while it was being read");
    }
    return normalizeStoredToken(bytes.subarray(0, total).toString("utf8"));
  } finally {
    fs.closeSync(descriptor);
  }
}

function createTokenFile(tokenFile: string, token: string): void {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  if (process.platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number") {
    flags |= fs.constants.O_NOFOLLOW;
  }
  const descriptor = fs.openSync(tokenFile, flags, 0o600);
  try {
    if (process.platform !== "win32") {
      fs.fchmodSync(descriptor, 0o600);
    }
    const bytes = Buffer.from(`${token}\n`, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += fs.writeSync(
        descriptor,
        bytes,
        offset,
        bytes.length - offset,
        null,
      );
    }
    fs.fsyncSync(descriptor);
    const descriptorSnapshot = tokenFileSnapshot(
      fs.fstatSync(descriptor, { bigint: true }),
      process.platform,
    );
    const pathSnapshot = tokenFileSnapshot(
      fs.lstatSync(tokenFile, { bigint: true }),
      process.platform,
    );
    if (!sameTokenFileSnapshot(descriptorSnapshot, pathSnapshot)) {
      throw new Error("Created daemon access token path changed unexpectedly");
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

export function loadOrCreateAccessToken(options: AccessTokenOptions = {}): string {
  if (options.accessToken !== undefined) {
    if (!isValidAccessToken(options.accessToken)) {
      throw new Error("Configured daemon access token is invalid");
    }
    return options.accessToken;
  }

  const envToken = process.env.CODING_LIGHT_ACCESS_TOKEN;
  if (envToken) {
    if (!isValidAccessToken(envToken)) {
      throw new Error("CODING_LIGHT_ACCESS_TOKEN is invalid");
    }
    return envToken;
  }

  const configuredTokenFile = options.accessTokenFile ?? process.env.CODING_LIGHT_ACCESS_TOKEN_FILE;
  const tokenFile = configuredTokenFile || defaultAccessTokenFile();

  try {
    return readTokenFile(tokenFile);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }

  const generated = randomBytes(32).toString("base64url");
  try {
    createTokenFile(tokenFile, generated);
    return generated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return readTokenFile(tokenFile);
  }
}

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const normalized = host.trim().toLowerCase();
  return /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(normalized)
    || /^\[::1\](?::\d{1,5})?$/.test(normalized);
}

export function isTrustedOrigin(origin: string, allowDevelopmentOrigins: boolean): boolean {
  return PRODUCTION_ORIGINS.has(origin)
    || (allowDevelopmentOrigins && DEVELOPMENT_ORIGINS.has(origin));
}

export function bearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(authorization);
  return match?.[1];
}

export function websocketToken(protocolHeader: string | undefined): string | undefined {
  if (!protocolHeader) return undefined;
  for (const protocol of protocolHeader.split(",").map((value) => value.trim())) {
    if (protocol.startsWith("coding-lights.auth.")) {
      return protocol.slice("coding-lights.auth.".length);
    }
  }
  return undefined;
}

export function hasWebsocketBaseProtocol(protocolHeader: string | undefined): boolean {
  return Boolean(protocolHeader?.split(",").some((value) => value.trim() === "coding-lights"));
}

export function tokenMatches(candidate: string | undefined, expected: string): boolean {
  const candidateDigest = createHash("sha256").update(candidate ?? "").digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}
