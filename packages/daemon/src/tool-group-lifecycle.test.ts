import { describe, expect, it } from "vitest";
import {
  QUOTA_RECOVERY_BLUE_TTL_MS,
  QUOTA_RED_MUTE_AFTER_MS,
  type PlatformQuota,
} from "@coding-lights/shared";
import { useTestRuntime } from "./__tests__/event-factory.js";
import { buildDaemonApp } from "./app.js";
import { ToolGroupLifecycleStore } from "./tool-group-lifecycle.js";

const TEST_TOKEN = "T".repeat(48);

function quotaSample(
  platform: PlatformQuota["platform"],
  remainingPercent: number,
  resetAt?: number,
): PlatformQuota {
  return {
    platform,
    status: remainingPercent === 0 ? "quota_blocked" : remainingPercent <= 10 ? "quota_limited" : "normal",
    windows: [{ key: "five_hour", remaining_percent: remainingPercent, ...(resetAt ? { reset_at: resetAt } : {}) }],
  };
}

describe("ToolGroupLifecycleStore", () => {
  it("mutes sustained quota_blocked after 5 minutes and turns blue on recovery", () => {
    let now = 1_000_000;
    const store = new ToolGroupLifecycleStore(() => now);
    const blocked = [quotaSample("claude-code", 0)];

    expect(store.reconcile([], blocked, now)).toEqual([]);

    now += QUOTA_RED_MUTE_AFTER_MS - 1;
    expect(store.reconcile([], blocked, now)).toEqual([]);

    now += 1;
    expect(store.reconcile([], blocked, now)).toEqual([
      { agent: "claude-code", quota_phase: "quota_muted" },
    ]);

    // Recovery turns blue and clears muted state.
    now += 60_000;
    const recovered = [quotaSample("claude-code", 100)];
    expect(store.reconcile([], recovered, now)).toEqual([
      { agent: "claude-code", quota_phase: "quota_recovered" },
    ]);

    // Auto-clears after 30 minutes.
    now += QUOTA_RECOVERY_BLUE_TTL_MS;
    expect(store.reconcile([], recovered, now)).toEqual([]);
  });

  it("clears blue recovery on ack, real activity, or re-exhaustion, and skips false recovery on clear", () => {
    let now = 2_000_000;
    const store = new ToolGroupLifecycleStore(() => now);
    store.reconcile([], [quotaSample("codex-desktop", 0)], now);
    store.clearPlatformQuotaTracking("codex-desktop");
    expect(store.reconcile([], [], now + 1_000)).toEqual([]);

    // Trigger real block -> recovery -> ack_recovery
    store.reconcile([], [quotaSample("antigravity", 0)], now);
    now += 10_000;
    expect(store.reconcile([], [quotaSample("antigravity", 80)], now)).toEqual([
      { agent: "antigravity", quota_phase: "quota_recovered" },
    ]);
    expect(store.ackRecovery("antigravity")).toBe(true);
    expect(store.reconcile([], [quotaSample("antigravity", 80)], now)).toEqual([]);

    // Trigger real block -> recovery -> real running event clears blue
    store.reconcile([], [quotaSample("claude-code", 0)], now);
    now += 10_000;
    expect(store.reconcile([], [quotaSample("claude-code", 100)], now)).toEqual([
      { agent: "claude-code", quota_phase: "quota_recovered" },
    ]);
    expect(store.observeTaskEvent({
      agent: "claude-code",
      taskId: "session-1",
      status: "running",
      isPresence: false,
      now,
    })).toBe(true);
    expect(store.reconcile([], [quotaSample("claude-code", 100)], now)).toEqual([]);
  });

  it("dismisses a tool group while keeping same-PID presence quiet and wakes on relaunch, activity, or quota recovery", () => {
    let now = 3_000_000;
    const store = new ToolGroupLifecycleStore(() => now);
    const blocked = [quotaSample("claude-code", 0)];
    store.reconcile([], blocked, now);
    store.dismiss("claude-code", ["claude-desktop-process-100-aaaa"], blocked, now);

    // Same PID presence stays dismissed.
    expect(store.observeTaskEvent({
      agent: "claude-code",
      taskId: "claude-desktop-process-100-aaaa",
      status: "idle",
      isPresence: true,
      now: now + 15_000,
    })).toBe(false);
    expect(store.isDismissed("claude-code")).toBe(true);

    // Quota recovery wakes dismissed group into blue reminder.
    now += 60_000;
    expect(store.reconcile([], [quotaSample("claude-code", 100)], now)).toEqual([
      { agent: "claude-code", quota_phase: "quota_recovered" },
    ]);
    expect(store.isDismissed("claude-code")).toBe(false);

    // Dismiss again, simulate app quit then relaunch with new PID -> wakes.
    store.dismiss("claude-code", ["claude-desktop-process-100-aaaa"], [], now);
    store.reconcile([], [], now + 5_000);
    expect(store.observeTaskEvent({
      agent: "claude-code",
      taskId: "claude-desktop-process-200-bbbb",
      status: "idle",
      isPresence: true,
      now: now + 10_000,
    })).toBe(true);
    expect(store.isDismissed("claude-code")).toBe(false);
  });
});

