import { createHash } from "node:crypto";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { requestDaemonJson } from "./daemon-access.js";
import type { CodingLightsRuntimeConfig, QuotaObservation, QuotaSample, RemainingWindow } from "@coding-lights/shared";
import { DAEMON_BASE_URL, readCodexAuth, loadCodexWatcherRuntimeConfig, exec, requiredPlatformCommand } from "./watcher-runtime.js";
const CODEX_SETTINGS_QUOTA_TIMEOUT_MS = Number(process.env.CODEX_SETTINGS_QUOTA_TIMEOUT_MS || 6000);
export const CODEX_SETTINGS_QUOTA_MAX_HEADER_BYTES = 16 * 1024;
export const CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES = 256 * 1024;
const CODEX_QUOTA_SUCCESS_TTL_MS = 120_000;
const CODEX_QUOTA_IDLE_TTL_MS = 15 * 60_000;
const CODEX_QUOTA_FAILURE_BASE_MS = 120_000;
const CODEX_QUOTA_FAILURE_MAX_MS = 30 * 60 * 1000;
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
interface CodexProxyConfig {
  host: string;
  port: number;
}

export interface CodexProxyTransports {
  connect(port: number, host: string): net.Socket;
  tlsConnect(options: tls.ConnectionOptions, callback: () => void): tls.TLSSocket;
}

interface CodexProxyCache {
  checkedAtMs: number;
  proxy: CodexProxyConfig | null;
}

let codexProxyCache: CodexProxyCache | null = null;
export interface CodexQuotaLoadResult<T> {
  ok: boolean;
  value: T | null;
}

export class CodexQuotaRefreshGate<T> {
  private value: T | null = null;
  private lastAttemptAtMs = -Infinity;
  private retryAtMs = 0;
  private consecutiveFailures = 0;
  private loading: Promise<T | null> | null = null;
  private generation = 0;
  private identityKey: string | null = null;

  async readForIdentity(
    identityKey: string | null,
    nowMs: number,
    load: () => Promise<CodexQuotaLoadResult<T>>,
    intervalMs = CODEX_QUOTA_SUCCESS_TTL_MS,
  ): Promise<T | null> {
    if (identityKey !== this.identityKey) {
      this.reset();
      this.identityKey = identityKey;
    }
    return identityKey === null ? null : this.read(nowMs, load, intervalMs);
  }

  async read(nowMs: number, load: () => Promise<CodexQuotaLoadResult<T>>, intervalMs = CODEX_QUOTA_SUCCESS_TTL_MS): Promise<T | null> {
    if (this.loading) return this.loading;
    if (nowMs < this.retryAtMs || nowMs - this.lastAttemptAtMs < intervalMs) return this.value;
    this.lastAttemptAtMs = nowMs;

    const generation = this.generation;
    this.loading = load()
      .then((result) => {
        if (generation !== this.generation) return null;
        if (result.ok) {
          this.value = result.value;
          this.consecutiveFailures = 0;
          this.retryAtMs = 0;
        } else {
          this.rememberFailure(nowMs);
        }
        return this.value;
      })
      .catch(() => (
        generation === this.generation
          ? this.rememberFailure(nowMs)
          : null
      ))
      .finally(() => {
        if (generation === this.generation) this.loading = null;
      });
    return this.loading;
  }

  reset(): void {
    this.generation += 1;
    this.value = null;
    this.lastAttemptAtMs = -Infinity;
    this.retryAtMs = 0;
    this.consecutiveFailures = 0;
    this.loading = null;
    this.identityKey = null;
  }

