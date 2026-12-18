import { describe, expect, it } from "vitest";
import {
  useDaemonServiceTestLifecycle,
  claudeEvent,
  claudeSessionStartEvent,
  claudeWatcherEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

describe("Claude Hook process binding, CwdChanged, and retirement", () => {
  const {
    makeTempDir, setClaudeProcessBindingObservedAtForTests, stateStoreMetricsForTests, getProjects,
    processEvent, acknowledgeCurrentTask, currentTaskGeneration,
  } = useDaemonServiceTestLifecycle();

  it("retains only an exact current Claude Hook process binding", () => {
    const linkedProcessTaskId = `claude-cli-process-4321-${"a".repeat(32)}`;
    const hook = claudeEvent({
      project_id: "linked-hook-process-project",
      project_name: "Linked Hook Process Project",
      task_id: "linked-hook-session",
      status: "waiting_approval",
      message: "Claude Code 等待审批",
      cwd: makeTempDir("linked-hook-process-project-"),
      terminal_tty: "ttys007",
      client_surface: "terminal" as const,
      source: "claude_code_notification_hook",
      linked_process_task_id: linkedProcessTaskId,
    });
    expect(processEvent(hook).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]).toMatchObject({
      terminal_tty: "ttys007",
      linked_process_task_id: linkedProcessTaskId,
    });

    expect(processEvent({
      ...hook,
      status: "running",
      source: "claude_code_user_prompt_submit_hook",
      linked_process_task_id: undefined,
    }).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]).not.toHaveProperty(
      "linked_process_task_id",
    );

    expect(processEvent({
      ...hook,
      agent: "grok-build",
      source: "grok_build_hook_attention",
    }).ok).toBe(false);
    expect(processEvent({
      ...hook,
      terminal_tty: "",
    }).ok).toBe(false);
  });

  it("binds a structured Claude session to the unique current process on the same TTY", () => {
    const linkedProcessTaskId = `claude-cli-process-4330-${"4".repeat(32)}`;
    const projectPath = makeTempDir("claude-observed-process-binding-");
    getProjects({ watcherLease: "claude-macos" });
    expect(processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys020" })).ok).toBe(true);

    expect(processEvent(claudeEvent({
      project_id: "claude-structured-session",
      project_name: "Claude Structured Session",
      task_id: "claude-structured-session-id",
      status: "waiting_input",
      cwd: projectPath,
      terminal_tty: "ttys020",
      client_surface: "terminal",
      source: "claude_code_attention_hook",
    })).ok).toBe(true);

    const projects = getProjects().data ?? [];
    expect(projects.find((project) => project.project_id === "claude-code-unlinked"))
      .toBeUndefined();
    const project = projects.find(
      (candidate) => candidate.project_id === "claude-structured-session",
    );
    expect(project?.current_status).toBe("waiting_input");
    expect(project?.tasks).toHaveLength(2);
    expect(project?.tasks.find((task) => task.task_id === "claude-structured-session-id"))
      .toMatchObject({
        linked_process_task_id: linkedProcessTaskId,
        terminal_tty: "ttys020",
      });
    expect(project?.tasks.find((task) => task.task_id === linkedProcessTaskId))
      .toMatchObject({
        current_status: "idle",
        cwd: projectPath,
        terminal_tty: "ttys020",
      });
  });

  it("lets an explicit process identity override an unrelated implicit TTY candidate", () => {
    const implicitProcessTaskId = `claude-cli-process-74586-${"5".repeat(32)}`;
    const explicitProcessTaskId = `claude-cli-process-74587-${"6".repeat(32)}`;
    const implicitPath = makeTempDir("claude-implicit-owner-");
    const explicitPath = makeTempDir("claude-explicit-owner-");
    getProjects({ watcherLease: "claude-macos" });
    processEvent(claudeEvent({
      project_id: "claude-code-unlinked",
      project_name: "未关联项目",
      task_id: implicitProcessTaskId,
      status: "idle",
      terminal_tty: "ttys004",
      source: "claude_code_watcher",
    }));
    processEvent(claudeSessionStartEvent({
      project_id: "implicit-owner-project",
      project_name: "Implicit Owner Project",
      task_id: "implicit-owner-session",
      cwd: implicitPath,
      terminal_tty: "ttys004",
      linked_process_task_id: implicitProcessTaskId,
    }));

    const result = processEvent(claudeEvent({
      project_id: "explicit-owner-project",
      project_name: "Explicit Owner Project",
      task_id: "explicit-owner-session",
      cwd: explicitPath,
      terminal_tty: "ttys004",
      client_surface: "terminal",
      linked_process_task_id: explicitProcessTaskId,
      source: "claude_code_post_tool_use_hook",
    }));

    expect(result.data?.state_changed).toBe(true);
    expect(getProjects().data?.find(
      (project) => project.project_id === "explicit-owner-project",
    )?.tasks.some((task) => task.task_id === "explicit-owner-session")).toBe(true);
    expect(getProjects().data?.find(
      (project) => project.project_id === "implicit-owner-project",
    )?.tasks.some((task) => task.task_id === "implicit-owner-session")).toBe(true);
  });

  it("binds a later Claude process presence to the unique structured session on its TTY", () => {
    const linkedProcessTaskId = `claude-cli-process-4331-${"5".repeat(32)}`;
    const projectPath = makeTempDir("claude-session-first-binding-");
    expect(processEvent(claudeSessionStartEvent({
      project_id: "claude-session-first",
      project_name: "Claude Session First",
      task_id: "claude-session-first-id",
      cwd: projectPath,
      terminal_tty: "ttys021",
    })).ok).toBe(true);

    expect(processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys021" })).data?.project_id).toBe("claude-session-first");

    const project = getProjects().data?.find(
      (candidate) => candidate.project_id === "claude-session-first",
    );
    expect(project?.tasks).toHaveLength(2);
    expect(project?.tasks.find((task) => task.task_id === "claude-session-first-id"))
      .toMatchObject({ linked_process_task_id: linkedProcessTaskId });
    expect(getProjects().data?.find(
      (candidate) => candidate.project_id === "claude-code-unlinked",
    )).toBeUndefined();
  });

  it("never guesses a Claude process binding when a TTY has multiple live candidates", () => {
    const projectPath = makeTempDir("claude-ambiguous-tty-");
    getProjects({ watcherLease: "claude-macos" });
    for (const [pid, token] of [[4332, "6"], [4333, "7"]] as const) {
      processEvent(claudeWatcherEvent({
        task_id: `claude-cli-process-${pid}-${token.repeat(32)}`,
        terminal_tty: "ttys022",
      }));
    }
    processEvent(claudeEvent({
      project_id: "claude-ambiguous-session",
      project_name: "Claude Ambiguous Session",
      task_id: "claude-ambiguous-session-id",
      status: "waiting_input",
      cwd: projectPath,
      terminal_tty: "ttys022",
      client_surface: "terminal",
      source: "claude_code_attention_hook",
    }));

    const session = getProjects().data?.find(
      (project) => project.project_id === "claude-ambiguous-session",
    )?.tasks[0];
    expect(session).not.toHaveProperty("linked_process_task_id");
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-code-unlinked",
    )?.tasks).toHaveLength(2);
  });

  it("keeps an exact Claude process in its Hook project after completion acknowledgement", () => {
    const linkedProcessTaskId = `claude-cli-process-4322-${"b".repeat(32)}`;
    const projectPath = makeTempDir("claude-bound-process-project-");
    const processPresence = claudeWatcherEvent({
      task_id: linkedProcessTaskId,
      message: "Claude Code 已打开：未关联项目",
      terminal_tty: "ttys008",
    });
    const hook = claudeEvent({
      project_id: "claude-bound-process-project",
      project_name: "Claude Bound Process Project",
      task_id: "claude-bound-hook-session",
      message: "Claude Code 正在运行",
      cwd: projectPath,
      terminal_tty: "ttys008",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
    });

    expect(processEvent(processPresence).ok).toBe(true);
    expect(processEvent(hook).ok).toBe(true);
    expect(processEvent({
      ...hook,
      status: "completed",
      source: "claude_code_stop_hook",
    }).ok).toBe(true);
    expect(acknowledgeCurrentTask({
      project_id: hook.project_id,
      project_name: hook.project_name,
      task_id: hook.task_id,
      agent: hook.agent,
      platform: hook.platform,
    }).ok).toBe(true);
    expect(processEvent(processPresence).ok).toBe(true);
    expect(processEvent(processPresence).data?.state_changed).toBe(false);

    const projects = getProjects().data ?? [];
    expect(projects.find((project) => project.project_id === "claude-code-unlinked"))
      .toBeUndefined();
    const project = projects.find(
      (candidate) => candidate.project_id === "claude-bound-process-project",
    );
    expect(project?.tasks).toHaveLength(1);
    expect(project?.tasks[0]).toMatchObject({
      task_id: linkedProcessTaskId,
      current_status: "idle",
      cwd: projectPath,
      terminal_tty: "ttys008",
      source: "claude_code_watcher",
    });
  });

  it("moves and releases a Claude process binding only on the exact Hook lifecycle", () => {
    const linkedProcessTaskId = `claude-cli-process-4323-${"c".repeat(32)}`;
    const firstPath = makeTempDir("claude-bound-first-");
    const secondPath = makeTempDir("claude-bound-second-");
    const processPresence = claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys009" });
    const hook = claudeEvent({
      project_id: "claude-bound-first",
      project_name: "Claude Bound First",
      task_id: "claude-bound-moving-session",
      cwd: firstPath,
      terminal_tty: "ttys009",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
    });

    processEvent(processPresence);
    processEvent(hook);
    expect(processEvent({
      ...hook,
      project_id: "claude-bound-second",
      project_name: "Claude Bound Second",
      cwd: secondPath,
      source: "claude_code_cwd_changed_hook",
    }).ok).toBe(true);
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-bound-second",
    )?.tasks.some((task) => task.task_id === linkedProcessTaskId)).toBe(true);

    expect(processEvent({
      ...hook,
      project_id: "claude-bound-second",
      project_name: "Claude Bound Second",
      cwd: secondPath,
      status: "inactive",
      source: "claude_code_session_end_hook",
    }).ok).toBe(true);
    expect(processEvent(processPresence).ok).toBe(true);
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-code-unlinked",
    )?.tasks[0]?.task_id).toBe(linkedProcessTaskId);
  });

  it("does not bind a Claude process when the Hook task is rejected at capacity", () => {
    const linkedProcessTaskId = `claude-cli-process-4325-${"e".repeat(32)}`;
    const processPresence = claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys012" });
    expect(processEvent(processPresence).ok).toBe(true);
    for (let index = 0; index < 255; index += 1) {
      expect(processEvent(grokBuildEvent({
        project_id: "claude-binding-capacity-fill",
        project_name: "Claude Binding Capacity Fill",
        task_id: `claude-binding-capacity-fill-${index}`,
        source: "grok_build_macos_watcher",
      })).ok).toBe(true);
    }

    expect(processEvent(claudeEvent({
      project_id: "claude-rejected-binding",
      project_name: "Claude Rejected Binding",
      task_id: "claude-rejected-binding-hook",
      cwd: makeTempDir("claude-rejected-binding-"),
      terminal_tty: "ttys012",
      client_surface: "terminal",
      linked_process_task_id: linkedProcessTaskId,
    }))).toEqual({
      ok: false,
      error: "Current task capacity reached",
      code: "task_capacity_reached",
    });

    expect(processEvent(processPresence).ok).toBe(true);
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-code-unlinked",
    )?.tasks.some((task) => task.task_id === linkedProcessTaskId)).toBe(true);
    expect(getProjects().data?.some(
      (project) => project.project_id === "claude-rejected-binding",
    )).toBe(false);
  });

  it("does not move a Claude process for a rejected stale project acknowledgement", () => {
    const linkedProcessTaskId = `claude-cli-process-4329-${"3".repeat(32)}`;
    const firstPath = makeTempDir("claude-stale-ack-first-");
    const secondPath = makeTempDir("claude-stale-ack-second-");
    const processPresence = claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys017" });
    const hook = claudeEvent({
      project_id: "claude-stale-ack-first",
      project_name: "Claude Stale Ack First",
      task_id: "claude-stale-ack-session",
      cwd: firstPath,
      terminal_tty: "ttys017",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
    });
    processEvent(processPresence);
    processEvent(hook);
    processEvent({
      ...hook,
      project_id: "claude-stale-ack-second",
      project_name: "Claude Stale Ack Second",
      cwd: secondPath,
      source: "claude_code_cwd_changed_hook",
    });

    expect(processEvent({
      ...hook,
      status: "confirmed",
      source: "ui_user_ack",
      expected_generation: currentTaskGeneration(
        "claude-stale-ack-second",
        hook.task_id,
        hook.agent,
      ),
    }).ok).toBe(false);
    expect(processEvent(processPresence).data?.project_id)
      .toBe("claude-stale-ack-second");
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-stale-ack-first",
    )).toBeUndefined();
  });

  it("expires a stale Claude process binding without retaining binding history", () => {
    const linkedProcessTaskId = `claude-cli-process-4328-${"2".repeat(32)}`;
    const projectPath = makeTempDir("claude-stale-binding-");
    expect(processEvent(claudeEvent({
      project_id: "claude-stale-binding",
      project_name: "Claude Stale Binding",
      task_id: "claude-stale-binding-session",
      status: "waiting_input",
      cwd: projectPath,
      terminal_tty: "ttys015",
      client_surface: "terminal",
      linked_process_task_id: linkedProcessTaskId,
      source: "claude_code_notification_hook",
    })).ok).toBe(true);
    expect(setClaudeProcessBindingObservedAtForTests(
      linkedProcessTaskId,
      Date.now() - 31 * 60 * 1000,
    )).toBe(true);

    getProjects();
    expect(stateStoreMetricsForTests().claudeProcessBindings).toBe(0);
    expect(processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys015" })).data?.project_id).toBe("claude-code-unlinked");
  });

  it("keeps 256 distinct Claude process bindings within the current-task bound", () => {
    const projectPath = makeTempDir("claude-binding-lru-");
    const processTaskIds = [];
    for (let index = 0; index < 256; index += 1) {
      const processTaskId = `claude-cli-process-${5000 + index}-${index
        .toString(16)
        .padStart(32, "0")}`;
      processTaskIds.push(processTaskId);
      expect(processEvent(claudeEvent({
        project_id: "claude-binding-lru",
        project_name: "Claude Binding LRU",
        task_id: `claude-binding-lru-session-${index}`,
        cwd: projectPath,
        terminal_tty: "ttys016",
        client_surface: "terminal",
        linked_process_task_id: processTaskId,
      })).ok).toBe(true);
    }
    expect(stateStoreMetricsForTests().claudeProcessBindings).toBe(256);
    expect(processTaskIds).toHaveLength(256);
  });

  it("never applies a Claude process binding across a TTY mismatch", () => {
    const linkedProcessTaskId = `claude-cli-process-4324-${"d".repeat(32)}`;
    const projectPath = makeTempDir("claude-wrong-tty-");
    const processPresence = claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys010" });
    const hook = claudeEvent({
      project_id: "claude-wrong-tty-project",
      project_name: "Claude Wrong TTY Project",
      task_id: "claude-wrong-tty-session",
      status: "completed",
      cwd: projectPath,
      terminal_tty: "ttys011",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      source: "claude_code_stop_hook",
    });

    processEvent(processPresence);
    processEvent(hook);
    acknowledgeCurrentTask({
      project_id: hook.project_id,
      project_name: hook.project_name,
      task_id: hook.task_id,
      agent: hook.agent,
      platform: hook.platform,
    });
    processEvent(processPresence);

    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-code-unlinked",
    )?.tasks[0]?.task_id).toBe(linkedProcessTaskId);
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-wrong-tty-project",
    )).toBeUndefined();
    expect(processEvent({
      ...processPresence,
      terminal_tty: "ttys011",
    }).data?.project_id).toBe("claude-code-unlinked");
  });

  it("does not let a cwd-less Claude hook or watcher downgrade a linked task", () => {
    const projectPath = makeTempDir("claude-linked-project-");
    const common = {
      task_id: "claude-linked-session",
      agent: "claude-code",
      platform: "macos" as const,
    };
    processEvent({
      ...common,
      project_id: "claude-linked-project",
      project_name: "Claude Linked Project",
      status: "running",
      message: "Claude Code 正在运行",
      cwd: projectPath,
      source: "claude_code_watcher",
    });

    const hookResult = processEvent({
      ...common,
      project_id: "claude-code-unlinked",
      project_name: "未关联项目",
      status: "waiting_approval",
      message: "Claude Code 等待审批",
      cwd: "",
      source: "claude_code_notification_hook",
    });

    expect(hookResult.data?.project_id).toBe("claude-linked-project");
    let projects = getProjects().data ?? [];
    expect(projects.find((project) => project.project_id === "claude-linked-project")?.current_status)
      .toBe("waiting_approval");
    expect(projects.find((project) => project.project_id === "claude-code-unlinked")?.tasks
      .some((task) => task.task_id === common.task_id) ?? false).toBe(false);
    expect(projects.find((project) => project.project_id === "claude-linked-project")?.tasks
      .some((task) => task.task_id === common.task_id)).toBe(true);

    processEvent({
      ...common,
      project_id: "claude-code-unlinked",
      project_name: "未关联项目",
      status: "running",
      message: "Claude Code 正在运行：未关联项目",
      cwd: "",
      terminal_tty: "/dev/ttys009",
      source: "claude_code_watcher",
    });

    projects = getProjects().data ?? [];
    expect(projects.find((project) => project.project_id === "claude-linked-project")?.current_status)
      .toBe("waiting_approval");
    expect(projects.find((project) => project.project_id === "claude-linked-project")?.tasks[0]?.cwd)
      .toBe(projectPath);
    expect(projects.find((project) => project.project_id === "claude-linked-project")?.tasks[0]?.terminal_tty)
      .toBe("ttys009");
    expect(projects.find((project) => project.project_id === "claude-code-unlinked")?.tasks
      .some((task) => task.task_id === common.task_id) ?? false).toBe(false);
  });

  it("only lets explicit Claude lifecycle signals clear preserved watcher attention", () => {
    const projectPath = makeTempDir("claude-preserved-attention-");
    const common = {
      project_id: "claude-preserved-attention",
      project_name: "Claude Preserved Attention",
      task_id: "claude-preserved-attention-session",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };

    processEvent({
      ...common,
      status: "waiting_input",
      message: "Claude Code 等待输入",
      source: "claude_code_notification_hook",
    });
    processEvent({
      ...common,
      status: "running",
      message: "Claude Code watcher 仍观察到进程",
      source: "claude_code_watcher",
    });

    let project = getProjects().data?.find((item) => item.project_id === common.project_id);
    expect(project?.current_status).toBe("waiting_input");
    expect(project?.current_color).toBe("yellow");

    processEvent({
      ...common,
      status: "running",
      message: "Claude Code 开始处理新请求",
      source: "claude_code_user_prompt_submit_hook",
    });
    project = getProjects().data?.find((item) => item.project_id === common.project_id);
    expect(project?.current_status).toBe("running");
    expect(project?.current_color).toBe("green");

    processEvent({
      ...common,
      status: "waiting_approval",
      message: "Claude Code 等待审批",
      source: "claude_code_notification_hook",
    });
    processEvent({
      ...common,
      status: "completed",
      message: "Claude Code 已完成",
      source: "claude_code_stop_hook",
    });
    project = getProjects().data?.find((item) => item.project_id === common.project_id);
    expect(project?.current_status).toBe("completed");
    expect(project?.current_color).toBe("yellow");

    processEvent({
      ...common,
      status: "waiting_input",
      message: "Claude Code 再次等待输入",
      source: "claude_code_notification_hook",
    });
    processEvent({
      ...common,
      status: "inactive",
      message: "Claude Code 会话已结束",
      source: "claude_code_watcher",
      expected_generation: currentTaskGeneration(
        common.project_id,
        common.task_id,
        common.agent,
      ),
    });
    expect(getProjects().data?.some((item) => item.project_id === common.project_id)).toBe(false);
  });

  it("lets a non-empty structured Claude cwd authoritatively migrate a known task", () => {
    const firstProjectPath = makeTempDir("claude-first-linked-project-");
    const nextProjectPath = makeTempDir("claude-next-linked-project-");
    const common = {
      task_id: "claude-migrating-session",
      agent: "claude-code",
      platform: "macos" as const,
      status: "running",
      message: "Claude Code 正在运行",
      source: "claude_code_watcher",
    };

    processEvent({
      ...common,
      project_id: "claude-first-linked-project",
      project_name: "Claude First Linked Project",
      cwd: firstProjectPath,
    });
    const migrated = processEvent({
      ...common,
      project_id: "claude-next-linked-project",
      project_name: "Claude Next Linked Project",
      cwd: nextProjectPath,
      source: "claude_code_cwd_changed_hook",
    });

    expect(migrated.data?.project_id).toBe("claude-next-linked-project");
    const projects = getProjects().data ?? [];
    expect(projects.some((project) => project.project_id === "claude-first-linked-project")).toBe(false);
    const nextProject = projects.find((project) => project.project_id === "claude-next-linked-project");
    expect(nextProject?.tasks[0]?.task_id).toBe(common.task_id);
    expect(nextProject?.tasks[0]?.cwd).toBe(nextProjectPath);
  });

  it("moves Claude metadata on CwdChanged without clearing unresolved attention", () => {
    const firstProjectPath = makeTempDir("claude-attention-first-project-");
    const nextProjectPath = makeTempDir("claude-attention-next-project-");
    const common = {
      task_id: "claude-attention-migrating-session",
      agent: "claude-code",
      platform: "macos" as const,
    };
    processEvent({
      ...common,
      project_id: "claude-attention-first-project",
      project_name: "Claude Attention First Project",
      cwd: firstProjectPath,
      status: "waiting_approval",
      message: "Claude Code 等待审批",
      source: "claude_code_notification_hook",
    });

    const migrated = processEvent({
      ...common,
      project_id: "claude-attention-next-project",
      project_name: "Claude Attention Next Project",
      cwd: nextProjectPath,
      status: "running",
      message: "Claude Code 当前项目已更新",
      source: "claude_code_cwd_changed_hook",
      client_surface: "terminal",
      terminal_tty: "ttys007",
    });

    expect(migrated.data?.project_id).toBe("claude-attention-next-project");
    const projects = getProjects().data ?? [];
    expect(projects.some((project) => project.project_id === "claude-attention-first-project"))
      .toBe(false);
    const nextProject = projects.find(
      (project) => project.project_id === "claude-attention-next-project",
    );
    expect(nextProject?.current_status).toBe("waiting_approval");
    expect(nextProject?.current_color).toBe("yellow");
    expect(nextProject?.tasks[0]?.cwd).toBe(nextProjectPath);
    expect(nextProject?.tasks[0]?.client_surface).toBe("terminal");
    expect(nextProject?.tasks[0]?.terminal_tty).toBe("ttys007");
  });

  it("hides a Claude CLI task after its watcher reports inactive", () => {
    const common = {
      project_id: "claude-exit-project",
      project_name: "Claude Exit Project",
      task_id: "claude-exit-session",
      agent: "claude-code",
      cwd: "",
      platform: "macos" as const,
      source: "claude_code_watcher",
    };
    processEvent({ ...common, status: "running", message: "Claude Code 正在运行" });
    processEvent({
      ...common,
      status: "inactive",
      message: "Claude Code 会话已结束",
      expected_generation: currentTaskGeneration(
        common.project_id,
        common.task_id,
        common.agent,
      ),
    });

    expect(stateStoreMetricsForTests().tasks).toBe(0);
    expect(getProjects().data?.some((project) => project.project_id === common.project_id)).toBe(false);
  });

  it("retires only the structurally matched Claude Hook task", () => {
    const projectPath = makeTempDir("claude-hook-reconcile-");
    const common = {
      project_id: "claude-hook-reconcile",
      project_name: "Claude Hook Reconcile",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };
    processEvent({
      ...common,
      task_id: "exited-hook-session",
      terminal_tty: "ttys031",
      status: "waiting_input",
      message: "Claude Code 等待输入",
      source: "claude_code_notification_hook",
    });
    processEvent({
      ...common,
      task_id: "live-hook-session",
      terminal_tty: "ttys032",
      status: "failed",
      message: "Claude Code 任务异常结束",
      source: "claude_code_stop_failure_hook",
    });

    processEvent({
      ...common,
      task_id: "exited-hook-session",
      terminal_tty: "ttys031",
      status: "inactive",
      message: "Claude 会话已结束",
      source: "claude_code_watcher",
      expected_generation: currentTaskGeneration(
        common.project_id,
        "exited-hook-session",
        common.agent,
      ),
    });

    const project = getProjects().data?.find(
      (item) => item.project_id === common.project_id,
    );
    expect(project?.tasks.map((task) => task.task_id)).toEqual([
      "live-hook-session",
    ]);
    expect(project?.current_status).toBe("failed");
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 1,
      tasks: 1,
    });
  });

  it("uses SessionEnd to retire only its exact Claude session id", () => {
    const projectPath = makeTempDir("claude-session-end-");
    const common = {
      project_id: "claude-session-end",
      project_name: "Claude Session End",
      agent: "claude-code",
      cwd: projectPath,
      platform: "macos" as const,
    };
    for (const taskId of ["ended-session", "parallel-session"]) {
      processEvent({
        ...common,
        task_id: taskId,
        status: "waiting_approval",
        message: "Claude Code 等待审批",
        source: "claude_code_notification_hook",
      });
    }

    const retired = processEvent({
      ...common,
      task_id: "ended-session",
      status: "inactive",
      message: "Claude 会话已结束",
      source: "claude_code_session_end_hook",
    });

    expect(retired.data?.state_changed).toBe(true);
    const project = getProjects().data?.find(
      (item) => item.project_id === common.project_id,
    );
    expect(project?.tasks.map((task) => task.task_id)).toEqual([
      "parallel-session",
    ]);
    expect(stateStoreMetricsForTests()).toMatchObject({
      projects: 1,
      tasks: 1,
    });
  });
});
