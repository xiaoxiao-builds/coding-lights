import { describe, expect, it } from "vitest";
import { detectQuotaLimit, quotaStatusMessage } from "../quota.js";

describe("detectQuotaLimit", () => {
  it("detects five-hour usage windows", () => {
    const result = detectQuotaLimit("Claude AI usage limit reached. Your 5-hour limit resets at 3:00 PM.");
    expect(result.limited).toBe(true);
    expect(result.window).toBe("five_hour");
    expect(result.resetHint).toBe("retry at 3:00 PM");
  });

  it("detects weekly caps", () => {
    const result = detectQuotaLimit("Weekly usage limit reached. Try again next week.");
    expect(result.limited).toBe(true);
    expect(result.window).toBe("weekly");
  });

  it("detects approaching usage warnings", () => {
    const result = detectQuotaLimit("Approaching 5-hour limit");
    expect(result.limited).toBe(true);
    expect(result.window).toBe("five_hour");
  });

  it("detects low remaining usage warnings", () => {
    expect(detectQuotaLimit("You have less than 10% of your weekly usage remaining.").limited).toBe(true);
    expect(detectQuotaLimit("Codex warning: 8% of your 5-hour limit left.").limited).toBe(true);
    expect(detectQuotaLimit("You have used over 90% of your weekly limit.").limited).toBe(true);
  });

  it("recognizes Chinese input and reports the quota window in English", () => {
    expect(quotaStatusMessage("Codex", "已达到本周额度")).toBe("Codex weekly quota limited");
    expect(quotaStatusMessage("Claude", "5 小时额度已用尽")).toBe("Claude 5-hour quota limited");
  });

  it("ignores ordinary project failures", () => {
    expect(detectQuotaLimit("Tests failed in the project").limited).toBe(false);
  });

  it("builds user-facing quota messages", () => {
    expect(quotaStatusMessage("Codex", "rate limit reached")).toBe("Codex current quota limited");
  });
});