  private rememberFailure(nowMs: number): null {
    this.value = null;
    this.consecutiveFailures += 1;
    const retryMs = Math.min(
      CODEX_QUOTA_FAILURE_MAX_MS,
      CODEX_QUOTA_FAILURE_BASE_MS * (2 ** Math.max(0, this.consecutiveFailures - 1)),
    );
    this.retryAtMs = nowMs + retryMs;
    return null;
  }
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function arrayValue(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

export interface CodexRemoteQuotaReadResult {
  attempted: boolean;
  ok: boolean;
  status: QuotaSample | null;
}

export interface CodexQuotaReaders {
  remote: () => Promise<CodexRemoteQuotaReadResult>;
}

async function postQuota(observation: QuotaObservation): Promise<void> {
  const response = await requestDaemonJson<{ ok: boolean }>(`${DAEMON_BASE_URL}/quota`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(observation),
  });
  if (!response.ok || !response.data.ok) throw new Error("Platform quota delivery failed");
}

interface QuotaPublisherOptions {
  deliver?: typeof postQuota;
  readAuth?: typeof readCodexAuth;
  remote?: typeof readCodexWhamUsageQuotaStatus;
  readConfig?: typeof loadCodexWatcherRuntimeConfig;
  now?: () => number;
}

export function createCodexQuotaPublisher(options: QuotaPublisherOptions = {}) {
  const gate = new CodexQuotaRefreshGate<QuotaSample>();
  const deliver = options.deliver ?? postQuota;
  const readAuth = options.readAuth ?? readCodexAuth;
  const liveConfig = options.readConfig ?? loadCodexWatcherRuntimeConfig;
  const platform = "codex-desktop";
  let identity: string | null | undefined;

  return async (config: CodingLightsRuntimeConfig, inUse: boolean): Promise<void> => {
    if (!config.codexQuotaNetworkAccessEnabled) {
      if (identity !== undefined) await deliver({ platform, clear: true });
      identity = undefined;
      gate.reset();
      return;
    }
    const auth = readAuth();
    const key = quotaAuthKey(auth);
    if (key !== identity) {
      if (!auth || identity != null) await deliver({ platform, clear: true });
      identity = key;
      gate.reset();
    }
    await deliver({ platform, in_use: inUse, ...(auth ? {source_generation: auth.generation} : {}) });
    if (!auth || !key) return;
    const sample = await gate.readForIdentity(key, (options.now ?? Date.now)(),
      () => readCodexQuotaStatusWithConfig(config, { remote: () => (options.remote ?? readCodexWhamUsageQuotaStatus)(auth) }),
      inUse ? CODEX_QUOTA_SUCCESS_TTL_MS : CODEX_QUOTA_IDLE_TTL_MS);
    if (!liveConfig().codexQuotaNetworkAccessEnabled || quotaAuthKey(readAuth()) !== key) {
      await deliver({ platform, clear: true });
      identity = undefined;
      gate.reset();
      return;
    }
    if (sample) await deliver({ platform, sample, source_generation: auth.generation });
  };
}

export const pollCodexQuota = createCodexQuotaPublisher();

export async function readCodexQuotaStatusWithConfig(
  config: CodingLightsRuntimeConfig,
  readers: CodexQuotaReaders,
): Promise<CodexQuotaLoadResult<QuotaSample>> {
  let remoteResult: CodexRemoteQuotaReadResult = {
    attempted: false,
    ok: true,
    status: null,
  };
  if (!config.codexQuotaNetworkAccessEnabled) return { ok: true, value: null };
  remoteResult = await readers.remote();
  if (remoteResult.attempted && remoteResult.ok) {
    return { ok: true, value: remoteResult.status };
  }
  return { ok: !remoteResult.attempted, value: null };
}

async function readCodexWhamUsageQuotaStatus(
  auth: NonNullable<ReturnType<typeof readCodexAuth>>,
): Promise<CodexRemoteQuotaReadResult> {
  try {
    const usage = await fetchCodexJson(CODEX_USAGE_URL, {
      Authorization: `Bearer ${auth.accessToken}`,
      ...(auth.accountId ? { "ChatGPT-Account-ID": auth.accountId } : {}),
    });
    return { attempted: true, ok: true, status: quotaStatusFromCodexWhamUsage(usage) };
  } catch {
    return { attempted: true, ok: false, status: null };
  }
}

function quotaAuthKey(auth: ReturnType<typeof readCodexAuth>): string | null {
  if (!auth) return null;
  return createHash("sha256")
    .update(auth.accessToken, "utf8")
    .update("\0", "utf8")
    .update(auth.accountId ?? "", "utf8")
    .update("\0" + auth.generation, "utf8")
    .digest("hex");
}

function remainingWindow(key: string, input: unknown): RemainingWindow | undefined {
  const value = objectValue(input);
  if (!value) return;
  const used = value.used_percent ?? value.usedPercent;
  const remaining = value.remaining_percent ?? value.remainingPercent ?? (typeof used === "number" ? 100 - used : undefined);
  if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return;
  const delay = value.reset_after_seconds ?? value.resetAfterSeconds;
  const reset = value.reset_at ?? value.resetAt ?? value.resetsAt ?? (typeof delay === "number" && delay >= 0
    ? Math.floor(Date.now() / 1000 + delay) : undefined);
  return { key, remaining_percent: remaining, ...(typeof reset === "number" && Number.isSafeInteger(reset)
    && reset > 0 && reset <= 253402300799 ? {reset_at: reset} : {}) };
}

export function quotaStatusFromCodexWhamUsage(usage: unknown): QuotaSample | null {
  const root = objectValue(usage);
  if (!root) return null;
  const rate = objectValue(root.rate_limit);
  const spend = objectValue(root.spend_control);
  const byKey = new Map<string, RemainingWindow>();
  for (const [fallback, input] of [["five_hour", rate?.primary_window], ["seven_day", rate?.secondary_window]] as const) {
    const value = objectValue(input);
    const seconds = value?.limit_window_seconds ?? value?.limitWindowSeconds;
    const key = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      ? (seconds <= 2 * 86_400 ? "five_hour" : "seven_day") : fallback;
    const window = remainingWindow(key, value);
    if (!window) continue;
    const prior = byKey.get(key);
    if (!prior || window.remaining_percent < prior.remaining_percent ||
        (window.remaining_percent === prior.remaining_percent && (window.reset_at ?? 0) > (prior.reset_at ?? 0))) {
      byKey.set(key, window);
    }
  }
  const windows = [...byKey.values()];
  const spendWindow = remainingWindow("spend", spend?.individual_limit);
  if (spendWindow) windows.push(spendWindow);
  const blocked = codexWhamUsageIsBlocked(root) || spend?.reached === true;
  const additional = arrayValue(root.additional_rate_limits)?.some(entry => {
    const item = objectValue(entry);
    const limit = objectValue(item?.rate_limit);
    if (!item) return false;
    return codexRateLimitObjectIsBlocked(item) || (!!limit && codexRateLimitObjectIsBlocked(limit))
      || [limit?.primary_window, limit?.secondary_window].some(w => (remainingWindow("", w)?.remaining_percent ?? 100) <= 10);
  });
  if (!windows.length && !blocked && !additional) return null;
  return { windows, ...(blocked ? {blocked: true} : {}), ...(additional ? {additional_limited: true} : {}) };
}

function codexWhamUsageIsBlocked(value: Record<string, unknown>): boolean {
  return codexRateLimitObjectIsBlocked(value) ||
    knownCodexRateLimitReachedType(value.rate_limit_reached_type) ||
    objectValue(value.rate_limit)?.limit_reached === true ||
    objectValue(value.rate_limit)?.allowed === false;
}

function codexRateLimitObjectIsBlocked(value: Record<string, unknown>): boolean {
  return value.limit_reached === true ||
    value.allowed === false ||
    knownCodexRateLimitReachedType(value.rate_limit_reached_type);
}

function knownCodexRateLimitReachedType(value: unknown): boolean {
  const type = objectValue(value)?.type;
  return type === "rate_limit_reached"
    || type === "workspace_owner_credits_depleted"
    || type === "workspace_member_credits_depleted"
    || type === "workspace_owner_usage_limit_reached"
    || type === "workspace_member_usage_limit_reached";
}

async function fetchCodexJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const proxy = await codexHttpsProxy();
  const body = proxy
    ? await httpsGetViaHttpProxy(url, headers, proxy)
    : await httpsGetDirect(url, headers);
  return JSON.parse(body) as unknown;
}

