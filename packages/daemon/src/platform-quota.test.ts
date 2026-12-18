import { describe, expect, it } from "vitest";
import { codingLightsRuntimeConfigDefaults, type QuotaSample } from "@coding-lights/shared";
import { PlatformQuotaStore } from "./platform-quota.js";

const sample = (remaining_percent: number, reset_at?: number): QuotaSample => ({
  windows: [{key: "five_hour", remaining_percent, ...(reset_at ? {reset_at} : {})}],
});

describe("platform quota lifetime", () => {
  function fixture() {
    const config = {...codingLightsRuntimeConfigDefaults(), codexQuotaNetworkAccessEnabled: true,
      claudeStatusLineQuotaAccessEnabled: true, antigravityCliStatusLineQuotaAccessEnabled: true};
    let now = 1000;
    return {config, store: new PlatformQuotaStore(() => config, () => now), advance(ms: number) { now += ms; }};
  }

  it("publishes only samples, including explicit limits without windows", () => {
    const {store} = fixture();
    const platform = "codex-desktop";
    for (const in_use of [true, false]) {
      expect(store.observe({platform, in_use})).toBe(false);
      expect(store.snapshot()).toEqual([]);
    }
    for (const reading of [{blocked: true}, {additional_limited: true}] as const) {
      store.observe({platform, sample: {windows: [], ...reading}});
      expect(store.snapshot()).toEqual([{platform, windows: [], ...reading,
        status: "blocked" in reading ? "quota_blocked" : "quota_limited"}]);
    }
  });

  it("drops an omitted Codex 0% window at its reset only upon a fresh reading", () => {
    const {store, advance} = fixture();
    const platform = "codex-desktop";
    const weekly = {windows: [{key: "seven_day", remaining_percent: 55}]};
    store.observe({platform, sample: sample(0, 60)});
    store.observe({platform, sample: weekly});
    expect(store.snapshot()[0]?.status).toBe("quota_blocked");
    advance(59_000);
    expect(store.snapshot()[0]?.status).toBe("quota_blocked");
    store.observe({platform, sample: weekly});
    expect(store.snapshot()).toEqual([{platform, ...weekly, status: "normal"}]);
  });

  it.each(["claude-code", "antigravity", "codex-desktop"] as const)("retains a valid %s sample after exit", platform => {
    const {store, advance} = fixture();
    const reading = {windows: [{key: platform === "antigravity" ? "gemini-weekly" : "seven_day",
      remaining_percent: 42, reset_at: 7200}]};
    store.observe({platform, in_use: true, sample: reading});
    store.observe({platform, in_use: false});
    advance(60 * 60_000);
    expect(store.snapshot()[0]?.windows).toEqual(reading.windows);
  });

  it("keeps the red Codex result across failed reads and clears a changed identity or permission", () => {
    const {store, config, advance} = fixture();
    store.observe({platform: "codex-desktop", sample: sample(0, 60)});
    store.observe({platform: "claude-code", sample: sample(42, 60)});
    advance(31 * 60_000);
    store.observe({platform: "codex-desktop", in_use: false});
    expect(store.snapshot().map(q => q.status)).toEqual(["quota_blocked"]);
    store.observe({platform: "codex-desktop", clear: true});
    expect(store.snapshot()).toEqual([]);
    store.observe({platform: "claude-code", sample: sample(0)});
    config.claudeStatusLineQuotaAccessEnabled = false;
    expect(store.snapshot()).toEqual([]);
    config.claudeStatusLineQuotaAccessEnabled = true;
    expect(store.snapshot()).toEqual([]);
  });

  it("retires expired status line windows and rejects a delayed sample after authentication", () => {
    const {store, advance} = fixture();
    const platform = "claude-code";
    store.observe({platform, sample: sample(0, 4000)});
    advance(31 * 60_000);
    expect(store.snapshot()[0]?.status).toBe("quota_blocked");
    advance(40 * 60_000);
    expect(store.snapshot()).toEqual([]);
    store.observe({platform, observed_at_ms: 5000, clear: true});
    store.observe({platform, observed_at_ms: 4000, sample: sample(0)});
    expect(store.snapshot()).toEqual([]);
  });

  it.each(["claude-code", "antigravity"] as const)("expires %s windows individually at their reset", platform => {
    const {store, advance} = fixture();
    const weekly = {key: platform === "antigravity" ? "gemini-weekly" : "seven_day", remaining_percent: 65, reset_at: 7200};
    const short = {key: platform === "antigravity" ? "gemini-5h" : "five_hour", remaining_percent: 0, reset_at: 3600};
    store.observe({platform, sample: {windows: [short, weekly]}});
    advance(3_599_000);
    expect(store.snapshot()).toEqual([{platform, status: "normal", windows: [weekly]}]);
    advance(3_600_000);
    expect(store.snapshot()).toEqual([]);
  });

  it("retains red across watcher restarts for the same source file generation only", () => {
    const {store} = fixture();
    const platform = "codex-desktop";
    const source_generation = "a".repeat(32);
    store.observe({platform, source_generation, sample: sample(0)});
    store.observe({platform, source_generation, in_use: false});
    expect(store.snapshot()[0]?.status).toBe("quota_blocked");
    expect(store.snapshot()[0]).not.toHaveProperty("source_generation");
    store.observe({platform, source_generation: "b".repeat(32), in_use: false});
    expect(store.snapshot()).toEqual([]);
  });

  it("keeps an exhausted window across incomplete samples until an official positive reading", () => {
    const {store} = fixture();
    const platform = "claude-code";
    store.observe({platform, sample: sample(0, 3600)});
    store.observe({platform, sample: {windows:[{key:"seven_day", remaining_percent:60}]}});
    expect(store.snapshot()[0]?.status).toBe("quota_blocked");
    store.observe({platform, sample: sample(10.01)});
    expect(store.snapshot()[0]?.status).toBe("normal");
  });

  it("drops a stale Antigravity snapshot once primary Gemini windows expire instead of escalating 3p exhaustion", () => {
    const {store, advance} = fixture();
    store.observe({
      platform: "antigravity",
      sample: {
        windows: [
          {key: "3p-weekly", remaining_percent: 0, reset_at: 7200},
          {key: "gemini-5h", remaining_percent: 90, reset_at: 1800},
          {key: "gemini-weekly", remaining_percent: 75, reset_at: 3600},
        ],
      },
    });
    expect(store.snapshot()[0]?.status).toBe("normal");
    advance(3_599_000);
    expect(store.snapshot()).toEqual([]);
  });

  it("keeps a visible platform's sample independently of project mapping", () => {
    const {store, advance} = fixture();
    store.observe({platform:"antigravity", sample:{windows:[{key:"gemini-weekly",remaining_percent:94}]}});
    advance(31 * 60_000);
    expect(store.snapshot()[0]?.windows).toHaveLength(1);
  });
});
