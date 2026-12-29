import assert from "node:assert/strict";
import test from "node:test";
import { isToolGroupAgent, primaryQuotaWindows } from "./platform-quota.ts";

test("filters third-party pools and identifies registered tool group agents", () => {
  const dualPool = [
    { key: "3p-weekly", remaining_percent: 0 },
    { key: "gemini-5h", remaining_percent: 98 },
    { key: "gemini-weekly", remaining_percent: 77 },
  ];
  assert.deepEqual(primaryQuotaWindows(dualPool).map((w) => w.key), ["gemini-5h", "gemini-weekly"]);
  assert.deepEqual(primaryQuotaWindows([{ key: "3p-weekly", remaining_percent: 0 }]), []);
  assert.equal(isToolGroupAgent("claude-code"), true);
  assert.equal(isToolGroupAgent("unknown"), false);
});
