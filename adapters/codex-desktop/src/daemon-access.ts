import {
  requestLoopbackJson,
  createDaemonAccessTokenCache, daemonAccessTokenPath, resolveDaemonAccessToken,
  type DaemonAccessOptions, type DaemonAccessTokenCache,
} from "@coding-lights/platform/daemon-loopback";

export {
  createDaemonAccessTokenCache, daemonAccessTokenPath, resolveDaemonAccessToken,
  type DaemonAccessOptions, type DaemonAccessTokenCache,
};

export interface DaemonJsonRequestOptions extends DaemonAccessOptions {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  tokenCache?: DaemonAccessTokenCache;
}

export interface DaemonJsonResponse<T> {
  ok: boolean;
  status: number;
  data: T;
}

const DAEMON_RESPONSE_MAX_BYTES = 1024 * 1024;
const DAEMON_URL_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})(\/event|\/projects|\/quota)$/;

const DEFAULT_DAEMON_ACCESS_TOKEN_CACHE = createDaemonAccessTokenCache();

export function daemonAuthorizationHeaders(options: DaemonAccessOptions = {}): Record<string, string> {
  return { Authorization: `Bearer ${resolveDaemonAccessToken(options)}` };
}

export function normalizeDaemonRequestUrl(value: string): URL {
  const match = DAEMON_URL_PATTERN.exec(value);
  const port = Number(match?.[2]);
  if (!match || !Number.isInteger(port) || port > 65_535) {
    throw new Error("Coding Lights daemon URL must be an exact loopback /event or /projects URL");
  }
  return new URL(value);
}

export async function requestDaemonJson<T = unknown>(
  value: string,
  options: DaemonJsonRequestOptions = {},
): Promise<DaemonJsonResponse<T>> {
  const target = normalizeDaemonRequestUrl(value);
  const {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 5_000,
    tokenCache = DEFAULT_DAEMON_ACCESS_TOKEN_CACHE,
    ...accessOptions
  } = options;
  const deadlineAtMs = Date.now() + timeoutMs;
  let attempt = 0;
  while (attempt < 2) {
    const requestHeaders = {
      ...headers,
      Authorization: `Bearer ${tokenCache.get(accessOptions)}`,
    };
    const remainingMs = Math.max(1, deadlineAtMs - Date.now());
    const response = await requestLoopbackJson(target, {
      method, headers: requestHeaders, body, timeoutMs: remainingMs,
    }, {
      port: value => value ? Number(value) : undefined,
      decode: bytes => bytes.toString("utf8"),
      limit: DAEMON_RESPONSE_MAX_BYTES,
    });
    const data = await response.json().catch((cause: unknown) => {
      throw new Error("Coding Lights daemon returned invalid JSON", { cause });
    }) as T;
    if (response.status !== 401 || attempt === 1) {
      return { ok: response.ok, status: response.status, data };
    }
    tokenCache.invalidate();
    attempt += 1;
  }
  throw new Error("Coding Lights daemon authentication retry exhausted");
}