async function codexHttpsProxy(): Promise<CodexProxyConfig | null> {
  const now = Date.now();
  if (codexProxyCache && now - codexProxyCache.checkedAtMs < 5 * 60 * 1000) {
    return codexProxyCache.proxy;
  }

  const envProxy = proxyFromEnv();
  if (envProxy) {
    codexProxyCache = { checkedAtMs: now, proxy: envProxy };
    return envProxy;
  }

  if (process.platform !== "darwin") {
    codexProxyCache = { checkedAtMs: now, proxy: null };
    return null;
  }

  try {
    const output = await exec(
      requiredPlatformCommand("CODING_LIGHT_SCUTIL_BIN"),
      ["--proxy"],
    );
    const proxy = proxyFromMacScutil(output);
    codexProxyCache = { checkedAtMs: now, proxy };
    return proxy;
  } catch {
    codexProxyCache = { checkedAtMs: now, proxy: null };
    return null;
  }
}

function proxyFromEnv(): CodexProxyConfig | null {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
  return proxyFromUrl(raw);
}

function proxyFromUrl(raw: string): CodexProxyConfig | null {
  const value = raw.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:") return null;
    const port = Number(url.port || "80");
    if (!url.hostname || !Number.isInteger(port) || port <= 0) return null;
    return { host: url.hostname, port };
  } catch {
    return null;
  }
}

