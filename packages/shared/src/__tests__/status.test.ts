import { describe, it, expect } from "vitest";
import {
  RUNNING_STATUSES,
  aggregateColors,
  colorPriority,
  generateEventId,
  isRunningStatus,
  statusDisplayText,
  statusToColor,
} from "../status.js";

describe("isRunningStatus", () => {
  it("recognizes every status in the shared running contract", () => {
    expect(new Set(RUNNING_STATUSES).size).toBe(RUNNING_STATUSES.length);
    for (const status of RUNNING_STATUSES) {
      expect(isRunningStatus(status)).toBe(true);
      expect(isRunningStatus(status.toUpperCase())).toBe(true);
    }
  });

  it("rejects non-running and malformed values", () => {
    for (const status of [
      "idle",
      "recent",
      "inactive",
      "confirmed",
      "healthy",
      "completed",
      "waiting_input",
      "",
      " running ",
      null,
      undefined,
      42,
      {},
    ]) {
      expect(isRunningStatus(status)).toBe(false);
    }
  });
});

describe("statusToColor", () => {
  it("maps red statuses", () => {
    expect(statusToColor("error")).toBe("red");
    expect(statusToColor("failed")).toBe("red");
    expect(statusToColor("blocked")).toBe("red");
    expect(statusToColor("test_failed")).toBe("red");
  });

  it("maps yellow statuses", () => {
    expect(statusToColor("waiting_approval")).toBe("yellow");
    expect(statusToColor("waiting_input")).toBe("yellow");
    expect(statusToColor("needs_attention")).toBe("yellow");
    expect(statusToColor("completed")).toBe("yellow");
    expect(statusToColor("done")).toBe("yellow");
    expect(statusToColor("success")).toBe("yellow");
    expect(statusToColor("quota_limited")).toBe("yellow");
    expect(statusToColor("quota_blocked")).toBe("red");
  });

  it("maps green statuses", () => {
    expect(statusToColor("running")).toBe("green");
    expect(statusToColor("idle")).toBe("green");
    expect(statusToColor("confirmed")).toBe("green");
  });

  it("maps unknown statuses to green", () => {
    expect(statusToColor("unknown")).toBe("green");
  });

  it("is case insensitive", () => {
    expect(statusToColor("Error")).toBe("red");
    expect(statusToColor("WAITING_APPROVAL")).toBe("yellow");
  });
});

describe("colorPriority", () => {
  it("assigns correct priorities", () => {
    expect(colorPriority("red")).toBeGreaterThan(colorPriority("yellow"));
    expect(colorPriority("yellow")).toBeGreaterThan(colorPriority("green"));
  });
});

describe("aggregateColors", () => {
  it("returns red if any red", () => {
    expect(aggregateColors(["green", "red", "yellow"])).toBe("red");
  });

  it("returns yellow if no red but yellow exists", () => {
    expect(aggregateColors(["green", "yellow", "green"])).toBe("yellow");
  });

  it("returns green if all green", () => {
    expect(aggregateColors(["green", "green"])).toBe("green");
  });
});

describe("generateEventId", () => {
  it("generates unique IDs", () => {
    const ids = new Set(Array.from({ length: 100 }, () => generateEventId()));
    expect(ids.size).toBe(100);
  });

  it("has correct format", () => {
    expect(generateEventId()).toMatch(/^evt_\d{8}_[a-z0-9]+_[a-z0-9]+$/);
  });
});

describe("statusDisplayText", () => {
  it("distinguishes structured user actions from a reply without claiming task completion", () => {
    expect(statusDisplayText("waiting_approval")).toBe("Approval");
    expect(statusDisplayText("waiting_input")).toBe("Needs input");
    expect(statusDisplayText("waiting_confirm")).toBe("New reply");
    for (const status of ["completed", "done", "success"]) {
      expect(statusDisplayText(status)).toBe("New reply");
      expect(statusDisplayText(status.toUpperCase())).toBe("New reply");
      expect(statusToColor(status)).toBe("yellow");
    }
    expect(statusDisplayText("quota_limited")).toBe("Low quota");
    expect(statusDisplayText("quota_blocked")).toBe("No quota");
    expect(statusDisplayText("confirmed")).toBe("Seen");
  });

  it("uses the same label for all running aliases without claiming monitoring health", () => {
    for (const status of RUNNING_STATUSES) {
      expect(statusDisplayText(status)).toBe("Running");
      expect(statusDisplayText(status.toUpperCase())).toBe("Running");
      expect(statusToColor(status)).toBe("green");
    }
  });

  it("separates collection failures from execution failures without changing color", () => {
    expect(statusDisplayText("adapter_failed")).toBe("Status error");
    expect(statusDisplayText("rate_limit_blocked")).toBe("Rate limit");
    expect(statusToColor("rate_limit_blocked")).toBe("red");
    for (const status of ["failed", "error"]) {
      expect(statusDisplayText(status)).toBe("Failed");
      expect(statusToColor(status)).toBe("red");
    }
    expect(statusToColor("adapter_failed")).toBe("red");
    expect(statusDisplayText("idle")).toBe("Idle");
    expect(statusDisplayText("future_status")).toBe("future_status");
  });
});
