import { describe, expect, it } from "vitest";
import {
  codingLightsRuntimeConfigDefaults,
  defaultBreakSchedule,
  isPrivateMediaFileName,
  parseCodingLightsRuntimeConfig,
  parseCodingLightsRuntimeConfigText,
} from "../runtime-config.js";

describe("Coding Lights runtime config", () => {
  it("isolates invalid legacy break times so adapter permissions stay intact", () => {
    const parse = (eyeMinutes: unknown) => parseCodingLightsRuntimeConfig({
      schemaVersion: 1, codex: {sessionAccessEnabled:true},
      break: {eyeEnabled: false, eyeMinutes, danceMinutes: [0, 1439], danceEnabled: true},
    });
    expect(parse([10, 745])).toMatchObject({ok:true,config:{codexSessionAccessEnabled:true, danceEnabled:true}});
    for (const invalid of [null, [], [-1], [0], [10, 10], [60, 59], [1.5], [1440], [99999], ["09:30"]]) {
      expect(parse(invalid)).toMatchObject({ok:true,config:{codexSessionAccessEnabled:true, danceEnabled:true}});
    }
  });

  it("defaults scheduled breaks to off for fresh configurations", () => {
    const schedule = defaultBreakSchedule();
    expect(schedule.eyeEnabled).toBe(false);
    expect(schedule.danceEnabled).toBe(false);
  });

  it("keeps every privileged or outbound capability disabled by default", () => {
    expect(codingLightsRuntimeConfigDefaults()).toEqual({
      breakVideoFile: null,
      videoMuted: false,
      antigravityHookAccessEnabled: false,
      antigravityConversationMetadataAccessEnabled: false,
      danceEnabled: false,
      codexSessionAccessEnabled: false,
      claudeStatusLineQuotaAccessEnabled: false,
      antigravityCliStatusLineQuotaAccessEnabled: false,
      codexQuotaNetworkAccessEnabled: false,
      claudeConversationMetadataAccessEnabled: false,
      codexConversationMetadataAccessEnabled: false,
      grokBuildConversationMetadataAccessEnabled: false,
    });
  });

  it("accepts explicit capability switches and a single private media filename", () => {
    expect(parseCodingLightsRuntimeConfig({
      schemaVersion: 1,
      break: {
        videoFile: "custom-break-video.mov",
        danceEnabled: true,
      },
      codex: {
        sessionAccessEnabled: true,
        localQuotaAccessEnabled: true,
        quotaNetworkAccessEnabled: true,
      },
      claude: { conversationMetadataAccessEnabled: true },
      antigravity: { hookAccessEnabled: true, conversationMetadataAccessEnabled: true },
    })).toEqual({
      ok: true,
      config: {
        breakVideoFile: "custom-break-video.mov",
        videoMuted: false,
        antigravityHookAccessEnabled: true,
        antigravityConversationMetadataAccessEnabled: true,
        danceEnabled: true,
        codexSessionAccessEnabled: true,
        claudeStatusLineQuotaAccessEnabled: false,
        antigravityCliStatusLineQuotaAccessEnabled: false,
        codexQuotaNetworkAccessEnabled: true,
        claudeConversationMetadataAccessEnabled: true,
        codexConversationMetadataAccessEnabled: false,
        grokBuildConversationMetadataAccessEnabled: false,
      },
    });
  });

  it("defaults old video preferences to sound and accepts only boolean mute values", () => {
    expect(parseCodingLightsRuntimeConfig({schemaVersion: 1, break: {}}).config.videoMuted).toBe(false);
    for (const videoMuted of [true, false, null, "false", 1]) {
      const result = parseCodingLightsRuntimeConfig({schemaVersion: 1, break: {videoMuted}});
      expect(result.ok).toBe(typeof videoMuted === "boolean");
      if (result.ok) expect(result.config.videoMuted).toBe(videoMuted);
    }
  });

  it("only accepts the Antigravity opt-in in its strict namespace", () => {
    for (const text of [
      '{"schemaVersion":1,"antigravity":null}',
      '{"schemaVersion":1,"antigravity":{"hookAccessEnabled":"true"}}',
      '{"schemaVersion":1,"antigravity":{"unknown":true}}',
      '{"schemaVersion":1,"antigravity":{"hookAccessEnabled":false,"hookAccessEnabled":true}}',
      '{"schemaVersion":1,"antigravity":{},"antigravity":{"hookAccessEnabled":true}}',
    ]) {
      expect(parseCodingLightsRuntimeConfigText(text)).toMatchObject({
        ok: false, config: { antigravityHookAccessEnabled: false },
      });
    }
  });

  it("tolerates but ignores the retired local quota permission", () => {
    expect(parseCodingLightsRuntimeConfig({
      schemaVersion: 1,
      codex: { localQuotaAccessEnabled: true },
    })).toEqual({
      ok: true,
      config: codingLightsRuntimeConfigDefaults(),
    });
  });

  it("accepts either spelling of the exercise switch and rejects ambiguous permissions", () => {
    for (const key of ["danceEnabled", "danceTodayEnabled"]) {
      for (const value of [true, false, null, 1, "true", [], {}]) {
        const parsed = parseCodingLightsRuntimeConfig({
          schemaVersion: 1, break: {[key]: value}, codex: {sessionAccessEnabled: true},
        });
        expect(parsed.ok).toBe(typeof value === "boolean");
        expect(parsed.config.danceEnabled).toBe(value === true);
        expect(parsed.config.codexSessionAccessEnabled).toBe(parsed.ok);
      }
      const ambiguous = '{"schemaVersion":1,"break":{"danceEnabled":false,"' + key + '":true}}';
      expect(parseCodingLightsRuntimeConfigText(ambiguous).ok).toBe(false);
    }
  });

  it("accepts only an explicit boolean opt-in for Claude conversation metadata", () => {
    expect(parseCodingLightsRuntimeConfig({ schemaVersion: 1 }).config
      .claudeConversationMetadataAccessEnabled).toBe(false);
    for (const value of [true, false]) {
      expect(parseCodingLightsRuntimeConfig({
        schemaVersion: 1, claude: { conversationMetadataAccessEnabled: value },
      })).toEqual({ ok: true, config: {
        ...codingLightsRuntimeConfigDefaults(), claudeConversationMetadataAccessEnabled: value,
      } });
    }
    for (const claude of [null, [], true,
      { conversationMetadataAccessEnabled: "true" },
      { conversationMetadataAccessEnabled: 1 },
      { conversationMetadataAccessEnabled: null },
      { conversationMetadataAccessEnabled: true, accessToken: "PRIVATE_SENTINEL" },
    ]) {
      expect(parseCodingLightsRuntimeConfig({ schemaVersion: 1, claude }).ok).toBe(false);
    }
    for (const raw of [
      '{"schemaVersion":1,"claude":{"conversationMetadataAccessEnabled":false,"conversationMetadataAccessEnabled":true}}',
      '{"schemaVersion":1,"claude":{},"claude":{"conversationMetadataAccessEnabled":true}}',
    ]) expect(parseCodingLightsRuntimeConfigText(raw).ok).toBe(false);
  });

  it("isolates three explicit conversation metadata permissions", () => {
    for (const [section, output] of [["antigravity", "antigravityConversationMetadataAccessEnabled"], ["claude", "claudeConversationMetadataAccessEnabled"],
      ["codex", "codexConversationMetadataAccessEnabled"], ["grokBuild", "grokBuildConversationMetadataAccessEnabled"]]) {
      const parsed = parseCodingLightsRuntimeConfig({schemaVersion: 1, [section]: {conversationMetadataAccessEnabled: true}});
      expect(parsed).toEqual({ok: true, config: {...codingLightsRuntimeConfigDefaults(), [output!]: true}});
      for (const value of [null, 1, "true", [], {}]) expect(parseCodingLightsRuntimeConfig({
        schemaVersion: 1, [section!]: {conversationMetadataAccessEnabled: value},
      }).ok).toBe(false);
    }
  });

  it("rejects absolute paths, traversal, URLs, and unsupported media types", () => {
    for (const videoFile of [
      "/Users/example/movie.mov",
      "../movie.mov",
      "folder/movie.mov",
      "folder\\movie.mov",
      "https://example.invalid/movie.mp4",
      ".hidden.mov",
      "movie.exe",
    ]) {
      expect(isPrivateMediaFileName(videoFile)).toBe(false);
      expect(parseCodingLightsRuntimeConfig({
        schemaVersion: 1,
        break: { videoFile },
      }).ok).toBe(false);
    }
  });

  it("fails closed when token-like or arbitrary endpoint fields are supplied", () => {
    const withToken = parseCodingLightsRuntimeConfig({
      schemaVersion: 1,
      codex: { quotaNetworkAccessEnabled: true, accessToken: "not-returned" },
    });
    const withEndpoint = parseCodingLightsRuntimeConfig({
      schemaVersion: 1,
      break: { videoFile: null, url: "https://example.invalid" },
    });
    const withAssetRoot = parseCodingLightsRuntimeConfig({
      schemaVersion: 1,
      break: { assetRoot: "/" },
    });

    expect(withToken).toEqual({
      ok: false,
      config: codingLightsRuntimeConfigDefaults(),
      error: "unsupported_field",
    });
    expect(withEndpoint.ok).toBe(false);
    expect(withAssetRoot.ok).toBe(false);
  });

  it("fails closed for missing or unsupported schema versions", () => {
    expect(parseCodingLightsRuntimeConfig({}).config).toEqual(codingLightsRuntimeConfigDefaults());
    expect(parseCodingLightsRuntimeConfig({ schemaVersion: 2 }).config)
      .toEqual(codingLightsRuntimeConfigDefaults());
  });

  it("rejects duplicate permission keys at every object level in raw JSON", () => {
    for (const text of [
      `{"schemaVersion":1,"schemaVersion":1,"codex":{"quotaNetworkAccessEnabled":true}}`,
      `{"schemaVersion":1,"break":{"videoFile":null,"videoFile":"eye.mov"}}`,
      `{"schemaVersion":1,"codex":{"quotaNetworkAccessEnabled":false,"quotaNetworkAccessEnabled":true}}`,
      `{"schemaVersion":1,"codex":{"sessionAccessEnabled":false},"codex":{"sessionAccessEnabled":true}}`,
    ]) {
      expect(parseCodingLightsRuntimeConfigText(text)).toEqual({
        ok: false,
        config: codingLightsRuntimeConfigDefaults(),
        error: "invalid_root",
      });
    }
  });

  it("parses a duplicate-free raw JSON config with the same strict schema", () => {
    expect(parseCodingLightsRuntimeConfigText(JSON.stringify({
      schemaVersion: 1,
      codex: { quotaNetworkAccessEnabled: true },
    }))).toEqual({
      ok: true,
      config: {
        ...codingLightsRuntimeConfigDefaults(),
        claudeStatusLineQuotaAccessEnabled: false,
        antigravityCliStatusLineQuotaAccessEnabled: false,
        codexQuotaNetworkAccessEnabled: true,
      },
    });
  });
});
