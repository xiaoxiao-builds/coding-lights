import assert from "node:assert/strict";
import test from "node:test";
import {
  RUNNING_STATUSES,
  aggregateColors,
  colorPriority,
  isRunningStatus,
  statusDisplayText,
  statusToColor,
} from "./status.ts";

test("isRunningStatus recognizes every status in the running contract and rejects malformed values", () => {
  assert.equal(new Set(RUNNING_STATUSES).size, RUNNING_STATUSES.length);
  for (const status of RUNNING_STATUSES) {
    assert.equal(isRunningStatus(status), true);
    assert.equal(isRunningStatus(status.toUpperCase()), true);
  }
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
    assert.equal(isRunningStatus(status), false);
  }
});

test("statusToColor maps red, yellow, green, unknown, and mixed-case statuses", () => {
  for (const status of ["error", "failed", "blocked", "test_failed", "quota_blocked", "Error"]) {
    assert.equal(statusToColor(status), "red");
  }
  for (const status of [
    "waiting_approval",
    "waiting_input",
    "needs_attention",
    "completed",
    "done",
    "success",
    "quota_limited",
    "WAITING_APPROVAL",
  ]) {
    assert.equal(statusToColor(status), "yellow");
  }
  for (const status of ["running", "idle", "confirmed", "unknown"]) {
    assert.equal(statusToColor(status), "green");
  }
});

test("colorPriority and aggregateColors preserve red > yellow > green precedence", () => {
  assert.ok(colorPriority("red") > colorPriority("yellow"));
  assert.ok(colorPriority("yellow") > colorPriority("green"));
  assert.equal(aggregateColors(["green", "red", "yellow"]), "red");
  assert.equal(aggregateColors(["green", "yellow", "green"]), "yellow");
  assert.equal(aggregateColors(["green", "green"]), "green");
});

test("statusDisplayText distinguishes actions, replies, running aliases, and failures", () => {
  assert.equal(statusDisplayText("waiting_approval"), "Approval");
  assert.equal(statusDisplayText("waiting_input"), "Needs input");
  assert.equal(statusDisplayText("waiting_confirm"), "New reply");
  for (const status of ["completed", "done", "success"]) {
    assert.equal(statusDisplayText(status), "New reply");
    assert.equal(statusDisplayText(status.toUpperCase()), "New reply");
    assert.equal(statusToColor(status), "yellow");
  }
  assert.equal(statusDisplayText("quota_limited"), "Low quota");
  assert.equal(statusDisplayText("quota_blocked"), "No quota");
  assert.equal(statusDisplayText("confirmed"), "Seen");

  for (const status of RUNNING_STATUSES) {
    assert.equal(statusDisplayText(status), "Running");
    assert.equal(statusDisplayText(status.toUpperCase()), "Running");
    assert.equal(statusToColor(status), "green");
  }

  assert.equal(statusDisplayText("adapter_failed"), "Status error");
  assert.equal(statusDisplayText("rate_limit_blocked"), "Rate limit");
  assert.equal(statusToColor("rate_limit_blocked"), "red");
  for (const status of ["failed", "error"]) {
    assert.equal(statusDisplayText(status), "Failed");
    assert.equal(statusToColor(status), "red");
  }
  assert.equal(statusToColor("adapter_failed"), "red");
  assert.equal(statusDisplayText("idle"), "Idle");
  assert.equal(statusDisplayText("future_status"), "future_status");
});
