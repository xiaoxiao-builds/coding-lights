import { describe, expect, it } from "vitest";
import { mapCodexStatus } from "../codex-mapper.js";

describe("mapCodexStatus", () => {
  it("keeps acknowledged Codex completions green", () => {
    expect(mapCodexStatus("confirmed")).toEqual({ status: "confirmed", color: "green" });
    expect(mapCodexStatus("completion_confirmed")).toEqual({ status: "confirmed", color: "green" });
  });

  it("keeps unread Codex completions yellow", () => {
    expect(mapCodexStatus("waiting_confirm")).toEqual({ status: "waiting_confirm", color: "yellow" });
  });

  it("preserves actionable input and approval states as yellow", () => {
    expect(mapCodexStatus("waiting_input")).toEqual({ status: "waiting_input", color: "yellow" });
    expect(mapCodexStatus("waiting for input")).toEqual({ status: "waiting_input", color: "yellow" });
    expect(mapCodexStatus("waiting_approval")).toEqual({ status: "waiting_approval", color: "yellow" });
  });

  it("maps only explicit quota states to attention status", () => {
    expect(mapCodexStatus("quota_limited")).toEqual({ status: "quota_limited", color: "yellow" });
    expect(mapCodexStatus("quota_blocked")).toEqual({ status: "quota_blocked", color: "red" });
    expect(mapCodexStatus("rate_limited")).toEqual({ status: "rate_limited", color: "yellow" });
    expect(mapCodexStatus("429 rate limit reached")).toEqual({ status: "running", color: "green" });
    expect(mapCodexStatus("You have less than 10% of your weekly usage remaining.")).toEqual({ status: "running", color: "green" });
  });

  it("preserves adapter health failures as red infrastructure states", () => {
    expect(mapCodexStatus("adapter_failed")).toEqual({ status: "adapter_failed", color: "red" });
    expect(mapCodexStatus("connection_failed")).toEqual({ status: "connection_failed", color: "red" });
  });
});
