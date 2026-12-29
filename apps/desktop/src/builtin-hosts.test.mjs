import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_HOSTS,
  BUILTIN_HOST_LANES,
  BUILTIN_QUOTA_HOSTS,
  builtinHostById,
  builtinHostByLane,
} from "./builtin-hosts.ts";
import {
  ANTIGRAVITY_UNLINKED_PROJECT_ID,
  CLAUDE_UNLINKED_PROJECT_ID,
  CODEX_DESKTOP_UNLINKED_PROJECT_ID,
  GROK_BUILD_UNLINKED_PROJECT_ID,
  UNLINKED_PROJECT_IDS,
} from "./constants.ts";
import { quotaPlatforms } from "./platform-quota.ts";
import { listToolDescriptors } from "./tool-descriptor.ts";

test("built-in host registry preserves canonical descriptor, setup lane, and quota snapshot orderings", () => {
  assert.deepEqual(BUILTIN_HOSTS.map((host) => host.id), [
    "claude-code",
    "codex-desktop",
    "grok-build",
    "antigravity",
  ]);
  assert.deepEqual(listToolDescriptors(), [
    {
      id: "claude-code",
      display_name: "Claude Code",
      short_label: "Claude",
      rail_label: "Claude",
      delegation_label: "Claude",
      thread_kind: "session",
      aliases: ["claude", "claude-desktop"],
      capabilities: ["delegation", "presentation"],
    },
    {
      id: "codex-desktop",
      display_name: "Codex",
      short_label: "Codex",
      rail_label: "Codex",
      delegation_label: "Codex",
      thread_kind: "thread",
      aliases: ["codex", "codex-cli", "openai-codex"],
      capabilities: ["delegation", "presentation"],
    },
    {
      id: "grok-build",
      display_name: "Grok Build",
      short_label: "Grok",
      rail_label: "Grok",
      delegation_label: "Grok Build",
      thread_kind: "conversation",
      aliases: [],
      capabilities: ["delegation", "presentation"],
    },
    {
      id: "antigravity",
      display_name: "Antigravity",
      short_label: "Antigravity",
      rail_label: "Anti",
      delegation_label: "Antigravity",
      thread_kind: "conversation",
      aliases: [],
      capabilities: ["delegation", "presentation"],
    },
  ]);
  assert.deepEqual(BUILTIN_HOST_LANES, ["claude", "codex", "antigravity", "grok-build"]);
  assert.deepEqual(
    BUILTIN_HOSTS.map((host) => [
      host.id,
      host.lane,
      host.setup_display_name,
      host.platforms,
      host.unlinked_project_id,
    ]),
    [
      ["claude-code", "claude", "Claude Code", ["macos", "windows"], "claude-code-unlinked"],
      ["codex-desktop", "codex", "Codex", ["macos", "windows"], "codex-desktop-unlinked"],
      ["grok-build", "grok-build", "Cursor / Grok Build", ["macos", "windows"], "grok-build-unlinked"],
      ["antigravity", "antigravity", "Antigravity", ["macos"], "antigravity-unlinked"],
    ],
  );
  assert.deepEqual(quotaPlatforms, ["codex-desktop", "claude-code", "antigravity"]);
  assert.deepEqual(
    BUILTIN_QUOTA_HOSTS.map((host) => [host.id, host.quota.strategy]),
    [
      ["codex-desktop", "network"],
      ["claude-code", "status_line"],
      ["antigravity", "cli_status_line"],
    ],
  );
});

test("built-in host registry projects only wire-allowed ToolDescriptor fields and avoids prototype collisions", () => {
  const allowedKeys = new Set([
    "id",
    "display_name",
    "short_label",
    "rail_label",
    "delegation_label",
    "thread_kind",
    "aliases",
    "capabilities",
  ]);
  for (const descriptor of listToolDescriptors()) {
    assert.equal(Object.keys(descriptor).every((key) => allowedKeys.has(key)), true);
  }
  assert.equal(builtinHostById("constructor"), undefined);
  assert.equal(builtinHostById("__proto__"), undefined);
  assert.equal(builtinHostByLane("constructor"), undefined);
  assert.equal(builtinHostByLane("toString"), undefined);
});

test("built-in host registry keeps named unlinked project IDs aligned with built-in hosts", () => {
  assert.deepEqual(
    [
      CLAUDE_UNLINKED_PROJECT_ID,
      CODEX_DESKTOP_UNLINKED_PROJECT_ID,
      GROK_BUILD_UNLINKED_PROJECT_ID,
      ANTIGRAVITY_UNLINKED_PROJECT_ID,
    ],
    [
      "claude-code-unlinked",
      "codex-desktop-unlinked",
      "grok-build-unlinked",
      "antigravity-unlinked",
    ],
  );
  for (const host of BUILTIN_HOSTS) {
    assert.equal(UNLINKED_PROJECT_IDS.has(host.unlinked_project_id), true);
    assert.equal(builtinHostById(host.id), host);
    assert.equal(builtinHostByLane(host.lane), host);
  }
});