function proxyFromMacScutil(output: string): CodexProxyConfig | null {
  const httpsEnabled = /\bHTTPSEnable\s*:\s*1\b/.test(output);
  const httpEnabled = /\bHTTPEnable\s*:\s*1\b/.test(output);
  const host = httpsEnabled
    ? firstRegexGroup(output, /\bHTTPSProxy\s*:\s*([^\n]+)/)
    : httpEnabled
      ? firstRegexGroup(output, /\bHTTPProxy\s*:\s*([^\n]+)/)
      : null;
  const portValue = httpsEnabled
    ? firstRegexGroup(output, /\bHTTPSPort\s*:\s*([0-9]+)/)
    : httpEnabled
      ? firstRegexGroup(output, /\bHTTPPort\s*:\s*([0-9]+)/)
      : null;
  const port = Number(portValue);
  if (!host || !Number.isInteger(port) || port <= 0) return null;
  return { host: host.trim(), port };
}

function firstRegexGroup(text: string, pattern: RegExp): string | null {
  const match = text.match(pattern);
  return match?.[1]?.trim() || null;
}

export function httpsGetDirect(
  url: string,
  headers: Record<string, string>,
  requestFactory: typeof https.request = https.request,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let request: ReturnType<typeof https.request>;
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    request = requestFactory(url, {
      method: "GET",
      timeout: CODEX_SETTINGS_QUOTA_TIMEOUT_MS,
      headers: {
        Accept: "application/json",
        "Accept-Encoding": "identity",
        ...headers,
      },
    }, (response) => {
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        const error = new Error(`Codex usage request failed: ${response.statusCode ?? "unknown"}`);
        settled = true;
        response.destroy();
        request.destroy();
        reject(error);
        return;
      }
      const contentLength = boundedContentLength(response.headers["content-length"]);
      if (contentLength !== null && contentLength > CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES) {
        const error = quotaResponseTooLargeError("body");
        settled = true;
        response.destroy();
        request.destroy();
        reject(error);
        return;
      }
      const body = new BoundedQuotaBody("body");
      response.on("data", (chunk) => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        try {
          body.push(buffer);
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          settled = true;
          response.destroy();
          request.destroy();
          reject(failure);
          return;
        }
      });
      response.on("end", () => {
        if (settled) return;
        settled = true;
        resolve(body.finish().toString("utf8"));
      });
      response.once("error", (error) => rejectOnce(error));
    });
    request.on("timeout", () => {
      const error = new Error("Codex usage request timed out");
      request.destroy();
      rejectOnce(error);
    });
    request.on("error", (error) => rejectOnce(error));
    request.end();
  });
}

