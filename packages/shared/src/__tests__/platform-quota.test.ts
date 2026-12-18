import { expect, it } from "vitest";
import {
  platformQuotaStatus,
  isQuotaObservation,
  isPlatformQuotaList,
  isToolGroupStateList,
  isToolGroupActionPayload,
} from "../platform-quota.js";
import { parseCodingLightsRuntimeConfig } from "../runtime-config.js";

it("compares exact remaining quota before display rounding", () => {
  for (const [pct, status] of [[0,"quota_blocked"], [0.001,"quota_limited"], [10,"quota_limited"], [10.001,"normal"], [100,"normal"]] as const) {
    expect(platformQuotaStatus({windows:[{key:"five_hour",remaining_percent:pct}]})).toBe(status);
  }
  expect(platformQuotaStatus({windows:[],additional_limited:true})).toBe("quota_limited");
  // Antigravity dual-pool: 3p exhaustion alone does not mark Gemini-available quota as blocked.
  expect(platformQuotaStatus({windows:[
    {key:"3p-weekly",remaining_percent:0},
    {key:"gemini-5h",remaining_percent:98},
    {key:"gemini-weekly",remaining_percent:77},
  ]})).toBe("normal");
  expect(platformQuotaStatus({windows:[
    {key:"3p-weekly",remaining_percent:0},
    {key:"gemini-5h",remaining_percent:0},
  ]})).toBe("quota_blocked");
  expect(platformQuotaStatus({windows:[{key:"3p-weekly",remaining_percent:0}]})).toBe("normal");
});

it("accepts only bounded source-specific numeric samples", () => {
  const w = {key:"five_hour",remaining_percent:41.25,reset_at:2000000000};
  const valid = {platform:"claude-code",sample:{windows:[w]}};
  expect(isQuotaObservation(valid)).toBe(true);
  for (const candidate of [{...valid,platform:"grok-build"}, {...valid,other:true},
    {...valid,sample:{windows:[w],blocked:true}}, {...valid,sample:{windows:[w,w]}},
    {...valid,sample:{windows:[{...w,key:"gemini"}]}}, {...valid,sample:{windows:[{...w,remaining_percent:NaN}]}},
    {...valid,sample:{windows:[{...w,reset_at:"no"}]}}]) expect(isQuotaObservation(candidate)).toBe(false);
  const q = {platform:"claude-code",status:"normal",windows:[w]};
  expect(isPlatformQuotaList([q])).toBe(true);
  expect(isPlatformQuotaList([q,q])).toBe(false);
});

it("keeps status line permission independent from Grok Build, hooks and Codex network access", () => {
  expect(parseCodingLightsRuntimeConfig({schemaVersion:1,claude:{statusLineQuotaAccessEnabled:true},
    antigravity:{cliStatusLineQuotaAccessEnabled:true}})).toMatchObject({ok:true,config:{
      claudeStatusLineQuotaAccessEnabled:true, antigravityCliStatusLineQuotaAccessEnabled:true,
      codexQuotaNetworkAccessEnabled:false, antigravityHookAccessEnabled:false}});
  for (const fields of [{grokBuild:{statusLineQuotaAccessEnabled:true}}, {claude:{statusLineQuotaAccessEnabled:1}},
    {antigravity:{cliStatusLineQuotaAccessEnabled:null}}]) {
    expect(parseCodingLightsRuntimeConfig({schemaVersion:1,...fields}).ok).toBe(false);
  }
});

it("validates versioned Antigravity pools identically on observation and snapshot", () => {
  const limit = "gemini-aaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-ccccccc";
  expect(limit).toHaveLength(48);
  const valid = ["gemini-3.8-flash-high", "claude-opus-5-5-high", "gemini-3.1-flash-lite", "3p-5h", "3p-weekly", "gpt_a-b.c-d_e-f", limit];
  for (const key of [...valid, limit + "x", ".gemini", "gpt-a.", "gpt_.a", "claude--opus", "unknown-3",
    "gpt-aaaaaaaaaaaaaaaaa", "gpt-a-b-c-d-e-f-g"]) {
    const windows = [{key, remaining_percent: 50}];
    expect(isQuotaObservation({platform: "antigravity", sample: {windows}})).toBe(valid.includes(key));
    expect(isPlatformQuotaList([{platform: "antigravity", status: "normal", windows}])).toBe(valid.includes(key));
  }
});

it("validates bounded tool_states and agent group action payloads", () => {
  expect(isToolGroupStateList([{ agent: "claude-code", quota_phase: "quota_muted" }])).toBe(true);
  expect(isToolGroupStateList([{ agent: "codex-desktop", dismissed: true }])).toBe(true);
  expect(isToolGroupStateList([{ agent: "antigravity", quota_phase: "quota_recovered" }])).toBe(true);
  expect(isToolGroupStateList([{ agent: "grok-build" }])).toBe(false);
  expect(isToolGroupStateList([
    { agent: "grok-build", dismissed: true },
    { agent: "grok-build", quota_phase: "quota_muted" },
  ])).toBe(false);
  expect(isToolGroupActionPayload({ agent: "grok-build", action: "dismiss" })).toBe(true);
  expect(isToolGroupActionPayload({ agent: "claude-code", action: "ack_recovery" })).toBe(true);
  expect(isToolGroupActionPayload({ agent: "unknown", action: "dismiss" })).toBe(false);
  expect(isToolGroupActionPayload({ agent: "grok-build", action: "other" })).toBe(false);
});
