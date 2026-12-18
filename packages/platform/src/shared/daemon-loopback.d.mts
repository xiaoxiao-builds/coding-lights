export interface DaemonAccessOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  afterTokenRead?: () => void;
  onTokenRead?: (bytesRead: number) => void;
}

export interface DaemonAccessTokenCache {
  get(options?: DaemonAccessOptions): string;
  invalidate(): void;
}

export function createDaemonAccessTokenCache(): DaemonAccessTokenCache;
export function daemonAccessTokenPath(options?: DaemonAccessOptions): string;
export function resolveDaemonAccessToken(options?: DaemonAccessOptions): string;

export function requestLoopbackJson(
  input: URL,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number },
  options: { port: (value: string) => number | undefined; decode: (bytes: Buffer) => string; limit?: number },
): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
