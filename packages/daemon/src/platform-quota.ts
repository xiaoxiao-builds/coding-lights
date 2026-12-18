import { platformQuotaStatus, primaryQuotaWindows, quotaPlatforms } from "@coding-lights/shared";
import type { CodingLightsRuntimeConfig, PlatformQuota, QuotaObservation, QuotaPlatform, QuotaSample } from "@coding-lights/shared";
import { readPrivateRuntimeConfig } from "@coding-lights/shared/private-config";

const STATUS_LINE_QUOTA_PLATFORMS = new Set<QuotaPlatform>(["claude-code", "antigravity"]);

const permission = {
  "codex-desktop": "codexQuotaNetworkAccessEnabled",
  "claude-code": "claudeStatusLineQuotaAccessEnabled",
  antigravity: "antigravityCliStatusLineQuotaAccessEnabled",
} as const;

interface Current {
  generation?: string;
  sample: QuotaSample;
}

export class PlatformQuotaStore {
  private sampleTimes = new Map<QuotaPlatform, number>();
  private entries = new Map<QuotaPlatform, Current>();

  constructor(private config: () => CodingLightsRuntimeConfig = readPrivateRuntimeConfig,
    private clock: () => number = () => Date.now(),
    private onClear?: (platform: QuotaPlatform) => void) {}

  get size() { return this.entries.size; }

  clear() {
    this.entries.clear();
    this.sampleTimes.clear();
  }

  enabled(platform: QuotaPlatform): boolean {
    return this.config()[permission[platform]];
  }

  canProbeStatusLineQuota(platform: string): boolean {
    return STATUS_LINE_QUOTA_PLATFORMS.has(platform as QuotaPlatform)
      && this.enabled(platform as QuotaPlatform);
  }

  observe(event: QuotaObservation): boolean {
    const { platform, sample } = event;
    const now = this.clock();
    const timestamp = event.observed_at_ms ?? now;
    const previousTime = this.sampleTimes.get(platform) ?? 0;
    if (event.observed_at_ms !== undefined && timestamp < previousTime) return false;
    if (event.clear || !this.enabled(platform)) {
      this.sampleTimes.set(platform, timestamp);
      this.onClear?.(platform);
      return this.entries.delete(platform);
    }
    let previous = this.entries.get(platform);
    const changedSource = !!previous && event.source_generation !== undefined && previous.generation !== event.source_generation;
    if (changedSource) {
      this.entries.delete(platform);
      this.onClear?.(platform);
      previous = undefined;
    }
    if (!sample) return changedSource;
    this.sampleTimes.set(platform, timestamp);
    const keys = new Set(sample.windows.map(w => w.key));
    const priorBlocks = previous?.sample.windows.filter(w => !keys.has(w.key) && w.remaining_percent === 0
      && (w.reset_at === undefined || w.reset_at * 1000 > now)) ?? [];
    const next = priorBlocks.length
      ? {...sample, windows: [...priorBlocks, ...sample.windows].slice(0, 16)}
      : sample;
    this.entries.set(platform, {generation: event.source_generation ?? previous?.generation, sample: next});
    return changedSource || JSON.stringify(previous?.sample) !== JSON.stringify(next);
  }

  snapshot(): PlatformQuota[] {
    if (!this.entries.size) return [];
    const config = this.config();
    const now = this.clock();
    const result: PlatformQuota[] = [];
    for (const platform of quotaPlatforms) {
      const current = this.entries.get(platform);
      if (!current) continue;
      if (!config[permission[platform]]) {
        this.sampleTimes.set(platform, now);
        this.entries.delete(platform);
        this.onClear?.(platform);
        continue;
      }
      if (platform !== "codex-desktop") {
        const windows = current.sample.windows.filter(w => w.reset_at === undefined || now < w.reset_at * 1000);
        if (!windows.length || (platform === "antigravity" && primaryQuotaWindows(windows).length === 0)) {
          this.entries.delete(platform);
          continue;
        }
        if (windows.length !== current.sample.windows.length) current.sample = {windows};
      }
      result.push({ platform, ...current.sample, status: platformQuotaStatus(current.sample) });
    }
    return result;
  }
}
