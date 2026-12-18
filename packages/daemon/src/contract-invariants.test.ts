import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildDaemonApp } from "./app.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function readRepoFile(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

describe("monitoring privacy and zero-persistence invariants", () => {
  it("forbids background file/database/localStorage persistence across daemon, monitor, and enhancer sources", () => {
    const sources = [
      "packages/daemon/src/services.ts",
      "packages/daemon/src/runtime.ts",
      "packages/daemon/src/runtime-state.ts",
      "packages/daemon/src/state-diagnostics.ts",
      "packages/daemon/src/event-ingress.ts",
      "packages/daemon/src/projections.ts",
      "packages/daemon/src/routes.ts",
      "packages/daemon/src/websocket.ts",
      ...["observation", "claude", "codex", "antigravity", "grok-build"]
        .map(name => "packages/daemon/src/adapters/" + name + ".ts"),
      "packages/daemon/src/platform-quota.ts",
      "packages/daemon/src/tool-group-lifecycle.ts",
      "packages/daemon/src/state/store.ts",
      "packages/native-helper/src/codex.rs",
      "packages/native-helper/src/statusline.rs",
      "adapters/codex-desktop/src/daemon-access.ts",
      "adapters/codex-desktop/src/conversation-metadata.ts",
      "adapters/codex-desktop/src/watcher.ts",
      "adapters/codex-desktop/src/cold-boot-unread-enhancer.ts",
      "adapters/codex-desktop/src/quota-enhancer.ts",
      "adapters/codex-desktop/src/read-receipt-enhancer.ts",
      "adapters/codex-desktop/src/title-enhancer.ts",
      "adapters/grok-build/conversation-metadata.mjs",
      "adapters/grok-build/workspace-extension/extension.cjs",
      "adapters/grok-build/workspace-extension/workspace-reporter.mjs",
      "packages/platform/src/shared/enhancer-contract.mjs",
      "packages/platform/src/shared/project-identity.mjs",
      "packages/shared/src/private-config.ts",
      "packages/shared/src/selective-json.ts",
      "packages/platform/src/shared/daemon-loopback.mjs",
      "packages/platform/src/macos/process-snapshot-broker.mjs",
      "packages/platform/src/macos/monitor-supervisor.mjs",
      "packages/platform/src/macos/wake-server.mjs",
      "packages/platform/src/macos/antigravity-watcher.mjs",
      "packages/platform/src/macos/antigravity-enhancers.mjs",
      "packages/platform/src/macos/antigravity-quota-probe-enhancer.mjs",
      "packages/platform/src/macos/claude-publisher-lanes.mjs",
      "packages/platform/src/macos/claude-watcher.mjs",
      "packages/platform/src/macos/claude-watcher-transport.mjs",
      "packages/platform/src/macos/claude-conversation-metadata.mjs",
      "packages/platform/src/macos/current-private-file.mjs",
      "packages/platform/src/macos/watcher-poll-lane.mjs",
      "packages/platform/src/macos/grok-build-runner.mjs",
      "packages/platform/src/macos/grok-build-read-receipt-enhancer.mjs",
      "packages/platform/src/windows/index.mjs",
      "packages/platform/src/windows/runner.mjs",
    ];
    const forbidden = [
      /\bwriteFile(?:Sync)?\b/u,
      /\bappendFile(?:Sync)?\b/u,
      /\bcreateWriteStream\b/u,
      /\bwrite_text\b/u,
      /\bwrite_bytes\b/u,
      /\bDatabaseSync\b/u,
      /\bnode:sqlite\b/u,
      /\blocalStorage\b/u,
      /\bindexedDB\b/u,
    ];
    for (const relative of sources) {
      const text = readRepoFile(relative);
      for (const pattern of forbidden) {
        expect(text, `${relative} matched forbidden persistence pattern ${pattern}`).not.toMatch(pattern);
      }
    }
    for (const relative of ["apps/desktop/src/App.tsx", "apps/desktop/src-tauri/src/lib.rs"]) {
      const text = readRepoFile(relative);
      expect(text, `${relative} must not access localStorage or retired stats`).not.toMatch(
        /\blocalStorage\b|codingLightsCodingStats|coding_stats_state/u,
      );
    }
  });

  it("never collects process argv or opens SQLite inside jump resolution or process brokers", () => {
    const argvFreeSources = [
      "packages/daemon/src/jump.ts",
      "packages/daemon/src/adapters/terminal.ts",
      "packages/platform/src/macos/process-snapshot-broker.mjs",
      "packages/platform/src/macos/grok-build-runner.mjs",
      "packages/platform/src/macos/claude-watcher.mjs",
      "packages/platform/src/macos/antigravity-watcher.mjs",
      "adapters/codex-desktop/src/watcher.ts",
      "packages/platform/src/windows/runner.mjs",
      "packages/platform/src/windows/index.mjs",
    ];
    for (const relative of argvFreeSources) {
      const text = readRepoFile(relative);
      expect(text, `${relative} must not read process command lines`).not.toMatch(/command=|\bcommandLine\b|\bCommandLine\b/u);
    }
    const jumpSource = ["jump", "adapters/terminal", "adapters/claude", "adapters/codex", "adapters/grok-build", "adapters/antigravity"]
      .map(file => readRepoFile("packages/daemon/src/" + file + ".ts")).join("\n");
    expect(jumpSource).not.toMatch(/\/usr\/bin\/osascript|System Events|\/usr\/bin\/open|node:sqlite|sqlite-snapshot/u);
  });

  it("serves in-memory health, retires /events with 410, and enforces bounded payload limits", async () => {
    const token = "t".repeat(43);
    const app = await buildDaemonApp({ accessToken: token });
    const headers = { authorization: `Bearer ${token}`, host: "127.0.0.1" };
    try {
      const health = await app.inject({ url: "/health", headers });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toMatchObject({ ok: true, status: "running", data: { state_store: "memory" } });

      const retiredEvents = await app.inject({ url: "/events", headers });
      expect(retiredEvents.statusCode).toBe(410);

      const oversized = await app.inject({
        method: "POST",
        url: "/event",
        headers: { ...headers, "content-type": "application/json" },
        payload: JSON.stringify({
          project_id: "p",
          task_id: "t",
          agent: "claude-code",
          status: "running",
          source: "claude_code_user_prompt_submit_hook",
          message: "x".repeat(70 * 1024),
        }),
      });
      expect(oversized.statusCode).toBe(413);
    } finally {
      await app.close();
    }
  });
});
