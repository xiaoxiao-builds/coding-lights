import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";
import { codingLightsRuntimeConfigDefaults, parseCodingLightsRuntimeConfigText, DEFAULT_HOST, DEFAULT_PORT } from "@coding-lights/shared";
import type { CodingLightsRuntimeConfig } from "@coding-lights/shared";
import { resolveProjectIdentity } from "@coding-lights/platform/project-identity";
const CODEX_PLATFORM_COMMAND_MAX_OUTPUT_BYTES = 512 * 1024;
const RUNTIME_CONFIG_MAX_FILE_BYTES = 64 * 1024;
const RUNTIME_CONFIG_FILE_ENV = "CODING_LIGHT_RUNTIME_CONFIG_FILE";
const APP_SUPPORT_DIR_ENV = "CODING_LIGHT_APP_SUPPORT_DIR";
const CODEX_AUTH_MAX_FILE_BYTES = 64 * 1024;
export function codexDaemonEndpoints(env: NodeJS.ProcessEnv = {}): {
  baseUrl: string;
  eventUrl: string;
} {
  const configured = env.CODING_LIGHT_DAEMON_PORT;
  const parsed = configured && /^\d{1,5}$/.test(configured) ? Number(configured) : Number.NaN;
  const port = Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535
    ? parsed
    : DEFAULT_PORT;
  const baseUrl = `http://${DEFAULT_HOST}:${port}`;
  return { baseUrl, eventUrl: `${baseUrl}/event` };
}

const CODEX_DAEMON_ENDPOINTS = codexDaemonEndpoints(process.env);
export const DAEMON_BASE_URL = CODEX_DAEMON_ENDPOINTS.baseUrl;
export const DAEMON_EVENT_URL = CODEX_DAEMON_ENDPOINTS.eventUrl;
interface RuntimeConfigPathOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export function codexRuntimeConfigPath({
  env = process.env,
  platform = process.platform,
  homeDir = env.HOME || os.homedir(),
}: RuntimeConfigPathOptions = {}): string | null {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const explicitPath = env[RUNTIME_CONFIG_FILE_ENV];
  if (explicitPath) {
    if (!pathApi.isAbsolute(explicitPath) || pathApi.normalize(explicitPath) !== explicitPath) return null;
    return explicitPath;
  }
  const explicitSupportDir = env[APP_SUPPORT_DIR_ENV];
  if (explicitSupportDir) {
    if (!pathApi.isAbsolute(explicitSupportDir) || pathApi.normalize(explicitSupportDir) !== explicitSupportDir) return null;
    return pathApi.join(explicitSupportDir, "runtime.json");
  }
  if (platform === "win32") {
    const localData = env.LOCALAPPDATA || env.APPDATA;
    return localData && path.win32.isAbsolute(localData)
      ? path.win32.join(localData, "CodingLightsSource", "runtime.json")
      : null;
  }
  return platform === "darwin"
    ? pathApi.join(homeDir, "Library", "Application Support", "CodingLightsSource", "runtime.json")
    : pathApi.join(homeDir, ".coding-lights-source", "runtime.json");
}

export function loadCodexWatcherRuntimeConfig(
  configFilePath: string | null = codexRuntimeConfigPath(),
): CodingLightsRuntimeConfig {
  return inspectCodexWatcherRuntimeConfig(configFilePath).config;
}

export interface CodexRuntimeConfigObservation {
  ok: boolean;
  config: CodingLightsRuntimeConfig;
}

export function inspectCodexWatcherRuntimeConfig(
  configFilePath: string | null = codexRuntimeConfigPath(),
): CodexRuntimeConfigObservation {
  const defaults = codingLightsRuntimeConfigDefaults();
  if (!configFilePath || !path.isAbsolute(configFilePath) || path.normalize(configFilePath) !== configFilePath) {
    return { ok: false, config: defaults };
  }

  let fd: number | null = null;
  let foundFile = false;
  try {
    const before = fs.lstatSync(configFilePath);
    foundFile = true;
    if (!privateRuntimeConfigStatsAreSafe(before)) return { ok: false, config: defaults };
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    fd = fs.openSync(configFilePath, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(fd);
    if (!privateRuntimeConfigStatsAreSafe(opened) || !sameNodeFileSnapshot(before, opened)) return { ok: false, config: defaults };
    const content = readPrivateRuntimeConfigText(fd);
    const after = fs.fstatSync(fd);
    if (!privateRuntimeConfigStatsAreSafe(after) || !sameNodeFileSnapshot(opened, after)) return { ok: false, config: defaults };
    const live = fs.lstatSync(configFilePath);
    if (!privateRuntimeConfigStatsAreSafe(live) || !sameNodeFileSnapshot(after, live)) return { ok: false, config: defaults };
    const parsed = parseCodingLightsRuntimeConfigText(content);
    return { ok: parsed.ok, config: parsed.ok ? parsed.config : defaults };
  } catch (error) {
    // A missing config is the intentional public default; invalid/unreadable is not.
    return { ok: !foundFile && (error as NodeJS.ErrnoException).code === "ENOENT", config: defaults };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing a read-only descriptor must not make the adapter fail open.
      }
    }
  }
}

