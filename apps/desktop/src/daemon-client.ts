import { invoke, isTauri } from "@tauri-apps/api/core";
import { decodeDaemonWebSocketMessage, parseProjectsPageQuery, DEFAULT_HOST, DEFAULT_PORT } from "@coding-lights/shared";
export { decodeDaemonWebSocketMessage } from "@coding-lights/shared";
import type { DesktopProjectsResponse, SnapshotVersion, WsMessage } from "@coding-lights/shared";

declare const __CODING_LIGHT_DAEMON_PORT__: string | undefined;

const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const DAEMON_BASE_URL_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/;
const DAEMON_WEBSOCKET_URL_PATTERN = /^ws:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})\/stream$/;
const ALLOWED_DAEMON_REQUEST_PATHS = new Set(["/event", "/projects", "/resolve-jump-target", "/agent-group-action"]);

type FetchImplementation = (input: string, init?: RequestInit) => Promise<Response>;

interface AccessCredential {
  token: string;
  generation: number;
}

export interface DaemonEndpoints {
  baseUrl: string;
  webSocketUrl: string;
}

export interface DaemonClientDependencies extends DaemonEndpoints {
  isDesktopRuntime: () => boolean;
  readAccessToken: () => Promise<string>;
  fetch: FetchImplementation;
  createWebSocket: (url: string, protocols: string[]) => WebSocket;
}

export interface DaemonClient {
  resetAccessToken: () => void;
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  openWebSocket: () => Promise<WebSocket>;
}

export interface CoalescedRequestCoordinator<T> {
  run(request: (signal: AbortSignal) => Promise<T>): Promise<T>;
  abort(): void;
}

export interface WebSocketReconnectBackoff {
  nextDelayMs(): number;
  markStable(): void;
  reset(): void;
  failureCount(): number;
}

export const INVALID_DAEMON_FRAME_NOTICE = "状态连接数据异常，正在重新连接";

export function bindDaemonWebSocket(socket: WebSocket, callbacks: {
  isCurrent(): boolean;
  onOpen(): void;
  onMessage(message: WsMessage): void;
  onInvalid(notice: string): void;
  onClose(): void;
}): void {
  let closing = false;
  let closed = false;
  const current = () => !closed && callbacks.isCurrent();
  const closedCurrent = () => {
    if (!current()) return;
    closed = true;
    callbacks.onClose();
  };
  const closeCurrent = () => {
    if (!current() || closing) return;
    closing = true;
    try { socket.close(); } catch { closedCurrent(); }
  };
  socket.onopen = () => { if (current() && !closing) callbacks.onOpen(); };
  socket.onmessage = (event) => {
    if (!current() || closing) return;
    const message = decodeDaemonWebSocketMessage(event.data);
    if (!message) {
      callbacks.onInvalid(INVALID_DAEMON_FRAME_NOTICE);
      closeCurrent();
      return;
    }
    callbacks.onMessage(message);
  };
  socket.onclose = closedCurrent;
  socket.onerror = closeCurrent;
}

/** The existing close/catch recovery chain, shared with executable transport fixtures. */
export function recoverDaemonTransport(options: {
  markDisconnected(): void;
  authority: { webSocketClosed(): void };
  requests: { abort(): void };
  resetAccessToken(): void;
  refresh(): Promise<unknown>;
  reconnect(): unknown;
  reconnectTimer: { current: ReturnType<typeof setTimeout> | null };
  backoff: WebSocketReconnectBackoff;
}): void {
  options.markDisconnected();
  options.authority.webSocketClosed();
  options.requests.abort();
  options.resetAccessToken();
  void options.refresh();
  if (options.reconnectTimer.current !== null) clearTimeout(options.reconnectTimer.current);
  options.reconnectTimer.current = setTimeout(() => {
    options.reconnectTimer.current = null;
    options.reconnect();
  }, options.backoff.nextDelayMs());
}

function daemonPort(portOverride?: string): number {
  if (!portOverride || !/^\d+$/.test(portOverride)) return DEFAULT_PORT;
  const port = Number(portOverride);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : DEFAULT_PORT;
}

export function daemonEndpoints(portOverride?: string): DaemonEndpoints {
  const port = daemonPort(portOverride);
  return {
    baseUrl: `http://${DEFAULT_HOST}:${port}`,
    webSocketUrl: `ws://${DEFAULT_HOST}:${port}/stream`,
  };
}

