import { describe, expect, it, vi } from "vitest";
import { RUNNING_STATUSES } from "@coding-lights/shared";
import {
  useDaemonServiceTestLifecycle,
  claudeEvent,
  claudeWatcherEvent,
} from "./__tests__/event-factory.js";

describe("Claude autonomous work and completion semantics", () => {
  const {
    makeTempDir, stateStoreMetricsForTests, getProjects, processEvent, restart, acknowledgeCurrentTask,
    currentTaskGeneration,
  } = useDaemonServiceTestLifecycle();

  it("does not treat rendered Claude output as an acknowledgement", () => {
    const projectPath = makeTempDir("claude-visible-completion-project-");
    const common = {
      project_id: "claude-visible-completion-project",
      project_name: "Claude Visible Completion Project",
      task_id: "claude-visible-session",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };

    expect(processEvent({
      ...common,
      status: "confirmed",
      message: "Claude 最终消息已显示",
      source: "claude_code_visible_ack_hook",
    })).toEqual({
      ok: false,
      error: "Invalid acknowledgement source",
    });
    const completion = processEvent({
      ...common,
      status: "completed",
      message: "任务完成，等待确认",
      source: "claude_code_stop_hook",
    });

    expect(completion.data?.state_changed).toBe(true);
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.current_status).toBe("completed");
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);

    processEvent({
      ...common,
      status: "running",
      message: "Claude Code 开始处理请求",
      source: "claude_code_user_prompt_submit_hook",
    });
    const project = getProjects().data?.find(
      (item) => item.project_id === common.project_id,
    );
    expect(project?.current_status).toBe("running");
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);
  });

  it("shows a Claude reply awaiting review while autonomous work continues", () => {
    const projectPath = makeTempDir("claude-reply-background-project-");
    const common = {
      project_id: "claude-reply-background-project",
      project_name: "Claude Reply Background Project",
      task_id: "claude-reply-background-session",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };
    processEvent({ ...common, status: "running", source: "claude_code_user_prompt_submit_hook" });
    processEvent({
      ...common, status: "waiting_confirm", source: "claude_code_stop_hook",
      autonomous_active: true,
    });
    const waiting = getProjects().data?.[0]?.tasks[0];
    expect(waiting?.current_status).toBe("waiting_confirm");
    expect(waiting?.current_color).toBe("yellow");

    processEvent({
      ...common, status: "running", source: "claude_code_post_tool_use_hook",
    });
    expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("waiting_confirm");
    expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("yellow");

    const acknowledged = processEvent({
      ...common, status: "confirmed", source: "ui_user_ack",
      expected_generation: getProjects().data?.[0]?.tasks[0]?.generation,
    });
    expect(acknowledged.ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("running");
    expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("green");
    processEvent({ ...common, status: "idle", source: "claude_code_watcher" });
    expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("running");

    processEvent({
      ...common, status: "waiting_confirm", source: "claude_code_stop_hook",
      autonomous_active: true,
    });
    processEvent({ ...common, status: "running", source: "claude_code_user_prompt_submit_hook" });
    expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("running");
  });

  it("does not turn an ordinary finished Claude reply green on a late tool event", () => {
    const common = {
      project_id: "claude-finished-reply", project_name: "Finished Reply",
      task_id: "claude-finished-session", agent: "claude-code",
      platform: "macos" as const, client_surface: "desktop" as const,
      claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006",
    };
    expect(processEvent({
      ...common, status: "running", source: "claude_code_user_prompt_submit_hook",
    }).ok).toBe(true);
    expect(processEvent({
      ...common, status: "completed", source: "claude_code_stop_hook",
    }).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("yellow");
    expect(processEvent({
      ...common, status: "running", source: "claude_code_post_tool_use_hook",
    }).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("completed");
    expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("yellow");
    expect(processEvent({
      ...common, status: "running", source: "claude_code_user_prompt_submit_hook",
    }).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("running");
  });

  it("combines stale teammate Stop rows with bounded current lifecycle state", () => {
    const projectPath = makeTempDir("claude-teammate-lifecycle-project-");
    const common = {
      project_id: "claude-teammate-lifecycle-project",
      project_name: "Claude Teammate Lifecycle Project",
      task_id: "claude-team-session",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };
    const subagentId = "a".repeat(64);
    const teammateId = "b".repeat(64);
    processEvent({
      ...common,
      status: "running",
      source: "claude_code_user_prompt_submit_hook",
    });

    const unknownSnapshot = processEvent({
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 1,
    });
    expect(unknownSnapshot.data?.state_changed).toBe(false);
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.current_status).toBe("running");

    processEvent({
      ...common,
      status: "running",
      source: "claude_code_subagent_start_hook",
      autonomous_id: subagentId,
    });
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(1);
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.tasks).toHaveLength(1);

    processEvent({
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 1,
    });
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.current_status).toBe("running");

    processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_subagent_stop_hook",
      autonomous_id: subagentId,
    });
    processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_teammate_idle_hook",
      autonomous_id: teammateId,
    });
    processEvent({
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 1,
    });
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.current_status).toBe("completed");

    processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_session_end_hook",
    });
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(0);
  });

  it("retires an idle teammate on a trusted zero count before the next teammate", () => {
    const projectPath = makeTempDir("claude-teammate-zero-project-");
    const common = {
      project_id: "claude-teammate-zero-project",
      project_name: "Claude Teammate Zero Project",
      task_id: "claude-team-zero-session",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };
    const firstId = "a".repeat(64);
    const secondId = "b".repeat(64);

    processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_teammate_idle_hook",
      autonomous_id: firstId,
    });
    processEvent({
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 0,
    });
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(0);

    processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_teammate_idle_hook",
      autonomous_id: secondId,
    });
    processEvent({
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 1,
    });
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.current_status).toBe("completed");
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(1);
  });

  it("keeps idle teammate evidence for the lifetime of an active Claude session", () => {
    const projectPath = makeTempDir("claude-long-teammate-project-");
    const baseTime = Date.parse("2026-08-26T00:00:00.000Z");
    const common = {
      project_id: "claude-long-teammate-project",
      project_name: "Claude Long Teammate Project",
      task_id: "claude-long-team-session",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };
    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseTime);
      processEvent({
        ...common,
        status: "inactive",
        source: "claude_code_teammate_idle_hook",
        autonomous_id: "c".repeat(64),
      });

      vi.setSystemTime(baseTime + 31 * 60 * 1000);
      processEvent({
        ...common,
        status: "running",
        source: "claude_code_user_prompt_submit_hook",
      });
      processEvent({
        ...common,
        status: "completed",
        source: "claude_code_stop_hook",
        autonomous_count: 1,
      });

      expect(getProjects().data?.find(
        (project) => project.project_id === common.project_id,
      )?.current_status).toBe("completed");
      expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks same-type Claude subagents by unique identity and fails closed on missing stops", () => {
    const projectPath = makeTempDir("claude-subagent-identity-project-");
    const common = {
      project_id: "claude-subagent-identity-project",
      project_name: "Claude Subagent Identity Project",
      task_id: "claude-subagent-identity-session",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };
    processEvent({
      ...common,
      status: "running",
      source: "claude_code_user_prompt_submit_hook",
    });
    for (const autonomousId of ["d".repeat(64), "e".repeat(64)]) {
      processEvent({
        ...common,
        status: "running",
        source: "claude_code_subagent_start_hook",
        autonomous_id: autonomousId,
      });
    }
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(2);

    processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_subagent_stop_hook",
      autonomous_id: "d".repeat(64),
    });
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(1);
    processEvent({
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 0,
    });
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.current_status).toBe("running");

    processEvent({
      ...common,
      status: "inactive",
      source: "claude_code_subagent_stop_hook",
      autonomous_id: "e".repeat(64),
    });
    processEvent({
      ...common,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 0,
    });
    expect(getProjects().data?.find(
      (project) => project.project_id === common.project_id,
    )?.current_status).toBe("completed");
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(0);
  });

  it("preserves active Claude evidence under cross-session autonomous capacity pressure", () => {
    const common = {
      project_id: "claude-autonomous-capacity",
      agent: "claude-code",
      platform: "macos" as const,
    };
    const lifecycle = (taskId: string, id: number, start: boolean) => processEvent({
      ...common,
      task_id: taskId,
      status: start ? "running" : "inactive",
      source: start ? "claude_code_subagent_start_hook" : "claude_code_subagent_stop_hook",
      autonomous_id: id.toString(16).padStart(64, "0"),
    });
    const stop = (taskId: string) => processEvent({
      ...common,
      task_id: taskId,
      status: "completed",
      source: "claude_code_stop_hook",
      autonomous_count: 0,
    });
    for (const taskId of ["capacity-a", "capacity-b"]) {
      processEvent({ ...common, task_id: taskId, status: "running",
        source: "claude_code_user_prompt_submit_hook" });
    }
    lifecycle("capacity-a", 0, true);
    expect(stop("capacity-a").data?.task_completed).toBe(false);
    for (let index = 1; index <= 256; index += 1) lifecycle("capacity-b", index, true);
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(256);
    expect(stop("capacity-a").data?.task_completed).toBe(false);
    expect(getProjects().data?.[0]?.tasks.find(
      (task) => task.task_id === "capacity-a",
    )?.current_status).toBe("running");
    // Duplicate starts/stops neither consume more capacity nor lose the original row.
    lifecycle("capacity-a", 0, true);
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(256);
    lifecycle("capacity-a", 0, false);
    lifecycle("capacity-a", 0, false);
    expect(stop("capacity-a").data?.task_completed).toBe(true);
    // Even after every known identity closes, the rejected B start remains incomplete.
    for (let index = 1; index <= 256; index += 1) lifecycle("capacity-b", index, false);
    expect(stateStoreMetricsForTests().claudeAutonomousActivities).toBe(0);
    expect(stop("capacity-b").data?.task_completed).toBe(false);
    expect(stateStoreMetricsForTests().claudeAutonomousIncompleteSessions).toBe(1);
    const failure = getProjects().data?.[0]?.tasks.find((task) => task.task_id === "capacity-b");
    expect(failure?.current_color).toBe("red");
    expect(failure?.last_message).toContain("stop all Claude activity");
    for (const source of ["claude_code_user_prompt_submit_hook", "claude_code_watcher"]) {
      processEvent({ ...common, task_id: "capacity-b", status: "running", source });
      expect(getProjects().data?.[0]?.tasks.find(
        (task) => task.task_id === "capacity-b",
      )?.generation).toBe(failure?.generation);
    }
    expect(acknowledgeCurrentTask({ ...common, task_id: "capacity-b" })).toEqual({
      ok: false, error: "Stale acknowledgement", code: "stale_acknowledgement",
    });
    expect(getProjects().data?.[0]?.tasks.find(
      (task) => task.task_id === "capacity-b",
    )?.generation).toBe(failure?.generation);
    expect(stateStoreMetricsForTests().claudeAutonomousIncompleteSessions).toBe(1);
    expect(stop("capacity-b").data?.task_completed).toBe(false);
    expect(getProjects().data?.[0]?.tasks.find(
      (task) => task.task_id === "capacity-b",
    )?.current_color).toBe("red");
    processEvent({ ...common, task_id: "capacity-b", status: "inactive",
      source: "claude_code_session_end_hook" });
    expect(stateStoreMetricsForTests().claudeAutonomousIncompleteSessions).toBe(0);
    processEvent({ ...common, task_id: "capacity-b", status: "running",
      source: "claude_code_user_prompt_submit_hook" });
    expect(stop("capacity-b").data?.task_completed).toBe(true);
  });

  it("shows a new Claude capacity failure despite a previously acknowledged completion", () => {
    const common = { project_id: "claude-ack-before-capacity", agent: "claude-code",
      platform: "macos" as const };
    const completion = { ...common, task_id: "previously-acknowledged-session",
      status: "completed", source: "claude_code_stop_hook", autonomous_count: 0 };
    expect(processEvent(completion).data?.task_completed).toBe(true);
    expect(acknowledgeCurrentTask(completion).ok).toBe(true);
    expect(stateStoreMetricsForTests()).toMatchObject({ tasks: 0, acknowledgements: 1 });

    for (let index = 0; index < 256; index += 1) {
      processEvent({ ...common, task_id: "capacity-holder", status: "running",
        source: "claude_code_subagent_start_hook",
        autonomous_id: index.toString(16).padStart(64, "0") });
    }
    processEvent({ ...common, task_id: completion.task_id, status: "running",
      source: "claude_code_subagent_start_hook", autonomous_id: "f".repeat(64) });
    // Lifecycle-only evidence must not create a task or silently remove the old acknowledgement.
    expect(stateStoreMetricsForTests()).toMatchObject({
      tasks: 0, acknowledgements: 1, claudeAutonomousIncompleteSessions: 1,
    });
    expect(processEvent(completion).data?.task_completed).toBe(false);
    expect(getProjects().data?.[0]?.tasks.find(
      (task) => task.task_id === completion.task_id,
    )).toMatchObject({ current_status: "error", current_color: "red" });
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);
  });

  it("bounds Claude incomplete evidence fences and requires explicit global saturation recovery", () => {
    const common = { project_id: "claude-evidence-fence-capacity", agent: "claude-code",
      platform: "macos" as const };
    const start = (taskId: string, id: number) => processEvent({
      ...common, task_id: taskId, status: "running", source: "claude_code_subagent_start_hook",
      autonomous_id: id.toString(16).padStart(64, "0"),
    });
    const end = (taskId: string) => processEvent({ ...common, task_id: taskId,
      status: "inactive", source: "claude_code_session_end_hook" });
    for (let index = 0; index < 256; index += 1) start("evidence-holder", index);
    for (let index = 0; index < 256; index += 1) {
      start(`incomplete-${index}`, 256);
      start(`incomplete-${index}`, 256);
    }
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 0, tasks: 0, claudeAutonomousActivities: 256,
      claudeAutonomousIncompleteSessions: 256, claudeAutonomousEvidenceCapacityReached: false,
    });
    for (let index = 256; index < 1024; index += 1) start(`incomplete-${index}`, 256);
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 0, tasks: 0, claudeAutonomousActivities: 256,
      claudeAutonomousIncompleteSessions: 256, claudeAutonomousEvidenceCapacityReached: true,
    });
    for (let index = 0; index < 1024; index += 1) end(`incomplete-${index}`);
    end("evidence-holder");
    expect(stateStoreMetricsForTests()).toMatchObject({
      claudeAutonomousActivities: 0, claudeAutonomousIncompleteSessions: 0,
      claudeAutonomousEvidenceCapacityReached: true,
    });
    // Missing count is not a bypass; process-only presence is still independent.
    const stop = { ...common, task_id: "after-saturation", status: "completed",
      source: "claude_code_stop_hook" };
    expect(processEvent(stop).data?.task_completed).toBe(false);
    expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("red");
    const presence = { ...common, task_id: `claude-cli-process-99001-${"f".repeat(32)}`,
      terminal_tty: "/dev/ttys099", status: "idle", source: "claude_code_watcher" };
    expect(processEvent(presence).data?.task_completed).toBe(false);
    expect(getProjects().data?.[0]?.tasks.find(
      (task) => task.task_id === presence.task_id,
    )?.current_status).toBe("idle");
    end("after-saturation");
    // Models restarting the daemon only after all synthetic Claude activity ended.
    restart();
    expect(processEvent({ ...stop, autonomous_count: 0 }).data?.task_completed).toBe(true);
  });

  it.each(["process inactive", "new clear owner"])(
    "releases incomplete Claude evidence through exact %s retirement", (retirement) => {
      const processTaskId = `claude-cli-process-99002-${"e".repeat(32)}`;
      const common = { project_id: "claude-incomplete-retirement", agent: "claude-code",
        platform: "macos" as const, cwd: makeTempDir("claude-incomplete-retirement-"),
        terminal_tty: "ttys098" };
      const presence = { ...common, task_id: processTaskId, status: "idle",
        source: "claude_code_watcher" };
      processEvent(presence);
      const session = { ...common, task_id: "incomplete-retired-session",
        client_surface: "terminal" as const, linked_process_task_id: processTaskId };
      processEvent({ ...session, status: "idle", source: "claude_code_session_start_hook",
        claude_session_start_source: "startup" });
      for (let index = 0; index < 257; index += 1) {
        processEvent({ ...common, task_id: session.task_id, client_surface: "terminal",
          status: "running", source: "claude_code_subagent_start_hook",
          autonomous_id: index.toString(16).padStart(64, "0") });
      }
      expect(stateStoreMetricsForTests()).toMatchObject({
        claudeAutonomousActivities: 256, claudeAutonomousIncompleteSessions: 1,
      });
      if (retirement === "process inactive") {
        expect(processEvent({ ...presence, status: "inactive",
          expected_generation: currentTaskGeneration(common.project_id, processTaskId, common.agent),
        }).ok).toBe(true);
      } else {
        expect(processEvent({ ...session, task_id: "replacement-clear-session", status: "idle",
          source: "claude_code_session_start_hook", claude_session_start_source: "clear",
        }).ok).toBe(true);
      }
      expect(stateStoreMetricsForTests()).toMatchObject({
        claudeAutonomousActivities: 0, claudeAutonomousIncompleteSessions: 0,
        claudeAutonomousEvidenceCapacityReached: false,
      });
      expect(getProjects().data?.some((project) => project.tasks.some(
        (task) => task.task_id === session.task_id,
      ))).toBe(false);
    },
  );

  it("still infers Claude idle after active work as completion confirmation", () => {
    const projectPath = makeTempDir("claude-complete-project-");

    processEvent({
      project_id: "claude-complete-project",
      project_name: "Claude Complete Project",
      task_id: "claude-thread",
      agent: "claude-code",
      status: "running",
      message: "Claude 正在运行",
      cwd: projectPath,
      platform: "macos",
    });
    processEvent({
      project_id: "claude-complete-project",
      project_name: "Claude Complete Project",
      task_id: "claude-thread",
      agent: "claude-code",
      status: "idle",
      message: "Claude 空闲",
      cwd: projectPath,
      platform: "macos",
    });

    const project = getProjects().data?.find((item) => item.project_id === "claude-complete-project");
    expect(project?.current_status).toBe("waiting_confirm");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.current_status).toBe("waiting_confirm");
    expect(project?.tasks[0]?.current_color).toBe("yellow");
  });

  it("treats every shared running status as active before Claude becomes idle", () => {
    for (const status of RUNNING_STATUSES) {
      const projectPath = makeTempDir(`claude-${status}-project-`);
      const projectId = `claude-${status}-project`;

      processEvent({
        project_id: projectId,
        project_name: `Claude ${status} Project`,
        task_id: "claude-thread",
        agent: "claude-code",
        status,
        cwd: projectPath,
        platform: "macos",
      });
      processEvent({
        project_id: projectId,
        project_name: `Claude ${status} Project`,
        task_id: "claude-thread",
        agent: "claude-code",
        status: "idle",
        cwd: projectPath,
        platform: "macos",
      });

      const project = getProjects().data?.find((item) => item.project_id === projectId);
      expect(project?.current_status).toBe("waiting_confirm");
      expect(project?.current_color).toBe("yellow");
    }
  });

  it("keeps Claude completion waiting for confirmation against watcher running heartbeats", () => {
    const projectPath = makeTempDir("claude-completion-heartbeat-project-");

    processEvent(claudeEvent({
      project_id: "claude-completion-heartbeat-project",
      project_name: "Claude Completion Heartbeat Project",
      task_id: "claude-heartbeat-session",
      status: "completed",
      message: "任务完成，等待确认",
      cwd: projectPath,
      source: "claude_code_stop_hook",
    }));
    processEvent(claudeWatcherEvent({
      project_id: "claude-completion-heartbeat-project",
      project_name: "Claude Completion Heartbeat Project",
      task_id: "claude-heartbeat-session",
      status: "running",
      message: "Claude Code 正在运行",
      cwd: projectPath,
    }));

    let project = getProjects().data?.find((item) => item.project_id === "claude-completion-heartbeat-project");
    expect(project?.current_status).toBe("completed");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.current_status).toBe("completed");

    processEvent(claudeWatcherEvent({
      project_id: "claude-completion-heartbeat-project",
      project_name: "Claude Completion Heartbeat Project",
      task_id: "claude-heartbeat-session",
      message: "Claude Code 后台会话空闲",
      cwd: projectPath,
    }));

    project = getProjects().data?.find((item) => item.project_id === "claude-completion-heartbeat-project");
    expect(project?.current_status).toBe("completed");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.current_status).toBe("completed");

    processEvent(claudeEvent({
      project_id: "claude-completion-heartbeat-project",
      project_name: "Claude Completion Heartbeat Project",
      task_id: "claude-heartbeat-session",
      message: "Claude Code 开始处理请求",
      cwd: projectPath,
    }));

    project = getProjects().data?.find((item) => item.project_id === "claude-completion-heartbeat-project");
    expect(project?.current_status).toBe("running");
    expect(project?.current_color).toBe("green");
  });

  it("keeps a Claude question pending after a view receipt", () => {
    const projectPath = makeTempDir("claude-ack-attention-project-");

    processEvent({
      project_id: "claude-ack-attention-project",
      project_name: "Claude Ack Attention Project",
      task_id: "claude-attention-session",
      agent: "claude-code",
      status: "waiting_input",
      message: "Claude Code 等待输入",
      cwd: projectPath,
      platform: "macos",
    });
    expect(acknowledgeCurrentTask({
      project_id: "claude-ack-attention-project",
      project_name: "Claude Ack Attention Project",
      task_id: "claude-attention-session",
      agent: "claude-code",
      message: "任务已查看",
      cwd: projectPath,
      platform: "macos",
    })).toMatchObject({ok: false, error: "Stale acknowledgement"});
    processEvent({
      project_id: "claude-ack-attention-project",
      project_name: "Claude Ack Attention Project",
      task_id: "claude-attention-session",
      agent: "claude-code",
      status: "waiting_input",
      message: "Claude Code 等待输入",
      cwd: projectPath,
      platform: "macos",
    });

    let project = getProjects().data?.find((item) => item.project_id === "claude-ack-attention-project");
    expect(project?.current_status).toBe("waiting_input");

    processEvent({
      project_id: "claude-ack-attention-project",
      project_name: "Claude Ack Attention Project",
      task_id: "claude-attention-session",
      agent: "claude-code",
      status: "running",
      message: "Claude Code 正在运行",
      cwd: projectPath,
      platform: "macos",
    });
    processEvent({
      project_id: "claude-ack-attention-project",
      project_name: "Claude Ack Attention Project",
      task_id: "claude-attention-session",
      agent: "claude-code",
      status: "waiting_input",
      message: "Claude Code 再次等待输入",
      cwd: projectPath,
      platform: "macos",
    });

    project = getProjects().data?.find((item) => item.project_id === "claude-ack-attention-project");
    expect(project?.current_status).toBe("waiting_input");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.current_status).toBe("waiting_input");
    expect(project?.tasks[0]?.current_color).toBe("yellow");
  });
});
