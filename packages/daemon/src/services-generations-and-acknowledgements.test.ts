import { describe, expect, it, vi } from "vitest";
import {
  useDaemonServiceTestLifecycle,
  codexEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

describe("daemon task generations, CAS retirement, and acknowledgements", () => {
  const {
    makeTempDir, setTaskObservedAtForTests, stateStoreMetricsForTests, getProjects, processEvent,
    acknowledgeCurrentTask, currentTaskGeneration,
  } = useDaemonServiceTestLifecycle();

  it("keeps every heartbeat and state change in bounded memory only", () => {
    const projectPath = makeTempDir("sampled-heartbeat-project-");
    const refreshedProjectPath = makeTempDir("refreshed-heartbeat-project-");
    const payload = codexEvent({
      project_id: "sampled-heartbeat-project",
      project_name: "Sampled Heartbeat Project",
      task_id: "sampled-heartbeat-task",
      message: "Codex 正在运行",
      cwd: projectPath,
    });

    const first = processEvent(payload);
    expect(first.data?.state_changed).toBe(true);
    const stateBeforeRepeatedHeartbeat = stateStoreMetricsForTests();
    const repeated = processEvent({ ...payload, timestamp: new Date().toISOString() });
    const stateAfterRepeatedHeartbeat = stateStoreMetricsForTests();
    expect(setTaskObservedAtForTests(
      payload.project_id,
      payload.task_id,
      payload.agent,
      Date.now() - 60 * 60 * 1000,
    )).toBe(true);
    const stateBeforeOldHeartbeat = stateStoreMetricsForTests();
    const refreshedHeartbeat = processEvent({ ...payload, timestamp: new Date().toISOString() });
    const stateAfterOldHeartbeat = stateStoreMetricsForTests();
    const metadataRefresh = processEvent({
      ...payload,
      cwd: refreshedProjectPath,
      terminal_tty: "/dev/ttys777",
      timestamp: new Date().toISOString(),
    });
    expect(repeated.data?.state_changed).toBe(false);
    expect(stateAfterRepeatedHeartbeat).toEqual(stateBeforeRepeatedHeartbeat);
    expect(refreshedHeartbeat.data?.state_changed).toBe(true);
    expect(stateAfterOldHeartbeat).toEqual(stateBeforeOldHeartbeat);
    expect(metadataRefresh.data?.state_changed).toBe(true);
    const refreshedTask = getProjects().data
      ?.find((project) => project.project_id === payload.project_id)
      ?.tasks.find((task) => task.task_id === payload.task_id);
    expect(refreshedTask?.cwd).toBe(refreshedProjectPath);
    expect(refreshedTask?.terminal_tty).toBe("ttys777");

    const transitioned = processEvent({ ...payload, status: "waiting_confirm", message: "任务完成，等待确认" });
    const repeatedTransition = processEvent({ ...payload, status: "waiting_confirm", message: "任务完成，等待确认" });
    const idle = processEvent({ ...payload, status: "idle", message: "Codex 空闲" });
    const resumed = processEvent(payload);
    expect(transitioned.data?.state_changed).toBe(true);
    expect(repeatedTransition.data?.state_changed).toBe(false);
    expect(idle.data?.state_changed).toBe(true);
    expect(resumed.data?.state_changed).toBe(true);

    const hookPayload = {
      ...payload,
      project_id: "unsampled-hook-project",
      project_name: "Unsampled Hook Project",
      task_id: "unsampled-hook-task",
      agent: "claude-code",
      source: "claude_code_user_prompt_submit_hook",
    };
    const firstHook = processEvent(hookPayload);
    const secondHook = processEvent(hookPayload);
    expect(firstHook.data?.state_changed).toBe(true);
    expect(secondHook.data?.state_changed).toBe(false);
  });

  it("keeps generations stable for heartbeats and rejects stale watcher retirement", () => {
    const common = {
      project_id: "generation-race-project",
      project_name: "Generation Race Project",
      task_id: "generation-race-task",
      agent: "codex-desktop",
      cwd: makeTempDir("generation-race-project-"),
      platform: "macos" as const,
      source: "codex-desktop-adapter",
    };
    const running = {
      ...common,
      status: "running",
      message: "Codex 正在运行",
    };

    expect(processEvent(running).ok).toBe(true);
    const firstGeneration = getProjects().data?.[0]?.tasks[0]?.generation;
    expect(firstGeneration).toMatch(/^[0-9a-f]{32}$/u);

    expect(processEvent({
      ...running,
      timestamp: "2026-08-03T00:00:00.000Z",
    }).data?.state_changed).toBe(false);
    expect(getProjects().data?.[0]?.tasks[0]?.generation).toBe(firstGeneration);

    const metadataHeartbeat = {
      ...running,
      terminal_tty: "ttys077",
    };
    expect(processEvent(metadataHeartbeat).data?.state_changed).toBe(true);
    const metadataGeneration = getProjects().data?.[0]?.tasks[0]?.generation;
    expect(metadataGeneration).toMatch(/^[0-9a-f]{32}$/u);
    expect(metadataGeneration).not.toBe(firstGeneration);
    expect(processEvent(metadataHeartbeat).data?.state_changed).toBe(false);
    expect(getProjects().data?.[0]?.tasks[0]?.generation).toBe(metadataGeneration);

    expect(processEvent({
      ...common,
      status: "waiting_confirm",
      message: "Codex 完成，等待确认",
    }).ok).toBe(true);
    const nextGeneration = getProjects().data?.[0]?.tasks[0]?.generation;
    expect(nextGeneration).toMatch(/^[0-9a-f]{32}$/u);
    expect(nextGeneration).not.toBe(firstGeneration);

    expect(processEvent({
      ...common,
      status: "inactive",
      expected_generation: firstGeneration,
    })).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect(getProjects().data?.[0]?.tasks[0]).toMatchObject({
      task_id: common.task_id,
      current_status: "waiting_confirm",
      generation: nextGeneration,
    });

    expect(processEvent({
      ...common,
      status: "inactive",
    })).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect(stateStoreMetricsForTests().tasks).toBe(1);

    const retired = processEvent({
      ...common,
      status: "inactive",
      expected_generation: nextGeneration,
    });
    expect(retired.ok).toBe(true);
    expect(retired.data?.state_changed).toBe(true);
    expect(stateStoreMetricsForTests().tasks).toBe(0);

    const alreadyAbsent = processEvent({
      ...common,
      status: "inactive",
      expected_generation: nextGeneration,
    });
    expect(alreadyAbsent.ok).toBe(true);
    expect(alreadyAbsent.data?.state_changed).toBe(false);
  });

  it("changes generation when task ownership changes and rejects the old owner", () => {
    const common = {
      project_id: "generation-owner-project",
      project_name: "Generation Owner Project",
      task_id: "generation-owner-task",
      agent: "grok-build",
      status: "running",
      message: "Grok Build Agent 正在运行",
      cwd: makeTempDir("generation-owner-project-"),
      platform: "macos" as const,
    };
    processEvent({
      ...common,
      source: "grok_build_macos_watcher",
    });
    const watcherGeneration = currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    );

    processEvent({
      ...common,
      source: "grok_build_hook_activity",
    });
    const hookGeneration = currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    );
    expect(hookGeneration).not.toBe(watcherGeneration);
    expect(getProjects().data?.[0]?.tasks[0]?.source).toBe(
      "grok_build_hook_activity",
    );

    expect(processEvent({
      ...common,
      status: "inactive",
      source: "grok_build_macos_watcher",
      expected_generation: watcherGeneration,
    })).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect(currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    )).toBe(hookGeneration);
  });

  it("does not let a stale watcher inactive clear a newer acknowledgement", () => {
    const completionId = "9".repeat(64);
    const common = {
      project_id: "generation-ack-project",
      project_name: "Generation Ack Project",
      task_id: "generation-ack-task",
      agent: "codex-desktop",
      cwd: makeTempDir("generation-ack-project-"),
      platform: "macos" as const,
    };
    processEvent({
      ...common,
      status: "waiting_confirm",
      message: "Codex 完成，等待确认",
      source: "codex_desktop_unread",
      completion_id: completionId,
    });
    const taskGeneration = getProjects().data?.[0]?.tasks[0]?.generation;
    expect(taskGeneration).toMatch(/^[0-9a-f]{32}$/u);

    acknowledgeCurrentTask({
      ...common,
      message: "Codex 完成，已查看",
      completion_id: completionId,
    });
    const acknowledgement = getProjects().acknowledged_completions[0];
    expect(acknowledgement).toMatchObject({
      project_id: common.project_id,
      task_id: common.task_id,
      completion_id: completionId,
    });
    expect(acknowledgement?.generation).toMatch(/^[0-9a-f]{32}$/u);
    expect(acknowledgement?.generation).not.toBe(taskGeneration);

    expect(processEvent({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
      expected_generation: taskGeneration,
    })).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect(stateStoreMetricsForTests()).toMatchObject({
      tasks: 0,
      acknowledgements: 1,
    });
    expect(getProjects().acknowledged_completions[0]?.generation).toBe(
      acknowledgement?.generation,
    );

    expect(processEvent({
      ...common,
      status: "confirmed",
      message: "Codex 完成，已查看",
      source: "ui_user_ack",
      expected_generation: taskGeneration,
      completion_id: completionId,
    })).toEqual({
      ok: false,
      error: "Stale acknowledgement",
      code: "stale_acknowledgement",
    });
    expect(getProjects().acknowledged_completions[0]?.generation).toBe(
      acknowledgement?.generation,
    );

    const sourceCleared = processEvent({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
      expected_generation: acknowledgement?.generation,
    });
    expect(sourceCleared.ok).toBe(true);
    expect(sourceCleared.data?.state_changed).toBe(true);
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);

    const alreadyAbsent = processEvent({
      ...common,
      status: "inactive",
      source: "codex-desktop-adapter",
      expected_generation: acknowledgement?.generation,
    });
    expect(alreadyAbsent.ok).toBe(true);
    expect(alreadyAbsent.data?.state_changed).toBe(false);
  });

  it.each(["waiting_approval", "waiting_input", "needs_attention", "permission_required", "failed"])(
    "a view receipt cannot dismiss %s even if the generation matches", status => {
      const task = { project_id: "receipt", task_id: "pending", agent: "claude-code", platform: "macos" as const };
      expect(processEvent({ ...task, status }).ok).toBe(true);
      const before = getProjects().data?.[0]?.tasks[0];
      expect(before?.current_status).toBe(status);
      expect(acknowledgeCurrentTask(task)).toEqual({
        ok: false,
        error: "Stale acknowledgement",
        code: "stale_acknowledgement",
      });
      expect(getProjects().data?.[0]?.tasks[0]).toEqual(before);
      expect(getProjects().acknowledged_completions).toEqual([]);
    },
  );

  it("rejects the retired Claude MessageDisplay acknowledgement source", () => {
    const common = {
      project_id: "ack-owner-generation-project",
      project_name: "Ack Owner Generation Project",
      task_id: "ack-owner-generation-task",
      agent: "claude-code",
      cwd: makeTempDir("ack-owner-generation-project-"),
      platform: "macos" as const,
    };
    expect(processEvent({
      ...common,
      status: "waiting_confirm",
      source: "claude_code_stop_hook",
    }).ok).toBe(true);
    expect(acknowledgeCurrentTask(common).ok).toBe(true);
    const uiAcknowledgement = getProjects().acknowledged_completions[0];
    expect(uiAcknowledgement).toMatchObject({
      source: "ui_user_ack",
      generation: expect.stringMatching(/^[0-9a-f]{32}$/u),
    });

    const retiredAcknowledgement = processEvent({
      ...common,
      project_name: "Renamed Ack Project",
      cwd: makeTempDir("renamed-ack-project-"),
      terminal_tty: "ttys999",
      status: "confirmed",
      source: "claude_code_visible_ack_hook",
    });
    expect(retiredAcknowledgement).toEqual({
      ok: false,
      error: "Invalid acknowledgement source",
    });
    expect(getProjects().acknowledged_completions).toEqual([uiAcknowledgement]);
  });

  it("normalizes an omitted acknowledgement platform before snapshot and CAS", () => {
    const common = {
      project_id: "ack-default-platform-project",
      project_name: "Ack Default Platform Project",
      task_id: "ack-default-platform-task",
      agent: "claude-code",
      cwd: makeTempDir("ack-default-platform-project-"),
    };
    expect(processEvent({
      ...common,
      status: "waiting_confirm",
      source: "claude_code_stop_hook",
    }).ok).toBe(true);
    expect(acknowledgeCurrentTask(common).ok).toBe(true);
    const acknowledgement = getProjects().acknowledged_completions[0];
    expect(acknowledgement).toMatchObject({
      source: "ui_user_ack",
      platform: process.platform === "win32" ? "windows" : "macos",
      generation: expect.stringMatching(/^[0-9a-f]{32}$/u),
    });

    expect(processEvent({
      ...common,
      status: "inactive",
      source: process.platform === "win32" ? "windows_platform_watcher" : "claude_code_watcher",
      expected_generation: acknowledgement?.generation,
    }).ok).toBe(true);
    expect(getProjects().acknowledged_completions).toEqual([]);
  });

  it("rejects cross-agent, cross-platform, and cross-project retirement", () => {
    const common = grokBuildEvent({
      project_id: "retirement-context-project",
      project_name: "Retirement Context Project",
      task_id: "retirement-context-task",
      status: "waiting_input",
      source: "grok_build_hook_attention",
    });
    expect(processEvent(common).ok).toBe(true);
    const generation = currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    );

    expect(processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_session_end_hook",
    })).toEqual({
      ok: false,
      error: "Invalid event source context",
    });
    expect(processEvent({
      ...common,
      status: "inactive",
      source: "windows_platform_watcher",
      platform: "windows",
      expected_generation: generation,
    })).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect(processEvent({
      ...common,
      project_id: "retirement-context-other-project",
      status: "inactive",
      source: "grok_build_macos_watcher",
      expected_generation: generation,
    })).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect(currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    )).toBe(generation);
  });

  it("rejects a terminal view if another conversation took the same tab after observation", () => {
    const target = {
      project_id: "previous-project", task_id: "previous-task", agent: "claude-code", platform: "macos" as const,
    };
    const tty = "ttys015";
    expect(processEvent({...target, terminal_tty: tty, status: "completed", source: "claude_code_stop_hook"}).ok).toBe(true);
    const generation = currentTaskGeneration(target.project_id, target.task_id, target.agent);
    const view = {...target, source: "ui_user_ack", status: "confirmed", expected_generation: generation};
    const other = {agent: "grok-build", platform: "macos" as const, project_id: "other-project",
      task_id: "grok-build-hook-other", terminal_tty: tty};
    expect(processEvent({...other, status: "running", source: "grok_build_hook_user_prompt_submit"}).ok).toBe(true);
    expect(processEvent(view)).toEqual({
      ok: false,
      error: "Stale acknowledgement",
      code: "stale_acknowledgement",
    });
    expect(currentTaskGeneration(target.project_id, target.task_id, target.agent)).toBe(generation);
    expect(processEvent({...other, status: "inactive", source: "grok_build_hook_session_end"}).ok).toBe(true);
    expect(processEvent(view).ok).toBe(true);
  });

  it("exposes and conditionally retires a Claude acknowledgement without completion history", () => {
    const common = {
      project_id: "claude-generation-ack-project",
      project_name: "Claude Generation Ack Project",
      task_id: "claude-generation-ack-task",
      agent: "claude-code",
      cwd: makeTempDir("claude-generation-ack-project-"),
      terminal_tty: "ttys088",
      platform: "macos" as const,
    };
    processEvent({
      ...common,
      status: "waiting_confirm",
      source: "claude_code_stop_hook",
    });
    const taskGeneration = currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    );
    acknowledgeCurrentTask({
      ...common,
    });

    const acknowledgement = getProjects().acknowledged_completions[0];
    expect(acknowledgement).toMatchObject({
      project_id: common.project_id,
      task_id: common.task_id,
      agent: common.agent,
      platform: common.platform,
    });
    expect(acknowledgement?.completion_id).toBeUndefined();
    expect(Number.isFinite(Date.parse(acknowledgement!.updated_at))).toBe(true);
    expect(acknowledgement?.generation).toMatch(/^[0-9a-f]{32}$/u);
    expect(Object.keys(acknowledgement ?? {}).sort()).toEqual([
      "agent",
      "completion_id",
      "generation",
      "platform",
      "project_id",
      "source",
      "task_id",
      "updated_at",
    ]);

    expect(processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_watcher",
      expected_generation: taskGeneration,
    })).toEqual({
      ok: false,
      error: "Stale watcher reconciliation",
      code: "stale_generation",
    });
    expect(stateStoreMetricsForTests().acknowledgements).toBe(1);

    const cleared = processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_watcher",
      expected_generation: acknowledgement?.generation,
    });
    expect(cleared.ok).toBe(true);
    expect(cleared.data?.state_changed).toBe(true);
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);
  });

  it("keeps generation-free SessionEnd retirement inside its exact owner scope", () => {
    const common = {
      project_id: "session-end-generation-project",
      project_name: "Session End Generation Project",
      task_id: "session-end-generation-task",
      agent: "claude-code",
      cwd: makeTempDir("session-end-generation-project-"),
      platform: "macos" as const,
    };
    expect(processEvent({
      ...common,
      status: "running",
      source: "claude_code_user_prompt_submit_hook",
    }).ok).toBe(true);
    expect(processEvent({
      ...common,
      project_id: "session-end-wrong-project",
      status: "inactive",
      source: "claude_code_session_end_hook",
    })).toEqual({
      ok: false,
      error: "Stale authoritative termination",
      code: "stale_authoritative_termination",
    });
    expect(processEvent({
      ...common,
      platform: "windows",
      status: "inactive",
      source: "claude_code_session_end_hook",
    })).toEqual({
      ok: false,
      error: "Stale authoritative termination",
      code: "stale_authoritative_termination",
    });
    expect(stateStoreMetricsForTests().tasks).toBe(1);
    expect(processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_session_end_hook",
    }).ok).toBe(true);
    expect(stateStoreMetricsForTests().tasks).toBe(0);

    const claudeProcess = {
      ...common,
      task_id: `claude-cli-process-101-${"a".repeat(32)}`,
      status: "idle",
      source: "claude_code_watcher",
      terminal_tty: "ttys101",
    };
    expect(processEvent(claudeProcess).ok).toBe(true);
    expect(processEvent({
      ...claudeProcess,
      status: "inactive",
      source: "claude_code_session_end_hook",
    })).toEqual({
      ok: false,
      error: "Stale authoritative termination",
      code: "stale_authoritative_termination",
    });
    const claudeProcessGeneration = currentTaskGeneration(
      claudeProcess.project_id,
      claudeProcess.task_id,
      claudeProcess.agent,
    );
    expect(processEvent({
      ...claudeProcess,
      status: "inactive",
      expected_generation: claudeProcessGeneration,
    }).ok).toBe(true);

    const acknowledged = {
      ...common,
      task_id: "session-end-ack-task",
    };
    expect(processEvent({
      ...acknowledged,
      status: "waiting_input",
      source: "claude_code_notification_hook",
    }).ok).toBe(true);
    acknowledgeCurrentTask(acknowledged);
    const acknowledgementGeneration =
      getProjects().acknowledged_completions[0]?.generation;
    expect(processEvent({
      ...acknowledged,
      platform: "windows",
      status: "inactive",
      source: "claude_code_session_end_hook",
    })).toEqual({
      ok: false,
      error: "Stale authoritative termination",
      code: "stale_authoritative_termination",
    });
    expect(getProjects().acknowledged_completions[0]?.generation).toBe(
      acknowledgementGeneration,
    );
    expect(processEvent({
      ...acknowledged,
      status: "inactive",
      source: "claude_code_session_end_hook",
    }).ok).toBe(true);
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);

    const cursor = {
      ...common,
      project_id: "cursor-session-end-generation-project",
      project_name: "Grok Build Session End Generation Project",
      task_id: "grok-build-hook-session-end-generation-task",
      agent: "grok-build",
    };
    expect(processEvent({
      ...cursor,
      status: "running",
      source: "grok_build_hook_user_prompt_submit",
    }).ok).toBe(true);
    expect(processEvent({
      ...cursor,
      status: "inactive",
      source: "grok_build_hook_session_end",
    }).ok).toBe(true);
    expect(stateStoreMetricsForTests().tasks).toBe(0);

    const cursorProcess = {
      ...cursor,
      task_id: `grok-build-macos-process-202-${"b".repeat(32)}`,
      status: "idle",
      source: "grok_build_macos_watcher",
    };
    expect(processEvent(cursorProcess).ok).toBe(true);
    expect(processEvent({
      ...cursorProcess,
      status: "inactive",
      source: "grok_build_hook_session_end",
    })).toEqual({
      ok: false,
      error: "Stale authoritative termination",
      code: "stale_authoritative_termination",
    });
    expect(currentTaskGeneration(
      cursorProcess.project_id,
      cursorProcess.task_id,
      cursorProcess.agent,
    )).toMatch(/^[0-9a-f]{32}$/u);
  });

  it("suppresses repeated source-less snapshots as a service-level safety fallback", () => {
    const projectPath = makeTempDir("source-less-heartbeat-project-");
    const payload = {
      project_id: "source-less-heartbeat-project",
      project_name: "Source-less Heartbeat Project",
      task_id: "source-less-heartbeat-task",
      agent: "codex-desktop",
      status: "running",
      message: "Codex 正在运行",
      cwd: projectPath,
      platform: "macos" as const,
    };

    const first = processEvent(payload);
    const stateBeforeRepeated = stateStoreMetricsForTests();
    const repeated = processEvent(payload);
    const stateAfterRepeated = stateStoreMetricsForTests();
    expect(first.data?.state_changed).toBe(true);
    expect(repeated.data?.state_changed).toBe(false);
    expect(stateAfterRepeated).toEqual(stateBeforeRepeated);
  });

  it("retains only the latest current state when sources alternate", () => {
    const projectPath = makeTempDir("cross-source-sampling-project-");
    const common = {
      project_id: "cross-source-sampling-project",
      project_name: "Cross Source Sampling Project",
      task_id: "cross-source-sampling-task",
      agent: "codex-desktop",
      cwd: projectPath,
      platform: "macos" as const,
    };
    const first = processEvent({
      ...common,
      status: "running",
      message: "Codex 正在运行",
      source: "codex-desktop-adapter",
    });
    const attention = processEvent({
      ...common,
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      source: "codex_desktop_unread",
    });
    const repeatedAttention = processEvent({
      ...common,
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      source: "codex_desktop_unread",
    });
    const resumed = processEvent({
      ...common,
      status: "running",
      message: "Codex 正在运行",
      source: "codex-desktop-adapter",
    });

    expect(first.data?.state_changed).toBe(true);
    expect(attention.data?.state_changed).toBe(true);
    expect(repeatedAttention.data?.state_changed).toBe(false);
    expect(resumed.data?.state_changed).toBe(true);
    const currentTask = getProjects().data
      ?.find((project) => project.project_id === common.project_id)
      ?.tasks.find((task) => task.task_id === common.task_id);
    expect(currentTask?.current_status).toBe("running");
  });

  it("retires acknowledged task state with one bounded current-source suppression", () => {
    const projectPath = makeTempDir("repeated-codex-ack-project-");
    const completionId = "1".repeat(64);
    const common = {
      project_id: "repeated-codex-ack-project",
      project_name: "Repeated Codex Ack Project",
      task_id: "repeated-codex-ack-thread",
      agent: "codex-desktop",
      cwd: projectPath,
      platform: "macos" as const,
    };

    processEvent({
      ...common,
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      completion_id: completionId,
    });
    const taskGeneration = currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    );
    const acknowledgement = acknowledgeCurrentTask({
      ...common,
      message: "任务完成，已查看",
      completion_id: completionId,
    });
    const stateBeforeRepeatedAck = stateStoreMetricsForTests();
    const repeatedAcknowledgement = processEvent({
      ...common,
      status: "confirmed",
      message: "任务完成，已查看",
      source: "ui_user_ack",
      expected_generation: taskGeneration,
      completion_id: completionId,
    });
    const stateAfterRepeatedAck = stateStoreMetricsForTests();

    expect(acknowledgement.data?.state_changed).toBe(true);
    expect(repeatedAcknowledgement).toEqual({
      ok: false,
      error: "Stale acknowledgement",
      code: "stale_acknowledgement",
    });
    expect(stateAfterRepeatedAck).toEqual(stateBeforeRepeatedAck);
    expect(stateAfterRepeatedAck.tasks).toBe(0);
    expect(stateAfterRepeatedAck.projects).toBe(0);
    expect(stateAfterRepeatedAck.acknowledgements).toBe(1);
  });

  it("suppresses one acknowledged current completion until its source lifecycle changes", () => {
    const projectPath = makeTempDir("current-acknowledgement-project-");
    const baseTime = Date.parse("2026-07-29T00:00:00.000Z");
    const completionId = "d".repeat(64);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseTime);
      const common = {
        project_id: "current-acknowledgement-project",
        project_name: "Current Acknowledgement Project",
        task_id: "current-acknowledgement-task",
        agent: "codex-desktop",
        cwd: projectPath,
        platform: "macos" as const,
      };
      processEvent({
        ...common,
        status: "waiting_confirm",
        message: "任务完成，等待确认",
        timestamp: new Date(baseTime - 60_000).toISOString(),
        completion_id: completionId,
      });
      acknowledgeCurrentTask({
        ...common,
        message: "任务完成，已查看",
        completion_id: completionId,
      });
      expect(stateStoreMetricsForTests()).toMatchObject({
        projects: 0,
        tasks: 0,
        acknowledgements: 1,
      });

      vi.setSystemTime(baseTime + 30 * 24 * 60 * 60 * 1000);
      const staleReplay = processEvent({
        ...common,
        status: "waiting_confirm",
        message: "同一仍未读完成状态的重复上报",
        source: "codex_desktop_unread",
        completion_id: completionId,
      });
      expect(staleReplay.data?.state_changed).toBe(false);
      expect(stateStoreMetricsForTests()).toMatchObject({
        projects: 0,
        tasks: 0,
        acknowledgements: 1,
      });
      expect(getProjects().acknowledged_completions).toHaveLength(1);
      expect(getProjects().acknowledged_completions[0]).toMatchObject({
        project_id: common.project_id,
        task_id: common.task_id,
        agent: common.agent,
        completion_id: completionId,
      });
      expect(getProjects().acknowledged_completions[0]?.generation).toMatch(
        /^[0-9a-f]{32}$/u,
      );

      const sourceCleared = processEvent({
        ...common,
        status: "idle",
        source: "codex-desktop-adapter",
      });
      expect(sourceCleared.data?.state_changed).toBe(true);
      expect(stateStoreMetricsForTests().acknowledgements).toBe(0);
      expect(getProjects().acknowledged_completions).toEqual([]);

      const nextUnreadLifecycle = processEvent({
        ...common,
        status: "waiting_confirm",
        message: "来源清除后出现的新未读周期",
        source: "codex_desktop_unread",
        completion_id: completionId,
      });
      expect(nextUnreadLifecycle.data?.state_changed).toBe(true);
      expect(getProjects().data?.[0]?.current_status).toBe("waiting_confirm");

      processEvent({
        ...common,
        status: "inactive",
        source: "codex-desktop-adapter",
        expected_generation: currentTaskGeneration(
          common.project_id,
          common.task_id,
          common.agent,
        ),
      });
      expect(stateStoreMetricsForTests()).toMatchObject({
        projects: 0,
        tasks: 0,
        acknowledgements: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps current acknowledgement suppression independent of wall-clock movement", () => {
    const common = {
      project_id: "invalid-acknowledgement-clock-project",
      project_name: "Invalid Acknowledgement Clock Project",
      task_id: "invalid-acknowledgement-clock-task",
      agent: "codex-desktop",
      platform: "macos" as const,
    };
    const completionId = "e".repeat(64);
    const baseTime = Date.parse("2026-07-29T01:00:00.000Z");

    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseTime);
      processEvent({
        ...common,
        status: "waiting_confirm",
        source: "codex_desktop_unread",
        completion_id: completionId,
      });
      acknowledgeCurrentTask({
        ...common,
        completion_id: completionId,
      });
      expect(stateStoreMetricsForTests().acknowledgements).toBe(1);

      vi.setSystemTime(baseTime - 1);
      expect(getProjects().acknowledged_completions).toHaveLength(1);
      expect(getProjects().acknowledged_completions[0]).toMatchObject({
        project_id: common.project_id,
        task_id: common.task_id,
        agent: common.agent,
        completion_id: completionId,
      });
      expect(getProjects().acknowledged_completions[0]?.generation).toMatch(
        /^[0-9a-f]{32}$/u,
      );
      expect(stateStoreMetricsForTests().acknowledgements).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