export function daemonRequestUrl(baseUrl: string, requestPath: string): string {
  const match = DAEMON_BASE_URL_PATTERN.exec(baseUrl);
  const port = Number(match?.[2]);
  const pagedProjects = requestPath.startsWith("/projects?")
    && parseProjectsPageQuery(requestPath.slice("/projects?".length)) !== null;
  if (!match || !Number.isInteger(port) || port > 65_535 || !(ALLOWED_DAEMON_REQUEST_PATHS.has(requestPath) || pagedProjects)) {
    throw new Error("Daemon request must target an allowed loopback endpoint");
  }
  return `${baseUrl}${requestPath}`;
}

export function daemonWebSocketUrl(value: string): string {
  const match = DAEMON_WEBSOCKET_URL_PATTERN.exec(value);
  const port = Number(match?.[2]);
  if (!match || !Number.isInteger(port) || port > 65_535) {
    throw new Error("Daemon WebSocket must target the loopback stream endpoint");
  }
  return value;
}

export function websocketReconnectDelayMs(
  failureCount: number,
  baseDelayMs = 3_000,
  maxDelayMs = 60_000,
): number {
  const safeBase = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 3_000;
  const safeMax = Number.isFinite(maxDelayMs) && maxDelayMs >= safeBase ? maxDelayMs : 60_000;
  const safeCount = Math.max(1, Math.trunc(Number(failureCount) || 1));
  const exponent = Math.min(safeCount - 1, 20);
  return Math.min(safeMax, safeBase * (2 ** exponent));
}

export function createWebSocketReconnectBackoff(): WebSocketReconnectBackoff {
  let failures = 0;
  return {
    nextDelayMs() {
      failures += 1;
      return websocketReconnectDelayMs(failures);
    },
    markStable() {
      failures = 0;
    },
    reset() {
      failures = 0;
    },
    failureCount() {
      return failures;
    },
  };
}

export function createCoalescedRequestCoordinator<T>(
  timeoutMs = 10_000,
): CoalescedRequestCoordinator<T> {
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : 10_000;
  let controller: AbortController | undefined;
  let inFlight: Promise<T> | undefined;

  return {
    run(request) {
      if (inFlight) return inFlight;

      const currentController = new AbortController();
      controller = currentController;
      const timeout = setTimeout(() => currentController.abort(), safeTimeoutMs);
      let requestPromise: Promise<T>;
      try {
        requestPromise = Promise.resolve(request(currentController.signal));
      } catch (error) {
        requestPromise = Promise.reject(error);
      }
      const pending = requestPromise
        .finally(() => {
          clearTimeout(timeout);
          if (controller === currentController) controller = undefined;
          if (inFlight === pending) inFlight = undefined;
        });
      inFlight = pending;
      return pending;
    },
    abort() {
      const currentController = controller;
      controller = undefined;
      inFlight = undefined;
      currentController?.abort();
    },
  };
}

/** A live socket owns one recovery read. Later notices advance its minimum revision. */
export function createSnapshotRecovery(
  read: (signal: AbortSignal) => Promise<{ connected: false } | { connected: true; snapshot: DesktopProjectsResponse }>,
  commit: (snapshot: DesktopProjectsResponse) => void,
  onFailure: () => void,
) {
  const requests = createCoalescedRequestCoordinator<Awaited<ReturnType<typeof read>>>();
  let target: SnapshotVersion | undefined;
  let applied: SnapshotVersion | undefined;
  let generation = 0;
  let running = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function reset() {
    generation++;
    applied = undefined;
    target = undefined;
    running = false;
    clearTimeout(retry);
    retry = undefined;
    requests.abort();
  }

  async function sync(): Promise<boolean> {
    if (running || !target) return false;
    const current = generation;
    const requested = target;
    running = true;
    try {
      const result = await requests.run(read);
      if (generation !== current || !target) return false;
      if (result.connected && result.snapshot.daemon_epoch === target.daemon_epoch
        && result.snapshot.revision >= target.revision) {
        target = undefined;
        applied = { daemon_epoch: result.snapshot.daemon_epoch, revision: result.snapshot.revision };
        commit(result.snapshot);
        return true;
      }
    } catch {
      if (generation !== current) return false;
    } finally {
      if (generation === current) running = false;
    }
    if (target !== requested) {
      return sync();
    }
    onFailure();
    retry = setTimeout(() => { retry = undefined; void sync(); }, 1000);
    return false;
  }

  return {
    reset,
    async refresh(): Promise<boolean> {
      const appliedBefore = applied;
      target ??= applied;
      clearTimeout(retry);
      retry = undefined;
      const synced = await sync();
      return synced || (applied !== undefined && applied !== appliedBefore);
    },
    acceptFull(daemonEpoch?: string, revision?: number) {
      if (daemonEpoch !== undefined && revision !== undefined) {
        if ((applied?.daemon_epoch === daemonEpoch && revision < applied.revision)
          || (target?.daemon_epoch === daemonEpoch && revision < target.revision)) return false;
        reset();
        applied = { daemon_epoch: daemonEpoch, revision };
      } else {
        reset();
      }
      return true;
    },
    stale(version: SnapshotVersion) {
      if (applied?.daemon_epoch === version.daemon_epoch && version.revision <= applied.revision) return;
      if (!target || target.daemon_epoch !== version.daemon_epoch || version.revision > target.revision) target = version;
      if (retry === undefined) void sync();
    },
  };
}