describe("daemon tool group dismissal, quota mute/recovery, and Grok Build rate limit upgrade", () => {
  const { runtime, getProjects, processEvent, getGlobalColor } = useTestRuntime();

  it("supports POST /agent-group-action dismiss and ack_recovery and suppresses muted red from global color", async () => {
    const app = await buildDaemonApp({ runtime: runtime(), accessToken: TEST_TOKEN });
    try {
      const headers = { Authorization: `Bearer ${TEST_TOKEN}` };
      const ev = await app.inject({
        method: "POST",
        url: "/event",
        headers,
        payload: {
          project_id: "proj-1",
          project_name: "Demo",
          agent: "grok-build",
          task_id: "grok-build-hook-11111111-1111-1111-1111-111111111111",
          status: "failed",
          source: "grok_build_hook_stop",
          platform: "macos",
        },
      });
      expect(ev.statusCode).toBe(200);
      expect(getGlobalColor()).toBe("red");

      // Upgrade failed Grok Build task to rate_limit_blocked via CAS expected_generation.
      const before = getProjects({ watcherLease: "grok-build-macos" });
      const gen = before.data?.[0]?.tasks[0]?.generation;
      expect(gen).toMatch(/^[0-9a-f]{32}$/u);

      const upgrade = await app.inject({
        method: "POST",
        url: "/event",
        headers,
        payload: {
          project_id: "proj-1",
          task_id: "grok-build-hook-11111111-1111-1111-1111-111111111111",
          agent: "grok-build",
          status: "rate_limit_blocked",
          source: "grok_build_macos_watcher",
          platform: "macos",
          expected_generation: gen,
        },
      });
      expect(upgrade.statusCode).toBe(200);
      expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("rate_limit_blocked");

      // After 5 minutes, rate_limit_blocked mutes and global_color drops back to green.
      const startNow = Date.now();
      runtime().toolGroupLifecycle.setClockForTests(() => startNow + QUOTA_RED_MUTE_AFTER_MS + 1000);
      const mutedSnap = await app.inject({ method: "GET", url: "/projects", headers });
      const mutedBody = mutedSnap.json();
      expect(mutedBody.tool_states).toEqual([{ agent: "grok-build", quota_phase: "quota_muted" }]);
      expect(mutedBody.global_color).toBe("green");

      // Manual dismiss clears the tool group from UI snapshot.
      const dismissRes = await app.inject({
        method: "POST",
        url: "/agent-group-action",
        headers,
        payload: { agent: "grok-build", action: "dismiss" },
      });
      expect(dismissRes.statusCode).toBe(200);
      expect(dismissRes.json().data.state_changed).toBe(true);
      expect(getProjects().data).toEqual([]);

      // Invalid action payload is rejected with 400.
      const badRes = await app.inject({
        method: "POST",
        url: "/agent-group-action",
        headers,
        payload: { agent: "unknown", action: "dismiss" },
      });
      expect(badRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("keeps watcher presence synced after dismiss while hiding the agent from UI snapshot", () => {
    processEvent({
      project_id: "cursor-application-presence",
      project_name: "Grok Build",
      agent: "grok-build",
      task_id: "grok-build-macos-process-42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      status: "idle",
      cwd: "",
      source: "grok_build_macos_watcher",
      client_surface: "desktop",
      platform: "macos",
    });
    expect(getProjects().data?.length).toBe(1);

    const dismissed = runtime().dismissAgentGroup("grok-build");
    expect(dismissed.stateChanged).toBe(true);
    expect(getProjects().data).toEqual([]);
    expect(getProjects({ watcherLease: "grok-build-macos" }).data?.length).toBe(1);

    // Repeating same PID presence heartbeat does not wake dismissed group.
    const heartbeat = processEvent({
      project_id: "cursor-application-presence",
      project_name: "Grok Build",
      agent: "grok-build",
      task_id: "grok-build-macos-process-42-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      status: "idle",
      cwd: "",
      source: "grok_build_macos_watcher",
      client_surface: "desktop",
      platform: "macos",
    });
    expect(heartbeat.ok).toBe(true);
    expect(heartbeat.data?.state_changed).toBe(false);
    expect(getProjects().data).toEqual([]);

    // New real activity wakes the group immediately.
    const active = processEvent({
      project_id: "proj-wake",
      project_name: "Wake",
      agent: "grok-build",
      task_id: "grok-build-hook-22222222-2222-2222-2222-222222222222",
      status: "running",
      source: "grok_build_hook_user_prompt_submit",
      platform: "macos",
    });
    expect(active.ok).toBe(true);
    expect(active.data?.state_changed).toBe(true);
    expect(getProjects().data?.some((p) => p.project_id === "proj-wake")).toBe(true);

    // Ack recovery returns false when not in recovered state.
    expect(runtime().ackAgentGroupRecovery("grok-build").stateChanged).toBe(false);
  });
});