export function httpsGetViaHttpProxy(
  url: string,
  headers: Record<string, string>,
  proxy: CodexProxyConfig,
  transports: CodexProxyTransports = {
    connect: (port, host) => net.connect(port, host),
    tlsConnect: (options, callback) => tls.connect(options, callback),
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const socket = transports.connect(proxy.port, proxy.host);
    let settled = false;
    const timeout = setTimeout(() => {
      socket.destroy();
      rejectOnce(new Error("Codex usage proxy request timed out"));
    }, CODEX_SETTINGS_QUOTA_TIMEOUT_MS);

    const cleanup = () => clearTimeout(timeout);
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    socket.once("error", (error) => {
      rejectOnce(error);
    });
    socket.once("connect", () => {
      socket.write([
        `CONNECT ${target.hostname}:443 HTTP/1.1`,
        `Host: ${target.hostname}:443`,
        "Connection: close",
        "",
        "",
      ].join("\r\n"));
    });

    let connectBuffer = Buffer.alloc(0);
    socket.on("data", function onConnectData(chunk: Buffer) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.length > CODEX_SETTINGS_QUOTA_MAX_HEADER_BYTES - connectBuffer.length) {
        socket.off("data", onConnectData);
        socket.destroy();
        rejectOnce(quotaResponseTooLargeError("proxy CONNECT header"));
        return;
      }
      connectBuffer = Buffer.concat([connectBuffer, buffer], connectBuffer.length + buffer.length);
      const headerEnd = connectBuffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;

      socket.off("data", onConnectData);
      const header = connectBuffer.subarray(0, headerEnd).toString("utf8");
      if (!/^HTTP\/1\.[01]\s+200\b/.test(header)) {
        socket.destroy();
        rejectOnce(new Error("Codex usage proxy CONNECT failed"));
        return;
      }

      const tlsSocket = transports.tlsConnect({ socket, servername: target.hostname }, () => {
        tlsSocket.write([
          `GET ${target.pathname}${target.search} HTTP/1.1`,
          `Host: ${target.hostname}`,
          "Accept: application/json",
          "Accept-Encoding: identity",
          "Connection: close",
          ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
          "",
          "",
        ].join("\r\n"));
      });

      const response = new BoundedRawHttpResponse();
      tlsSocket.on("data", (responseChunk) => {
        if (settled) return;
        try {
          response.push(Buffer.isBuffer(responseChunk) ? responseChunk : Buffer.from(responseChunk));
        } catch (error) {
          tlsSocket.destroy();
          socket.destroy();
          rejectOnce(error instanceof Error ? error : new Error(String(error)));
        }
      });
      tlsSocket.once("end", () => {
        if (settled) return;
        try {
          const body = response.finish();
          settled = true;
          cleanup();
          resolve(body);
        } catch (error) {
          rejectOnce(error instanceof Error ? error : new Error(String(error)));
        }
      });
      tlsSocket.once("error", (error) => {
        rejectOnce(error);
      });
    });
  });
}

class BoundedRawHttpResponse {
  private headerBuffer = Buffer.alloc(0);
  private header: string | null = null;
  private readonly body = new BoundedQuotaBody("proxy TLS body");

