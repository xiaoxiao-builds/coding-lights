import { describe, expect, it, vi } from "vitest";
import { type PostEventPayload } from "@coding-lights/shared";
import { CURRENT_GROK_BUILD_WORKSPACE_LIVENESS_TIMEOUT_MS as currentGrokBuildWorkspaceLivenessTimeoutMs,
  CURRENT_STATE_WATCHER_LEASE_TIMEOUT_MS as currentStateWatcherLeaseTimeoutMs } from "./services.js";
import {
  useDaemonServiceTestLifecycle,
  codexEvent,
  grokBuildEvent,
  claudeEvent,
} from "./__tests__/event-factory.js";

describe("daemon watcher leases, staleness release, and capacity bounds", () => {
  const {
    makeTempDir, setTaskObservedAtForTests, stateStoreMetricsForTests, taskTimingForTests, getProjects,
    processEvent, restart, acknowledgeCurrentTask, currentTaskGeneration,
  } = useDaemonServiceTestLifecycle();

  it("retains stale green state only while its in-memory watcher lease is healthy", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const nowMs = Date.parse("2026-07-30T04:00:00.000Z");
      vi.setSystemTime(nowMs);
      const projectPath = makeTempDir("transition-only-idle-project-");
      const payload = grokBuildEvent({
        project_id: "transition-only-idle-project",
        project_name: "Transition-only Idle Project",
        task_id: "transition-only-idle-task",
        status: "idle",
        message: "Grok Build Agent 空闲",
        cwd: projectPath,
        source: "grok_build_macos_watcher",
      });

      processEvent(payload);
      const updatedAtBeforeLease = getProjects().data
        ?.find((project) => project.project_id === payload.project_id)
        ?.tasks[0]?.updated_at;
      expect(setTaskObservedAtForTests(
        payload.project_id,
        payload.task_id,
        payload.agent,
        nowMs - 24 * 60 * 60 * 1000,
      )).toBe(true);
      const timingBeforeLease = taskTimingForTests(
        payload.project_id,
        payload.task_id,
        payload.agent,
      );

      expect(getProjects({ watcherLease: "grok-build-macos" }).data
        ?.some((project) => project.project_id === payload.project_id)).toBe(true);
      expect(stateStoreMetricsForTests().watcherLeases).toBe(1);
      expect(taskTimingForTests(
        payload.project_id,
        payload.task_id,
        payload.agent,
      )).toEqual(timingBeforeLease);
      expect(getProjects().data
        ?.find((project) => project.project_id === payload.project_id)
        ?.tasks[0]?.updated_at).toBe(updatedAtBeforeLease);

      vi.setSystemTime(nowMs + currentStateWatcherLeaseTimeoutMs);
      expect(getProjects().data
        ?.some((project) => project.project_id === payload.project_id)).toBe(true);

      vi.setSystemTime(nowMs + currentStateWatcherLeaseTimeoutMs + 1);
      expect(getProjects().data
        ?.some((project) => project.project_id === payload.project_id)).toBe(false);
      expect(stateStoreMetricsForTests()).toMatchObject({
        projects: 0,
        tasks: 0,
        watcherLeases: 0,
      });

      processEvent(payload);
      expect(getProjects().data
        ?.find((project) => project.project_id === payload.project_id)
        ?.tasks[0]?.current_status).toBe("idle");
      processEvent({
        ...payload,
        status: "inactive",
        expected_generation: currentTaskGeneration(
          payload.project_id,
          payload.task_id,
          payload.agent,
        ),
      });
      expect(getProjects().data
        ?.some((project) => project.project_id === payload.project_id)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires a Grok Build workspace heartbeat without borrowing the process watcher lease", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const nowMs = Date.parse("2026-08-24T09:00:00.000Z");
      vi.setSystemTime(nowMs);
      const projectPath = makeTempDir("grok-build-workspace-project-");
      const payload = grokBuildEvent({
        project_id: "grok-build-workspace-project",
        project_name: "Grok Build Workspace Project",
        task_id: `grok-build-workspace-${"e".repeat(32)}`,
        status: "idle",
        message: "Grok Build 已打开项目",
        cwd: projectPath,
        source: "grok_build_workspace_watcher",
      });

      expect(processEvent(payload).ok).toBe(true);
      expect(processEvent(payload).data?.state_changed).toBe(false);
      expect(getProjects({ watcherLease: "grok-build-macos" }).data
        ?.some((project) => project.project_id === payload.project_id)).toBe(true);

      vi.setSystemTime(nowMs + currentGrokBuildWorkspaceLivenessTimeoutMs + 1);
      const workspaceLease = `grok-build-workspace-${"a".repeat(64)}` as const;
      const expired = getProjects({ watcherLease: workspaceLease });
      expect(expired.data
        ?.some((project) => project.project_id === payload.project_id)).toBe(false);
      expect(expired.watcher_leases).toContain(workspaceLease);
    } finally {
      vi.useRealTimers();
    }
  });

  it("scopes each watcher lease to its owned platform task family", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const nowMs = Date.parse("2026-07-30T05:00:00.000Z");
      vi.setSystemTime(nowMs);
      const cases = [
        {
          watcherLease: "codex-macos" as const,
          agent: "codex-desktop",
          platform: "macos" as const,
          source: "codex-desktop-adapter",
        },
        {
          watcherLease: "grok-build-macos" as const,
          agent: "grok-build",
          platform: "macos" as const,
          source: "grok_build_macos_watcher",
        },
        {
          watcherLease: "claude-macos" as const,
          agent: "claude-code",
          platform: "macos" as const,
          source: "claude_code_watcher",
        },
        {
          watcherLease: "windows" as const,
          agent: "grok-build",
          platform: "windows" as const,
          source: "windows_platform_watcher",
        },
      ];

      for (const [index, current] of cases.entries()) {
        restart();
        const projectId = `watcher-lease-family-${index}`;
        const taskId = `watcher-lease-family-task-${index}`;
        processEvent({
          project_id: projectId,
          project_name: `Watcher Lease Family ${index}`,
          task_id: taskId,
          agent: current.agent,
          status: "idle",
          message: "Tool is present",
          cwd: makeTempDir(`watcher-lease-family-${index}-`),
          terminal_tty: current.agent === "claude-code" ? "ttys007" : "",
          platform: current.platform,
          source: current.source,
        });
        expect(setTaskObservedAtForTests(
          projectId,
          taskId,
          current.agent,
          nowMs - 24 * 60 * 60 * 1000,
        )).toBe(true);
        expect(getProjects({ watcherLease: current.watcherLease }).data
          ?.some((project) => project.project_id === projectId)).toBe(true);
      }

      restart();
      for (const current of cases) {
        getProjects({ watcherLease: current.watcherLease });
      }
      getProjects({ watcherLease: "grok-build-macos" });
      expect(stateStoreMetricsForTests().watcherLeases).toBe(4);
      restart();
      expect(stateStoreMetricsForTests().watcherLeases).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases stale green task state and lets a new event rebuild it", () => {
    const runningPath = makeTempDir("stale-running-project-");
    const completionId = "2".repeat(64);
    const common = {
      project_id: "stale-running-project",
      project_name: "Stale Running Project",
      task_id: "stale-running-task",
      agent: "codex-desktop",
      cwd: runningPath,
      platform: "macos" as const,
    };

    processEvent({
      ...common,
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      completion_id: completionId,
    });
    acknowledgeCurrentTask({
      ...common,
      message: "任务完成，已查看",
      completion_id: completionId,
    });
    processEvent({
      ...common,
      status: "running",
      message: "Codex 正在运行",
      source: "codex-desktop-adapter",
    });

    expect(setTaskObservedAtForTests(
      "stale-running-project",
      "stale-running-task",
      "codex-desktop",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 1,
      tasks: 1,
      acknowledgements: 0,
    });

    const projects = getProjects().data ?? [];
    expect(projects.some((item) => item.project_id === "stale-running-project")).toBe(false);
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 0,
      tasks: 0,
      acknowledgements: 0,
    });

    processEvent({
      ...common,
      status: "running",
      message: "Codex 正在运行",
      source: "codex-desktop-adapter",
    });

    const rebuiltProject = getProjects().data
      ?.find((item) => item.project_id === "stale-running-project");
    expect(rebuiltProject?.current_status).toBe("running");
    expect(rebuiltProject?.tasks).toHaveLength(1);
  });

  it("keeps stale authoritative yellow and red tasks until an explicit transition", () => {
    const projectPath = makeTempDir("stale-yellow-project-");
    const failedProjectPath = makeTempDir("stale-red-project-");

    processEvent(codexEvent({
      project_id: "stale-yellow-project",
      project_name: "Stale Yellow Project",
      task_id: "stale-yellow-task",
      status: "waiting_input",
      message: "Codex 等待输入",
      cwd: projectPath,
      source: "codex_desktop_unread",
    }));
    expect(setTaskObservedAtForTests(
      "stale-yellow-project",
      "stale-yellow-task",
      "codex-desktop",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);
    processEvent(codexEvent({
      project_id: "stale-red-project",
      project_name: "Stale Red Project",
      task_id: "stale-red-task",
      status: "adapter_failed",
      message: "Codex adapter failed",
      cwd: failedProjectPath,
    }));
    expect(setTaskObservedAtForTests(
      "stale-red-project",
      "stale-red-task",
      "codex-desktop",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);

    const project = getProjects().data?.find((item) => item.project_id === "stale-yellow-project");
    const failedProject = getProjects().data?.find((item) => item.project_id === "stale-red-project");
    expect(project?.current_status).toBe("waiting_input");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.current_status).toBe("waiting_input");
    expect(project?.tasks[0]?.current_color).toBe("yellow");
    expect(failedProject?.current_status).toBe("adapter_failed");
    expect(failedProject?.current_color).toBe("red");
    expect(failedProject?.tasks[0]?.current_status).toBe("adapter_failed");
    expect(failedProject?.tasks[0]?.current_color).toBe("red");
  });

  it("rejects a new acknowledgement at capacity without evicting current state", () => {
    const acknowledge = (index: number) => {
      const payload: PostEventPayload = codexEvent({
        project_id: `codex-ack-capacity-${index}`,
        project_name: `Codex Ack Capacity ${index}`,
        task_id: `codex-ack-capacity-thread-${index}`,
        status: "waiting_confirm",
        source: "codex_desktop_unread",
        completion_id: index.toString(16).padStart(64, "0"),
      });
      const observed = processEvent(payload);
      if (!observed.ok) return observed;
      return acknowledgeCurrentTask(payload);
    };
    for (let index = 0; index < 256; index += 1) {
      acknowledge(index);
    }
    const retainedAcknowledgementGeneration = getProjects()
      .acknowledged_completions.find(
        (item) => item.project_id === "codex-ack-capacity-0",
      )?.generation;
    expect(retainedAcknowledgementGeneration).toMatch(/^[0-9a-f]{32}$/u);
    const pending = codexEvent({
      project_id: "codex-ack-capacity-256",
      project_name: "Codex Ack Capacity 256",
      task_id: "codex-ack-capacity-thread-256",
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: (256).toString(16).padStart(64, "0"),
    });
    expect(processEvent(pending).ok).toBe(true);
    const pendingGeneration = currentTaskGeneration(
      pending.project_id,
      pending.task_id,
      pending.agent,
    );
    expect(acknowledge(256)).toEqual({
      ok: false,
      error: "Current acknowledgement capacity reached",
      code: "acknowledgement_capacity_reached",
    });

    const snapshot = getProjects();
    expect(stateStoreMetricsForTests().acknowledgements).toBe(256);
    expect(snapshot.acknowledged_completions).toHaveLength(256);
    expect(snapshot.acknowledged_completions.some(
      (item) => item.project_id === "codex-ack-capacity-0",
    )).toBe(true);
    expect(snapshot.acknowledged_completions.find(
      (item) => item.project_id === "codex-ack-capacity-0",
    )?.generation).toBe(retainedAcknowledgementGeneration);
    expect(snapshot.acknowledged_completions.some(
      (item) => item.project_id === "codex-ack-capacity-256",
    )).toBe(false);
    expect(currentTaskGeneration(
      pending.project_id,
      pending.task_id,
      pending.agent,
    )).toBe(pendingGeneration);
  });

  it("hides superseded project records when a task resolves to a different project id", () => {
    const previousPath = makeTempDir("moved-task-previous-");
    const newPath = makeTempDir("moved-task-new-");

    processEvent({
      project_id: "claude-previous-session",
      project_name: "Claude Previous Session",
      task_id: "shared-claude-session",
      agent: "claude-code",
      status: "running",
      message: "Claude running in superseded project",
      cwd: previousPath,
      platform: "macos",
    });
    processEvent({
      project_id: "real-project",
      project_name: "Real Project",
      task_id: "shared-claude-session",
      agent: "claude-code",
      status: "waiting_input",
      message: "Claude waiting in real project",
      cwd: newPath,
      platform: "macos",
    });

    const projects = getProjects().data ?? [];
    expect(projects.some((project) => project.project_id === "claude-previous-session")).toBe(false);
    const project = projects.find((item) => item.project_id === "real-project");
    expect(project?.current_status).toBe("waiting_input");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks.filter((task) => task.task_id === "shared-claude-session")).toHaveLength(1);
    expect(stateStoreMetricsForTests()).toMatchObject({ projects: 1, tasks: 1 });
  });

  it("keeps task moves bounded and rejects the 257th acknowledgement without eviction", () => {
    const projectPath = makeTempDir("bounded-task-state-");
    const movedTaskId = "bounded-moved-task";
    for (let index = 0; index < 50; index += 1) {
      processEvent(grokBuildEvent({
        project_id: `bounded-move-${index}`,
        project_name: `Bounded Move ${index}`,
        task_id: movedTaskId,
        status: index % 2 === 0 ? "running" : "waiting_confirm",
        cwd: projectPath,
      }));
    }
    const movedProjects = (getProjects().data ?? [])
      .filter((project) => project.project_id.startsWith("bounded-move-"));
    expect(movedProjects).toHaveLength(1);
    expect(movedProjects[0]?.tasks.filter((task) => task.task_id === movedTaskId)).toHaveLength(1);

    const churnProjectId = "bounded-reminder-churn";
    const runChurn = (start: number, count: number) => {
      for (let index = start; index < start + count; index += 1) {
        const taskId = `bounded-reminder-${index}`;
        expect(processEvent(claudeEvent({
          project_id: churnProjectId,
          project_name: "Bounded Reminder Churn",
          task_id: taskId,
          status: "waiting_confirm",
          cwd: projectPath,
          source: "claude_code_stop_hook",
        })).ok).toBe(true);
        expect(acknowledgeCurrentTask({
          project_id: churnProjectId,
          project_name: "Bounded Reminder Churn",
          task_id: taskId,
          agent: "claude-code",
          cwd: projectPath,
          platform: "macos",
        }).ok).toBe(true);
      }
    };
    runChurn(0, 256);

    expect(getProjects().data?.some((project) => project.project_id === churnProjectId)).toBe(false);
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 1,
      tasks: 1,
      acknowledgements: 256,
    });

    const rejectedTaskId = "bounded-reminder-256";
    expect(processEvent(claudeEvent({
      project_id: churnProjectId,
      project_name: "Bounded Reminder Churn",
      task_id: rejectedTaskId,
      status: "waiting_confirm",
      cwd: projectPath,
      source: "claude_code_stop_hook",
    })).ok).toBe(true);
    expect(acknowledgeCurrentTask({
      project_id: churnProjectId,
      project_name: "Bounded Reminder Churn",
      task_id: rejectedTaskId,
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos",
    })).toEqual({
      ok: false,
      error: "Current acknowledgement capacity reached",
      code: "acknowledgement_capacity_reached",
    });

    const rejectedProject = getProjects().data
      ?.find((project) => project.project_id === churnProjectId);
    expect(rejectedProject?.tasks).toHaveLength(1);
    expect(rejectedProject?.tasks[0]?.task_id).toBe(rejectedTaskId);
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 2,
      tasks: 2,
      acknowledgements: 256,
    });
  });

  it("rejects a new current task at capacity without evicting another adapter", () => {
    const projectId = "capacity-existing-project";
    for (let index = 0; index < 256; index += 1) {
      expect(processEvent(grokBuildEvent({
        project_id: projectId,
        project_name: "Capacity Existing Project",
        task_id: `capacity-existing-${index}`,
        source: "grok_build_macos_watcher",
      })).ok).toBe(true);
    }

    expect(processEvent(codexEvent({
      project_id: "capacity-competing-project",
      project_name: "Capacity Competing Project",
      task_id: "capacity-competing-task",
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: "a".repeat(64),
    }))).toEqual({
      ok: false,
      error: "Current task capacity reached",
      code: "task_capacity_reached",
    });

    let existing = getProjects().data?.find((project) => project.project_id === projectId);
    expect(existing?.tasks).toHaveLength(256);
    expect(existing?.tasks.some((task) => task.task_id === "capacity-existing-0")).toBe(true);
    expect(getProjects().data?.some(
      (project) => project.project_id === "capacity-competing-project",
    )).toBe(false);

    expect(processEvent(grokBuildEvent({
      project_id: projectId,
      project_name: "Capacity Existing Project",
      task_id: "capacity-existing-0",
      status: "waiting_input",
      source: "grok_build_macos_watcher",
    })).ok).toBe(true);
    expect(stateStoreMetricsForTests().tasks).toBe(256);

    expect(processEvent(grokBuildEvent({
      project_id: projectId,
      project_name: "Capacity Existing Project",
      task_id: "capacity-existing-1",
      status: "inactive",
      source: "grok_build_macos_watcher",
      expected_generation: currentTaskGeneration(
        projectId,
        "capacity-existing-1",
        "grok-build",
      ),
    })).ok).toBe(true);
    expect(processEvent(codexEvent({
      project_id: "capacity-competing-project",
      project_name: "Capacity Competing Project",
      task_id: "capacity-competing-task",
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: "a".repeat(64),
    })).ok).toBe(true);

    existing = getProjects().data?.find((project) => project.project_id === projectId);
    expect(existing?.tasks).toHaveLength(255);
    expect(existing?.tasks.some((task) => task.task_id === "capacity-existing-1")).toBe(false);
    expect(stateStoreMetricsForTests().tasks).toBe(256);
  });
});