function readPrivateRuntimeConfigText(fd: number): string {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (totalBytes <= RUNTIME_CONFIG_MAX_FILE_BYTES) {
    const remaining = RUNTIME_CONFIG_MAX_FILE_BYTES + 1 - totalBytes;
    const chunk = Buffer.allocUnsafe(Math.min(16 * 1024, remaining));
    const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    totalBytes += bytesRead;
  }
  if (totalBytes > RUNTIME_CONFIG_MAX_FILE_BYTES) {
    throw new Error("runtime config is too large");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, totalBytes));
}

function privateRuntimeConfigStatsAreSafe(stats: fs.Stats): boolean {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size < 0 || stats.size > RUNTIME_CONFIG_MAX_FILE_BYTES) {
    return false;
  }
  if (typeof process.getuid === "function") {
    return stats.uid === process.getuid() && stats.nlink === 1 && (stats.mode & 0o077) === 0;
  }
  return true;
}

export function sameNodeFileSnapshot(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

export interface CodexUnreadBinding {
  identityKey: string;
  hostKey: string;
}

export function exec(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      timeout: 5000,
      maxBuffer: CODEX_PLATFORM_COMMAND_MAX_OUTPUT_BYTES,
      env: {
        ...process.env,
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
      },
    }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

export function requiredPlatformCommand(name: string): string {
  const value = process.env[name];
  if (!value || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value) {
    throw new Error(`Coding Lights platform command is unavailable: ${name}`);
  }
  return value;
}

export function normalizedProjectPath(projectPath: string): string {
  return resolveProjectIdentity(projectPath)?.projectPath || "";
}

export function readCodexUnreadBinding(
  authPath = process.env.CODEX_AUTH_FILE || path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json"),
  nowMs = Date.now(),
): CodexUnreadBinding | null {
  const auth = readCodexAuth(authPath);
  if (auth?.authMode !== "chatgpt" || !auth.accountId) return null;
  try {
    const parts = auth.accessToken.split(".");
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/u.test(parts[1]) || parts[1].length > 16_384) return null;
    const payloadBytes = Buffer.from(parts[1], "base64url");
    if (payloadBytes.length > 8192 || !isUtf8(payloadBytes)) return null;
    const payload = JSON.parse(payloadBytes.toString("utf8")) as Record<string, unknown>;
    const claims = payload["https://api.openai.com/auth"];
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
    const values = claims as Record<string, unknown>;
    const accountId = values.chatgpt_account_id ?? values.account_id;
    const userId = values.user_id ?? values.chatgpt_user_id;
    const safeId = (value: unknown): value is string => typeof value === "string"
      && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
    if (!safeId(accountId) || !safeId(userId) || accountId !== auth.accountId) return null;
    if (typeof payload.exp !== "number" || !Number.isSafeInteger(payload.exp)
      || payload.exp * 1000 <= nowMs) return null;
    return {
      identityKey: createHash("sha256")
        .update(JSON.stringify(["chatgpt", accountId, userId])).digest("hex"),
      hostKey: `local:${createHash("sha256")
        .update(JSON.stringify(["local", "local", null])).digest("hex")}`,
    };
  } catch {
    return null;
  }
}

export function sameCodexUnreadBinding(
  left: CodexUnreadBinding | null,
  right: CodexUnreadBinding | null,
): boolean {
  return left?.identityKey === right?.identityKey && left?.hostKey === right?.hostKey;
}

export function readCodexAuth(
  authPath = process.env.CODEX_AUTH_FILE || path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json"),
): { accessToken: string; accountId?: string; authMode?: string; generation: string } | null {
  let descriptor: number | null = null;
  try {
    const before = fs.lstatSync(authPath);
    if (!codexAuthStatsAreSafe(before)) return null;
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    descriptor = fs.openSync(authPath, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(descriptor);
    if (!codexAuthStatsAreSafe(opened) || !sameNodeFileSnapshot(before, opened)) return null;
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== buffer.length) return null;
    const after = fs.fstatSync(descriptor);
    const live = fs.lstatSync(authPath);
    if (
      !codexAuthStatsAreSafe(after)
      || !codexAuthStatsAreSafe(live)
      || !sameNodeFileSnapshot(opened, after)
      || !sameNodeFileSnapshot(after, live)
    ) {
      return null;
    }
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)) as {
      auth_mode?: unknown;
      tokens?: {
        access_token?: unknown;
        account_id?: unknown;
      };
    };
    const accessToken = typeof raw.tokens?.access_token === "string" ? raw.tokens.access_token.trim() : "";
    const accountId = typeof raw.tokens?.account_id === "string" ? raw.tokens.account_id.trim() : "";
    if (!accessToken) return null;
    return {
      accessToken,
      generation: createHash("sha256").update([after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs].join("/")).digest("hex").slice(0, 32),
      ...(accountId ? { accountId } : {}),
      ...(typeof raw.auth_mode === "string" ? { authMode: raw.auth_mode } : {}),
    };
  } catch {
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // A failed close cannot make an untrusted auth snapshot authoritative.
      }
    }
  }
}

function codexAuthStatsAreSafe(stats: fs.Stats): boolean {
  if (
    !stats.isFile()
    || stats.isSymbolicLink()
    || stats.nlink !== 1
    || stats.size < 0
    || stats.size > CODEX_AUTH_MAX_FILE_BYTES
  ) {
    return false;
  }
  return typeof process.getuid !== "function"
    || (stats.uid === process.getuid() && (stats.mode & 0o077) === 0);
}