  push(chunk: Buffer): void {
    if (this.header === null) {
      const remainingHeaderBytes = CODEX_SETTINGS_QUOTA_MAX_HEADER_BYTES - this.headerBuffer.length;
      const headerCandidate = chunk.subarray(0, Math.max(0, remainingHeaderBytes));
      const combined = Buffer.concat(
        [this.headerBuffer, headerCandidate],
        this.headerBuffer.length + headerCandidate.length,
      );
      const headerEnd = combined.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        if (chunk.length >= remainingHeaderBytes) {
          throw quotaResponseTooLargeError("proxy TLS header");
        }
        this.headerBuffer = combined;
        return;
      }

      this.header = combined.subarray(0, headerEnd).toString("utf8");
      validateRawHttpResponseHeader(this.header);
      const bodyOffsetInChunk = Math.max(0, headerEnd + 4 - this.headerBuffer.length);
      this.headerBuffer = Buffer.alloc(0);
      this.pushBody(chunk.subarray(bodyOffsetInChunk));
      return;
    }
    this.pushBody(chunk);
  }

  finish(): string {
    if (this.header === null) throw new Error("Codex usage response missing headers");
    const body = this.body.finish();
    if (/transfer-encoding:\s*chunked/i.test(this.header)) {
      return decodeChunkedBody(body).toString("utf8");
    }
    return body.toString("utf8");
  }

  private pushBody(chunk: Buffer): void {
    this.body.push(chunk);
  }
}

class BoundedQuotaBody {
  private readonly buffer = Buffer.allocUnsafe(CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES);
  private length = 0;

  constructor(private readonly label: string) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length > CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES - this.length) {
      throw quotaResponseTooLargeError(this.label);
    }
    chunk.copy(this.buffer, this.length);
    this.length += chunk.length;
  }

  finish(): Buffer {
    return this.buffer.subarray(0, this.length);
  }
}

function validateRawHttpResponseHeader(header: string): void {
  const status = Number(header.match(/^HTTP\/1\.[01]\s+([0-9]+)/)?.[1]);
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    throw new Error(`Codex usage request failed: ${Number.isInteger(status) ? status : "unknown"}`);
  }
  const contentLengthMatch = header.match(/(?:^|\r\n)content-length:\s*([0-9]+)\s*(?:\r\n|$)/i);
  const contentLength = boundedContentLength(contentLengthMatch?.[1]);
  if (contentLength !== null && contentLength > CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES) {
    throw quotaResponseTooLargeError("proxy TLS body");
  }
}

function boundedContentLength(value: string | string[] | undefined): number | null {
  if (Array.isArray(value)) return null;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value.trim())) return null;
  const length = Number(value.trim());
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

function quotaResponseTooLargeError(part: string): Error {
  return new Error(`Codex usage ${part} exceeded the bounded response limit`);
}

export function decodeChunkedBody(body: Buffer): Buffer {
  const decoded = Buffer.allocUnsafe(CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES);
  let decodedBytes = 0;
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = body.indexOf("\r\n", offset);
    if (lineEnd < 0) throw new Error("Codex usage chunked response is incomplete");
    const sizeText = body.subarray(offset, lineEnd).toString("utf8").split(";", 1)[0].trim();
    if (!/^[0-9a-f]+$/i.test(sizeText)) throw new Error("Codex usage chunked response has an invalid size");
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("Codex usage chunked response has an invalid size");
    }
    offset = lineEnd + 2;
    if (size === 0) return decoded.subarray(0, decodedBytes);
    if (
      size > CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES - decodedBytes
      || offset + size + 2 > body.length
      || body[offset + size] !== 0x0d
      || body[offset + size + 1] !== 0x0a
    ) {
      if (size > CODEX_SETTINGS_QUOTA_MAX_BODY_BYTES - decodedBytes) {
        throw quotaResponseTooLargeError("chunked body");
      }
      throw new Error("Codex usage chunked response is incomplete");
    }
    body.copy(decoded, decodedBytes, offset, offset + size);
    decodedBytes += size;
    offset += size + 2;
  }
  throw new Error("Codex usage chunked response is incomplete");
}