export function createDaemonClient(dependencies: DaemonClientDependencies): DaemonClient {
  let tokenGeneration = 0;
  let cachedCredential: AccessCredential | undefined;
  let tokenRead: { generation: number; promise: Promise<AccessCredential> } | undefined;

  function resetAccessToken(): void {
    tokenGeneration += 1;
    cachedCredential = undefined;
    tokenRead = undefined;
  }

  function requireCurrentCredential(credential: AccessCredential): AccessCredential {
    if (credential.generation !== tokenGeneration) {
      throw new Error("Daemon access token is unavailable");
    }
    return credential;
  }

  async function accessCredential(): Promise<AccessCredential> {
    if (cachedCredential) return cachedCredential;
    if (!dependencies.isDesktopRuntime()) {
      throw new Error("Daemon access requires the desktop runtime");
    }

    const generation = tokenGeneration;
    if (tokenRead?.generation === generation) return tokenRead.promise;
    const promise = dependencies.readAccessToken().then((token) => {
      if (generation !== tokenGeneration || !ACCESS_TOKEN_PATTERN.test(token)) {
        throw new Error("Daemon access token is unavailable");
      }
      const credential = { token, generation };
      cachedCredential = credential;
      return credential;
    }).finally(() => {
      if (tokenRead?.generation === generation) tokenRead = undefined;
    });
    tokenRead = { generation, promise };
    return promise;
  }

  async function authenticatedFetch(
    path: string,
    init: RequestInit,
    canRetry: boolean,
  ): Promise<Response> {
    const requestUrl = daemonRequestUrl(dependencies.baseUrl, path);
    const credential = await accessCredential();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${credential.token}`);
    requireCurrentCredential(credential);
    const response = await dependencies.fetch(requestUrl, { ...init, headers, redirect: "error" });

    if (response.status === 401 && canRetry) {
      resetAccessToken();
      return authenticatedFetch(path, init, false);
    }
    return response;
  }

  return {
    resetAccessToken,
    fetch(path: string, init: RequestInit = {}): Promise<Response> {
      return authenticatedFetch(path, init, true);
    },
    async openWebSocket(): Promise<WebSocket> {
      const webSocketUrl = daemonWebSocketUrl(dependencies.webSocketUrl);
      const credential = await accessCredential();
      const protocols = [
        "coding-lights",
        `coding-lights.auth.${credential.token}`,
      ];
      requireCurrentCredential(credential);
      return dependencies.createWebSocket(webSocketUrl, protocols);
    },
  };
}

const buildPortOverride = typeof __CODING_LIGHT_DAEMON_PORT__ === "string"
  ? __CODING_LIGHT_DAEMON_PORT__
  : undefined;
const endpoints = daemonEndpoints(buildPortOverride);
const defaultClient = createDaemonClient({
  ...endpoints,
  isDesktopRuntime: isTauri,
  readAccessToken: () => invoke<string>("daemon_access_token"),
  fetch: (input, init) => globalThis.fetch(input, init),
  createWebSocket: (url, protocols) => new WebSocket(url, protocols),
});

export function resetDaemonAccessToken(): void {
  defaultClient.resetAccessToken();
}

export function daemonFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return defaultClient.fetch(path, init);
}

export async function openDaemonWebSocket(): Promise<WebSocket> {
  return defaultClient.openWebSocket();
}
